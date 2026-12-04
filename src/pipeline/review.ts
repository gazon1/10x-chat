import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { chmod, link, lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  AiBackend,
  BackendFailureKind,
  BackendOutcome,
  BackendResponse,
  BackendSubmission,
} from '../backend/contract.js';
import { fenceFor } from '../core/bundle.js';
import { getReviewDir } from '../paths.js';
import { inspectReviewCatalog, type ReviewCatalog, type ReviewCatalogError } from './catalog.js';
import {
  collectReviewContext,
  fileAtRevision,
  fileBehindLink,
  MAX_DIFF_CHARS,
  normalizeRepoPath,
  revisionEntry,
} from './context.js';
import { dedupeDecisions, dedupeFindings } from './findings.js';
// The structured side of the review: a value a schema-driven request was
// validated by, and the plan it carries. The tolerant parsers of a
// hand-written answer are not reachable through this import.
import {
  groundRequirements,
  parseStructuredAssessment,
  parseStructuredDecisions,
  parseStructuredFindings,
  parseStructuredVerdicts,
  reconcilePlan,
} from './parsing/structured.js';
import { DEFAULT_REVIEW_PROFILE, gateOf, resolveCatalogProfile } from './profiles.js';
import { composeStagePrompt, contextBlock, requirementsBlock } from './prompts.js';
import { renderReviewReport, verdictOf } from './report.js';
import { advanceBaseline, checkFreshness } from './requirements.js';
import { schemaHashOf, schemaPathFor } from './schemas.js';
import { buildDefinitionSnapshot, type ReviewDefinitionSnapshot } from './snapshot.js';
import {
  type ResolvedAssessmentStage,
  type ResolvedLaterStage,
  type ResolvedNormalizeStage,
  type ResolvedReviewerStage,
  type ResolvedReviewProfile,
  type ResolvedVerificationStage,
  resolveReviewProfile,
  unfinishedSteps,
} from './stages.js';
import {
  type Decision,
  type Finding,
  type IssueRequirements,
  REVIEW_ROLES,
  type ReviewContext,
  type ReviewDefinitionProvenance,
  type ReviewImprovements,
  type ReviewRun,
  type ReviewTarget,
  type StepOutcome,
} from './types.js';

/** The ids of the steps of the pipeline — they never change. */
export const REVIEW_STEP_IDS = [
  'collect-context',
  'build-bundle',
  'review-correctness',
  'review-architecture',
  'review-tests',
  'verify-findings',
  'normalize-findings',
  'check-isolation',
  'render-report',
] as const;

/**
 * The ids of the steps of a review with a governing Issue.
 *
 * They come after the steps of the pipeline and only when the review has an
 * Issue: a review without requirements behaves exactly as it did before.
 */
const CHECK_REQUIREMENTS_STEP = 'check-requirements';
const UPDATE_REQUIREMENTS_STEP = 'update-requirements';
/** The step that checks that no two stages of the run shared a conversation. */
const CHECK_ISOLATION_STEP = 'check-isolation';

// A link is never followed when a file of the run is read: the file it names
// is outside the run, and the run neither reads nor touches it.
const NO_FOLLOW = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;

export const REQUIREMENTS_STEP_IDS = [CHECK_REQUIREMENTS_STEP, UPDATE_REQUIREMENTS_STEP] as const;

/**
 * The longest session name the CLI of ChatGPT accepts.
 *
 * The name reaches the command line of `chatgpt-use`, which takes at most 64
 * characters. A longer name is refused by the CLI, and a refused session is a
 * refused request.
 */
const MAX_SESSION_NAME_LENGTH = 64;

/**
 * The name of the ChatGPT session of an Issue.
 *
 * The session is a group of tabs of the browser `chatgpt-use` drives: one
 * session per Issue keeps the conversations of two Issues apart, and every
 * stage of one Issue of one run shares it.
 *
 * The name is derived from the run and the Issue, so two runs of one Issue
 * never share a session and two Issues of one run never share one. A run id
 * that is not a plain name is hashed, and a name that does not fit the
 * session name of the CLI is hashed too: the name has to fit.
 */
export function sessionForIssue(runId: string, issue: number): string {
  const digest = createHash('sha256').update(runId).digest('hex').slice(0, 16);
  const safe = /^[A-Za-z0-9-]{1,36}$/.test(runId) ? runId : digest;
  const name = `10x-review-${safe}-i${issue}`;
  // The name has to fit the session name of the CLI: a long run id and a
  // long Issue number can make it longer than the CLI accepts, and a name
  // the CLI refuses is a refused request. The hashed run id is short enough
  // for every Issue number.
  if (name.length <= MAX_SESSION_NAME_LENGTH) return name;
  return `10x-review-${digest}-i${issue}`;
}

/**
 * The name of the ChatGPT session of a run without a governing Issue.
 *
 * A run without an Issue has no Issue to name its session after, but it
 * still needs one of its own: two independent reviews must not share the
 * tabs of the shared session of the CLI, and the name of a run is what keeps
 * them apart. The name carries no Issue, so it never collides with the
 * session of a run that judges one.
 */
export function sessionForRun(runId: string): string {
  const digest = createHash('sha256').update(runId).digest('hex').slice(0, 16);
  const safe = /^[A-Za-z0-9-]{1,36}$/.test(runId) ? runId : digest;
  const name = `10x-review-${safe}`;
  // The name has to fit the session name of the CLI, or the CLI refuses it.
  if (name.length <= MAX_SESSION_NAME_LENGTH) return name;
  return `10x-review-${digest}`;
}

/** What the pipeline needs to run a review. */
export interface ReviewPipelineOptions {
  /** The backend that answers — never a provider, never a browser. */
  backend: AiBackend;
  /** What is reviewed. */
  target: ReviewTarget;
  /**
   * The collector of the context.
   *
   * The default collects it from the repository; the tests collect their own,
   * so that the pipeline runs without a repository, a browser or credentials.
   */
  collect?: (target: ReviewTarget) => Promise<ReviewContext>;
  /** The model the reviewers use. */
  model?: string;
  /** The timeout of a request, in milliseconds. */
  timeoutMs?: number;
  /** The id of the run — the name of its directory. */
  runId?: string;
  /** The directory of the run — the default is the directory of the app. */
  runDir?: string;
  /** The label of the backend in the report. */
  backendLabel?: string;
  /**
   * The clock of the run, in milliseconds.
   *
   * The tests replace it to read the timings without a wall-clock sleep; a
   * real run uses `Date.now`.
   */
  now?: Clock;
  /** The provider underneath the backend, when it drives one. */
  provider?: string;
  /**
   * The ChatGPT Project that receives newly created ChatGPT conversations.
   *
   * Only ChatGPT backends use it; others reject it at the request boundary.
   */
  chatgptProject?: string;
  /**
   * The ChatGPT session of the run — the tab the conversations of the Issue
   * live in.
   *
   * The default is a session of its own for the Issue of the run; an explicit
   * name of the caller wins.
   *
   * When absent, a review with an Issue generates one stable, deterministic
   * session per Issue and reuses it across all reviewer/verification/assessment
   * requests for that Issue. This override is not a review profile.
   */
  chatgptSession?: string;
  /**
   * The cost/coverage profile — `standard` (the full review) when absent.
   *
   * A stage the profile omits is reported as `skipped`, with the reason, so
   * that a reader never mistakes the run for the full review. The id is the
   * id of a definition of the catalog: a profile of the user is named by its
   * own id, and the built-in ids are reserved.
   */
  profile?: string;
  /**
   * The catalog the profile is resolved against.
   *
   * The default is the whole catalog — the packaged definitions and the ones
   * of the user. A caller that already read it passes it, so that the run and
   * the validation that preceded it see the same definitions.
   */
  catalog?: ReviewCatalog;
  /**
   * Whether the definitions of the repository are read.
   *
   * They are not read by default: a repository is not the user, and the code
   * that is reviewed must not be able to change the instructions of the
   * reviewers or the gate of the verdict. A caller that asks for them gets a
   * catalog in which they may only **add** definitions.
   *
   * It has no effect when the caller passes its own catalog: the catalog is
   * the one the run uses.
   */
  includeProject?: boolean;
  /**
   * Abort the run. Queued backend work must not start after abort; active work
   * is cancelled when the backend supports cancellation.
   */
  signal?: AbortSignal;
}

function cancelledOutcome(requestId: string): BackendOutcome<BackendResponse> {
  return {
    ok: false,
    failure: {
      kind: 'cancelled',
      message: `The request '${requestId}' was cancelled before it started.`,
      submission: 'not_submitted',
    },
  };
}

/**
 * Deterministic, collision-resistant ChatGPT session id for one Issue in one
 * review run. Different Issues and different runs get different sessions by
 * default. The format is readable but the hash makes collisions impractical.
 *
 * The name has to fit the session name of the CLI: a name that is longer than
 * the CLI accepts is a refused request, and a run id of a UUID is longer than
 * the room that is left for it. The run id is shortened to what fits — the
 * hash of the run, the repository and the Issue keeps the name unique.
 */
export function reviewIssueSessionId(runId: string, repository: string, issue: number): string {
  const digest = createHash('sha256')
    .update(`${runId}\n${repository}\n${issue}`)
    .digest('hex')
    .slice(0, 16);
  const suffix = `-i${issue}-${digest}`;
  const room = MAX_SESSION_NAME_LENGTH - '10x-review-'.length - suffix.length;
  const safeRun =
    room > 0 ? runId.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, room) || 'run' : 'run';
  return `10x-review-${safeRun}${suffix}`;
}

/** The clock of the pipeline — the seam the tests replace to read the timings. */
export type Clock = () => number;

/**
 * The state of a step, with the time it took and what answered it.
 *
 * The duration and the bounds come from the same two readings of one clock: a
 * stage that kept its own clock and a run that kept another would report two
 * durations that disagree.
 */
function step(
  now: Clock,
  id: string,
  status: StepOutcome['status'],
  detail: string | undefined,
  startedAt: number,
  extra?: Partial<
    Pick<
      StepOutcome,
      | 'queueWaitMs'
      | 'activeSlots'
      | 'submission'
      | 'failureKind'
      | 'omittedByProfile'
      | 'requestId'
      | 'stage'
      | 'schemaHash'
      | 'conversationId'
      | 'answered'
      | 'unverified'
    >
  >,
): StepOutcome {
  const finishedAt = now();
  return {
    id,
    status,
    ...(detail ? { detail } : {}),
    durationMs: finishedAt - startedAt,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(finishedAt).toISOString(),
    ...(extra?.queueWaitMs !== undefined ? { queueWaitMs: extra.queueWaitMs } : {}),
    ...(extra?.activeSlots !== undefined ? { activeSlots: extra.activeSlots } : {}),
    ...(extra?.submission !== undefined ? { submission: extra.submission } : {}),
    ...(extra?.failureKind !== undefined ? { failureKind: extra.failureKind } : {}),
    ...(extra?.omittedByProfile !== undefined ? { omittedByProfile: extra.omittedByProfile } : {}),
    ...(extra?.requestId !== undefined ? { requestId: extra.requestId } : {}),
    ...(extra?.stage !== undefined ? { stage: extra.stage } : {}),
    ...(extra?.schemaHash !== undefined ? { schemaHash: extra.schemaHash } : {}),
    ...(extra?.conversationId !== undefined ? { conversationId: extra.conversationId } : {}),
    ...(extra?.answered !== undefined ? { answered: extra.answered } : {}),
    ...(extra?.unverified !== undefined ? { unverified: extra.unverified } : {}),
  };
}

/**
 * What the backend reported about a request, as the fields of its step.
 *
 * The queue wait is measured by the backend that queues; the caller subtracts
 * it from its own wall clock to get the time the provider really worked. A
 * backend without a queue reports nothing, and the step says nothing either.
 * A failure carries its kind and whether it reached the model — it says what
 * can be done next: `not_submitted` can be sent again, `submitted` resumed.
 *
 * The conversation is reported for every answer, not only for the answer the
 * stage was happy with: a stage that got a truncated or an unusable answer
 * answered in a conversation like any other, and a run that keeps the
 * conversation only of its successful stages hides a stage that shares the
 * history of another one. Every branch that handled a response goes through
 * this helper, so the branches cannot drift apart.
 */
function backendExtra(
  outcome: BackendOutcome<BackendResponse>,
): Partial<
  Pick<
    StepOutcome,
    'queueWaitMs' | 'activeSlots' | 'submission' | 'failureKind' | 'conversationId' | 'answered'
  >
> {
  const queueWaitMs = outcome.ok ? outcome.value.queueWaitMs : outcome.failure.queueWaitMs;
  const activeSlots = outcome.ok ? outcome.value.activeSlots : outcome.failure.activeSlots;
  const answer = answerState(outcome);
  return {
    ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
    ...(activeSlots !== undefined ? { activeSlots } : {}),
    ...(answer.conversationId ? { conversationId: answer.conversationId } : {}),
    ...(answer.answered ? { answered: true } : {}),
    ...(outcome.ok
      ? {}
      : { failureKind: outcome.failure.kind, submission: outcome.failure.submission }),
  };
}

/**
 * The id of the request of a step — recorded only when the request reached the
 * backend.
 *
 * A request that was never submitted has no answer and no request to look up:
 * the record names the id of a request only when the request ran, so a
 * recovery never targets a request that the backend refused before it sent
 * it.
 */
function requestIdOf(
  outcome: BackendOutcome<BackendResponse>,
  requestId: string,
): { requestId: string } | Record<string, never> {
  return answerState(outcome).answered ? { requestId } : {};
}

/**
 * What an outcome of a request says about the answer it got.
 *
 * A request that reached the model answered, even when the answer was not
 * usable — the failure carries the conversation of that answer, and the stage
 * keeps its place in the audit of the isolation. A request that was never
 * submitted has no answer at all: nothing answered, and there is no
 * conversation to name.
 *
 * The flag says that the request was sent to the backend and that it may have
 * reached the model, not that an answer came back: the failure kind of the
 * step says that — `invalid_output` is a model that answered and a contract
 * that refused the answer, `timeout` is an answer that never came back. A
 * prompt that reached the model is a part of the history of the conversation
 * either way, and a stage that hides it would hide a shared conversation.
 *
 * A stage that answered in a conversation nobody named is not a stage without
 * an answer: it is a stage whose answer is unknown, and the audit of the
 * isolation must say that it could not be checked instead of passing a check
 * it did not carry out.
 */
function answerState(outcome: BackendOutcome<BackendResponse>): {
  answered?: boolean;
  conversationId?: string;
} {
  if (outcome.ok) {
    return {
      answered: true,
      ...(outcome.value.conversationId ? { conversationId: outcome.value.conversationId } : {}),
    };
  }
  if (outcome.failure.submission === 'not_submitted') return {};
  return {
    answered: true,
    ...(outcome.failure.conversationId ? { conversationId: outcome.failure.conversationId } : {}),
  };
}

/**
 * The isolation of the stages of a run — checked, not promised.
 *
 * A conversation is the unit of the history of the model: a stage that answers
 * in the conversation of another stage sees the prompts and the answers that
 * came before it, and the agreement of the two is no longer independent
 * evidence. The roles of a review are independent by contract, so two stages
 * that shared a conversation break it — the check names them and fails.
 *
 * The check has three answers, and they are kept apart:
 *
 * - `passed` — every stage that got an answer named its conversation, and no
 *   two of them share one;
 * - `failed` — two stages answered in one conversation: the independence of
 *   the roles is broken, and the run fails;
 * - `unavailable` — the isolation could not be checked: the backend reported no
 *   conversation, or reported one for only some of the stages that answered.
 *   A check that saw nothing is not a check that passed, so the step says so
 *   instead of claiming an isolation it did not see — but the run is not
 *   broken either: the verdict of the run is the verdict of the change, and
 *   the report carries the note that the isolation was not observed.
 *
 * The advisory assessment is audited, but it does not gate: it is not a stage
 * of the record and it never gates the verdict. Its conversation is reported
 * all the same, so a reader sees that the assessment of the run shares its
 * history with a stage of it.
 */
function isolationOf(
  steps: readonly StepOutcome[],
  assessment?: { answered?: boolean; conversationId?: string },
): { status: 'passed' | 'failed' | 'unavailable'; detail: string } {
  const entries: { id: string; conversationId?: string }[] = [];
  for (const outcome of steps) {
    if (outcome.answered !== true) continue;
    entries.push({
      id: outcome.id,
      ...(outcome.conversationId ? { conversationId: outcome.conversationId } : {}),
    });
  }
  if (entries.length === 0) {
    return {
      status: 'unavailable',
      detail:
        'no stage of the run got an answer — the isolation of the stages could not be checked',
    };
  }
  const unnamed = entries.filter((entry) => !entry.conversationId);
  if (unnamed.length > 0) {
    return {
      status: 'unavailable',
      detail:
        `the backend reported no conversation for ${unnamed.map((entry) => entry.id).join(', ')}` +
        ' — the isolation of the stages could not be checked',
    };
  }
  const byConversation = new Map<string, Set<string>>();
  for (const entry of entries) {
    const conversation = entry.conversationId as string;
    const stages = byConversation.get(conversation) ?? new Set<string>();
    stages.add(entry.id);
    byConversation.set(conversation, stages);
  }
  const shared = [...byConversation.entries()].filter(([, stages]) => stages.size > 1);
  const advisory = advisoryNote(assessment, byConversation);
  if (shared.length === 0) {
    return {
      status: 'passed',
      detail: `${byConversation.size} conversations, no two stages of the run share one${advisory}`,
    };
  }
  const detail = shared
    .map(
      ([conversation, stages]) =>
        `${[...stages].join(', ')} share the conversation ${conversation}`,
    )
    .join('; ');
  return {
    status: 'failed',
    detail: `the stages of the run are not isolated — ${detail}${advisory}`,
  };
}

/**
 * The note about the advisory assessment of the run.
 *
 * The assessment is audited, but it never gates the verdict: a note that says
 * so is the whole of its place in the check.
 */
function advisoryNote(
  assessment: { answered?: boolean; conversationId?: string } | undefined,
  byConversation: ReadonlyMap<string, Set<string>>,
): string {
  if (assessment?.answered !== true) return '';
  if (!assessment.conversationId) {
    return ' — the advisory assessment answered without a conversation (it does not gate the verdict)';
  }
  const stages = byConversation.get(assessment.conversationId);
  if (!stages || stages.size === 0) return '';
  return (
    ` — the advisory assessment answered in the conversation of ${[...stages].join(', ')}` +
    ' (it does not gate the verdict)'
  );
}

/**
 * The structured result of a stage that asked for a schema.
 *
 * A stage that asks for a schema must be answered with the validated
 * structured result: the text of the answer is never scanned for JSON, and a
 * backend that answers with text only has not done what the request asked
 * for. The stage fails instead of reading the text — the free-text parsers
 * stay a public helper of the package, but they are not a second way for a
 * structured stage to succeed.
 */
function structuredResult(outcome: BackendOutcome<BackendResponse>): unknown | undefined {
  return outcome.ok ? outcome.value.structured : undefined;
}

/** The lines of a file around a line — the lines with their numbers. */
function sliceWithNumbers(lines: string[], line: number | undefined): string {
  if (line === undefined || line < 1 || line > lines.length) {
    return lines
      .slice(0, 40)
      .map((contentLine, index) => `${index + 1}: ${contentLine}`)
      .join('\n');
  }
  const from = Math.max(0, line - 16);
  const to = Math.min(lines.length, line + 15);
  return lines
    .slice(from, to)
    .map((contentLine, index) => `${from + index + 1}: ${contentLine}`)
    .join('\n');
}

/** The excerpt of a file around a line — the lines with their numbers. */
async function excerptOf(
  repoRoot: string,
  finding: Finding,
  tracked: Set<string>,
  deleted: Set<string>,
  secret: Set<string>,
  baseSha: string,
  headSha: string,
): Promise<{
  text: string;
  exists: boolean;
  lineInRange: boolean;
  deleted: boolean;
  withheld: boolean;
}> {
  if (!finding.file) {
    return { text: '', exists: false, lineInRange: false, deleted: false, withheld: false };
  }
  const name = normalizeRepoPath(finding.file);
  // A file that may hold a secret is never read: its content must not reach
  // the backend, and a finding about it cannot be settled.
  if (secret.has(name)) {
    return {
      text: '(the content of this file is withheld: it may hold a secret)',
      exists: false,
      lineInRange: false,
      deleted: false,
      withheld: true,
    };
  }
  // Only a file of the revision under review is read: a local file that was
  // never committed (a secret, a key) must not reach the backend. The links
  // are followed in the revision as well: the target of a symlink is a part
  // of the revision, not a property of the checkout.
  const behind = await fileBehindLink(repoRoot, headSha, name, tracked);
  if (!behind) {
    // The file is not in the head — it may be a file the change removed. Its
    // content is read from the base revision: a deletion is a change, and a
    // finding about it must be judged on the code it removed, not on the
    // absence of the file.
    if (!deleted.has(name)) {
      return { text: '', exists: false, lineInRange: false, deleted: false, withheld: false };
    }
    // The links of the base revision are followed as well: the content of a
    // link is the file behind it, not the path it points at.
    const baseFiles = new Set([...tracked, ...deleted]);
    const behindBase = await fileBehindLink(repoRoot, baseSha, name, baseFiles);
    if (!behindBase && (await revisionEntry(repoRoot, baseSha, name))?.symlink) {
      // The link of the base revision points at a file that is not in it:
      // there is no code to show.
      return { text: '', exists: false, lineInRange: false, deleted: true, withheld: false };
    }
    // The file behind the link is the file that is read, so it is the one
    // that decides whether its content may be read.
    if (behindBase && secret.has(behindBase)) {
      return {
        text: '(the content of this file is withheld: it may hold a secret)',
        exists: false,
        lineInRange: false,
        deleted: true,
        withheld: true,
      };
    }
    const content = await fileAtRevision(repoRoot, baseSha, behindBase ?? name);
    if (content === undefined) {
      return { text: '', exists: false, lineInRange: false, deleted: true, withheld: false };
    }
    const lines = content.split('\n');
    // The line of a finding about a deleted file is the line it had in the
    // base revision — the diff of a deletion numbers the lines it removes.
    const line = finding.line;
    const lineInRange = placeInFile(lineCount(content), line, finding.endLine);
    return {
      text: sliceWithNumbers(lines, line),
      exists: true,
      lineInRange,
      deleted: true,
      withheld: false,
    };
  }
  // A tracked symlink may point at a file that may hold a secret: the file
  // behind the link is the file that is read, so it is the one that decides.
  if (secret.has(behind)) {
    return {
      text: '(the content of this file is withheld: it may hold a secret)',
      exists: false,
      lineInRange: false,
      deleted: false,
      withheld: true,
    };
  }
  // The content comes from the commit under review, not from the disk: a file
  // that changes while the reviewers run must not reach the backend.
  const content = await fileAtRevision(repoRoot, headSha, behind);
  if (content === undefined) {
    return { text: '', exists: false, lineInRange: false, deleted: false, withheld: false };
  }
  const lines = content.split('\n');
  const line = finding.line;
  const lineInRange = placeInFile(lineCount(content), line, finding.endLine);
  if (line === undefined) {
    return {
      text: lines.slice(0, 40).join('\n'),
      exists: true,
      lineInRange: true,
      deleted: false,
      withheld: false,
    };
  }
  const from = Math.max(0, line - 16);
  const to = Math.min(lines.length, line + 15);
  const text = lines
    .slice(from, to)
    .map((contentLine, index) => `${from + index + 1}: ${contentLine}`)
    .join('\n');
  return { text, exists: true, lineInRange, deleted: false, withheld: false };
}

/**
 * The number of lines of a file.
 *
 * A file that ends with a newline does not have a line after it: the split
 * leaves an empty element behind, and a line that is not there is not a place
 * where a defect may live.
 */
function lineCount(content: string): number {
  if (content === '') return 0;
  const lines = content.split('\n').length;
  return content.endsWith('\n') ? lines - 1 : lines;
}

/**
 * The place a finding points at is in the file.
 *
 * A finding names a line, and sometimes the last line of the range it covers.
 * Both must be inside the file: a finding that spans lines the file does not
 * have points at nothing, and it cannot be a defect of this change.
 */
function placeInFile(
  lines: number,
  line: number | undefined,
  endLine: number | undefined,
): boolean {
  if (line !== undefined && (line < 1 || line > lines)) return false;
  if (endLine !== undefined && (endLine < 1 || endLine > lines)) return false;
  if (line !== undefined && endLine !== undefined && endLine < line) return false;
  return true;
}

/**
 * The files that mention a file — the callers of a change.
 *
 * A search that failed is not a search that found nothing. `git grep` exits
 * with 1 when nothing matches, but it can also fail with another code (a
 * revision that is not there, an output that does not fit into the buffer),
 * and it can report a failure on stderr while it still exits with 0 — the
 * answer of such a search is missing the files it could not read. The two
 * answers are told apart, because a verifier that is told "no other file
 * mentions it" on the strength of a failed search judges a finding on
 * material that was never collected.
 */
export async function callersOf(
  repoRoot: string,
  file: string,
  revision: string,
): Promise<{ callers: string[]; failure?: string; truncated?: boolean }> {
  // Trusted host-side: the git of the developer. The search is a part of the
  // evidence of the verification, not a program that a model controls.
  const { execFile } = await import('node:child_process');
  return new Promise((resolve) => {
    execFile(
      'git',
      // The search runs in the revision under review, not in the working tree:
      // the callers of a change are the ones of the code that is reviewed, and
      // a file that changes while the reviewers run must not reach the backend.
      // The name of the file is the pattern, and the revision is the tree it
      // is searched in. The pattern follows `-e`: a name that starts with a
      // dash is a name of a file, not an option of the command. The names come
      // back NUL-separated and unquoted: a name that holds a newline or a
      // space is a name of a file, and the quoting of git would hide it.
      ['grep', '-z', '-l', '-F', '-e', file, revision],
      { cwd: repoRoot, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const reason = String(stderr).trim();
        // Git reports a failure on stderr, and it may do so while it exits
        // with 0: the answer of such a search is missing the files it could
        // not read.
        const reported = /^(error|fatal):/m.test(reason);
        const code =
          error && typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : undefined;
        const prefix = `${revision}:`;
        const names = stdout
          .split('\0')
          .filter((name) => name !== '')
          .map((name) => (name.startsWith(prefix) ? name.slice(prefix.length) : name))
          .filter((name) => name !== '');
        // The list of the callers is cut at twenty names: the material of a
        // verification is bounded. A cut list is not a whole list, and the
        // verifier is told that it is cut.
        const truncated = names.length > 20;
        const callers = names.slice(0, 20);
        if (reported || (code !== undefined && code !== 0 && code !== 1)) {
          resolve({
            callers,
            ...(truncated ? { truncated: true } : {}),
            failure:
              reason ||
              (error instanceof Error ? error.message : String(error)) ||
              'git grep failed',
          });
          return;
        }
        // Exit code 1 is the answer of git: nothing matches.
        if (code === 1) {
          resolve({ callers: [] });
          return;
        }
        if (error) {
          resolve({
            callers,
            ...(truncated ? { truncated: true } : {}),
            failure: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        resolve({ callers, ...(truncated ? { truncated: true } : {}) });
      },
    );
  });
}

/** The verification material of a finding — the excerpt, the callers, the claim. */
async function verificationMaterial(
  repoRoot: string,
  finding: Finding,
  tracked: Set<string>,
  deleted: Set<string>,
  secret: Set<string>,
  baseSha: string,
  headSha: string,
): Promise<{
  material: string;
  exists: boolean;
  lineInRange: boolean;
  withheld: boolean;
  callersFailure?: string;
}> {
  const excerpt = await excerptOf(repoRoot, finding, tracked, deleted, secret, baseSha, headSha);
  const search = finding.file
    ? await callersOf(repoRoot, finding.file, excerpt.deleted ? baseSha : headSha)
    : { callers: [] as string[] };
  const callers = search.callers;
  // The list of the callers is cut at twenty names: the material is bounded.
  // The verifier is told that the list is cut, so that it does not read a
  // whole list in a part of one.
  const callersCut = search.truncated
    ? 'The list of the files that mention it is cut: it shows the first twenty of more.'
    : '';
  // The excerpt comes from the repository: a fence that it cannot close keeps
  // it data and not an instruction. The claim of the reviewer carries the
  // text of the repository too — a reviewer that quotes the change quotes an
  // instruction with it.
  const excerptText = excerpt.text || '(the file could not be read)';
  const excerptFence = fenceFor(excerptText);
  const claim = [
    `Title: ${finding.title}`,
    `Location: ${finding.file ?? '(none)'}${finding.line ? `:${finding.line}` : ''}`,
    `Claim: ${finding.problem}`,
    `Failure scenario: ${finding.impact}`,
    finding.evidence.length > 0 ? `Evidence of the reviewer: ${finding.evidence.join(' ')}` : '',
  ]
    .filter((part) => part !== '')
    .join('\n');
  const claimFence = fenceFor(claim);
  // The names of the files that mention the finding are names of the
  // repository: they are data too.
  const callersText = callers.join('\n');
  const callersFence = fenceFor(callersText);
  // The message of a failed search names the files of the repository: it is
  // data too, and a fence that it cannot close keeps it data.
  const failureText = search.failure ?? '';
  const failureFence = fenceFor(failureText);
  const material = [
    `## ${finding.id}`,
    `Severity: ${finding.severity} | Category: ${finding.category}`,
    `The claim of the reviewer:`,
    claimFence,
    claim,
    claimFence,
    `Excerpt of the source:`,
    excerptFence,
    excerptText,
    excerptFence,
    excerpt.deleted
      ? `The change deletes this file: the excerpt is its content in the base revision (${baseSha.slice(0, 7)}).`
      : '',
    callers.length > 0
      ? `Files that mention it:\n${callersFence}text\n${callersText}\n${callersFence}`
      : '',
    callersCut,
    search.failure
      ? `The files that mention it could not be searched: the search failed.\n${failureFence}text\n${failureText}\n${failureFence}`
      : callers.length === 0
        ? 'No other file mentions it.'
        : '',
  ]
    .filter((part) => part !== '')
    .join('\n');
  return {
    material,
    exists: excerpt.exists,
    lineInRange: excerpt.lineInRange,
    withheld: excerpt.withheld,
    ...(search.failure ? { callersFailure: search.failure } : {}),
  };
}

/**
 * Verify the candidate findings of a review.
 *
 * A finding is confirmed only when an independent pass confirms it with
 * evidence, and it is rejected when the material shows that its scenario
 * cannot happen. Everything else stays unverified — a model that answered
 * with valid JSON has proven nothing.
 */
async function verifyCandidates(options: {
  backend: AiBackend;
  runId: string;
  candidates: Finding[];
  repoRoot: string;
  /** The files of the revision under review — only they are read. */
  tracked: Set<string>;
  /** The files the change removes — they are read from the base revision. */
  deleted: Set<string>;
  /** The files that may hold a secret — their content is never read. */
  secret: Set<string>;
  /** The commit of the base revision — the source of a deleted file. */
  baseSha: string;
  /** The commit of the revision under review — the source of every other file. */
  headSha: string;
  /** The requirements of the change — the governing Issue, when there is one. */
  requirements?: IssueRequirements;
  model?: string;
  timeoutMs?: number;
  chatgptProject?: string;
  /** The session of the run — the verification happens in the session of the Issue. */
  chatgptSession?: string;
  /** The directory the verification runs in — the project context of the run. */
  cwd?: string;
  /** Abort the verification: queued work must not start after abort. */
  signal?: AbortSignal;
  /** The clock of the run — the bounds and the duration of the stage. */
  now: Clock;
}): Promise<{ findings: Finding[]; step: StepOutcome }> {
  const { backend, runId, candidates, repoRoot, tracked, deleted, secret, baseSha, headSha, now } =
    options;
  const startedAt = now();
  const material: string[] = [];
  const mechanical = new Map<
    string,
    { exists: boolean; lineInRange: boolean; withheld: boolean; callersFailure?: string }
  >();
  for (const finding of candidates) {
    const prepared = await verificationMaterial(
      repoRoot,
      finding,
      tracked,
      deleted,
      secret,
      baseSha,
      headSha,
    );
    mechanical.set(finding.id, {
      exists: prepared.exists,
      lineInRange: prepared.lineInRange,
      withheld: prepared.withheld,
      ...(prepared.callersFailure ? { callersFailure: prepared.callersFailure } : {}),
    });
    material.push(prepared.material);
  }

  type ParsedVerdict = ReturnType<typeof parseStructuredVerdicts>['verdicts'][number];
  const resolveFinding = (
    finding: Finding,
    verdict: ParsedVerdict | undefined,
    contradictory: ReadonlySet<string>,
  ): Finding => {
    const state = mechanical.get(finding.id);
    // The content of a file that may hold a secret is never read: a finding
    // about it cannot be settled, and it is not dropped either.
    if (finding.file && state && state.withheld) {
      return {
        ...finding,
        verification: 'unverified' as const,
        verificationNote: 'the content of the file is withheld: it may hold a secret',
      };
    }
    // A finding that points at a file or a line that is not in the checkout
    // cannot be a defect of this change.
    if (finding.file && state && (!state.exists || !state.lineInRange)) {
      return {
        ...finding,
        verification: 'rejected' as const,
        verificationNote: state.exists
          ? 'the line is outside the file'
          : 'the file is not in the revision under review',
      };
    }
    if (contradictory.has(finding.id)) {
      return {
        ...finding,
        verification: 'unverified' as const,
        verificationNote: 'the verifier answered with contradictory verdicts',
      };
    }
    // The callers of a finding are part of its material: a verdict that rests
    // on a search that failed rests on material that was never collected, so
    // the finding is not settled.
    if (state?.callersFailure) {
      return {
        ...finding,
        verification: 'unverified' as const,
        verificationNote: `the files that mention it could not be found: ${state.callersFailure}`,
      };
    }
    if (!verdict) return { ...finding, verification: 'unverified' as const };
    if (verdict.verdict === 'confirmed' && verdict.evidence.trim() !== '') {
      // A finding with no location is a hypothesis, not a defect: it cannot
      // be confirmed, whatever the verifier says.
      if (!finding.file) {
        return {
          ...finding,
          verification: 'unverified' as const,
          verificationNote: verdict.note ?? 'the finding points at no file',
        };
      }
      if (finding.line === undefined) {
        return {
          ...finding,
          verification: 'unverified' as const,
          verificationNote: verdict.note ?? 'the finding points at no line',
        };
      }
      return {
        ...finding,
        verification: 'confirmed' as const,
        verificationNote: verdict.note ?? verdict.evidence,
        evidence: [...new Set([...finding.evidence, verdict.evidence])],
      };
    }
    // A rejection without evidence is no rejection: a finding is not dropped
    // because a model said so.
    if (verdict.verdict === 'rejected' && verdict.evidence.trim() !== '') {
      return {
        ...finding,
        verification: 'rejected' as const,
        verificationNote: verdict.note ?? verdict.evidence,
      };
    }
    return {
      ...finding,
      verification: 'unverified' as const,
      ...(verdict.note ? { verificationNote: verdict.note } : {}),
    };
  };

  // A model call is redundant when every candidate is already settled by
  // validated mechanical input: withheld content, a missing file/line, or a
  // caller search that failed. The outcome cannot change, and the skip reason
  // is recorded so the run explains why no verifier request was made.
  const needsModel = candidates.some((finding) => {
    const state = mechanical.get(finding.id);
    if (!finding.file) return true;
    if (!state) return true;
    if (state.withheld) return false;
    if (!state.exists || !state.lineInRange) return false;
    if (state.callersFailure) return false;
    return true;
  });
  if (!needsModel) {
    const findings = candidates.map((finding) =>
      resolveFinding(finding, undefined, new Set<string>()),
    );
    const confirmed = findings.filter((finding) => finding.verification === 'confirmed').length;
    const rejected = findings.filter((finding) => finding.verification === 'rejected').length;
    const unverified = findings.filter((finding) => finding.verification === 'unverified').length;
    return {
      findings,
      step: step(
        now,
        'verify-findings',
        'passed',
        `${candidates.length} candidates settled from validated mechanical input, ` +
          `${confirmed} confirmed, ${rejected} rejected, ${unverified} unverified — no verifier model call needed`,
        startedAt,
      ),
    };
  }

  let outputSchemaPath: string | undefined;
  try {
    outputSchemaPath = await schemaPathFor('verification');
  } catch (error) {
    return {
      findings: candidates,
      step: step(
        now,
        'verify-findings',
        'failed',
        `verification schema unavailable: ${error instanceof Error ? error.message : String(error)}`,
        startedAt,
      ),
    };
  }
  const request = {
    requestId: `${runId}-verify`,
    // The verifier judges the claims against the same requirements the
    // reviewers got: a claim about the requirements of the change is settled
    // against the Issue, the same as a claim about the code.
    prompt: composeStagePrompt('verification', {
      context: [
        options.requirements ? requirementsBlock(options.requirements) : '',
        ...material,
      ].filter((part) => part !== ''),
    }),
    ...(options.model ? { model: options.model } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.chatgptProject ? { chatgptProject: options.chatgptProject } : {}),
    ...(options.chatgptSession ? { chatgptSession: options.chatgptSession } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    outputSchemaPath,
    ...(options.signal ? { signal: options.signal } : {}),
  };

  let outcome: BackendOutcome<BackendResponse>;
  if (options.signal?.aborted) {
    outcome = cancelledOutcome(request.requestId);
  } else {
    try {
      outcome = await backend.ask(request);
    } catch (error) {
      return {
        findings: candidates,
        step: step(
          now,
          'verify-findings',
          'failed',
          error instanceof Error ? error.message : String(error),
          startedAt,
          {
            // A throw is not a typed outcome: the backend cannot say whether
            // the request ran. The record says so — the state is unknown, and
            // the request is named for an explicit recovery.
            failureKind: 'unknown_submission',
            submission: 'unknown',
            // The request may have reached the model, and a prompt that
            // reached the model is a part of the history of the
            // conversation, whether it answered or not.
            answered: true,
            requestId: request.requestId,
            stage: 'verification',
            schemaHash: schemaHashOf('verification'),
          },
        ),
      };
    }
  }
  if (!outcome.ok) {
    return {
      findings: candidates,
      step: step(
        now,
        'verify-findings',
        'failed',
        `${outcome.failure.kind}: ${outcome.failure.message}`,
        startedAt,
        {
          ...backendExtra(outcome),
          ...requestIdOf(outcome, request.requestId),
          stage: 'verification',
          schemaHash: schemaHashOf('verification'),
        },
      ),
    };
  }
  if (outcome.value.truncated) {
    return {
      findings: candidates,
      step: step(
        now,
        'verify-findings',
        'failed',
        'the answer of the verifier was cut off',
        startedAt,
        {
          ...backendExtra(outcome),
          requestId: request.requestId,
          stage: 'verification',
          schemaHash: schemaHashOf('verification'),
        },
      ),
    };
  }

  const structured = structuredResult(outcome);
  if (structured === undefined) {
    return {
      findings: candidates,
      step: step(
        now,
        'verify-findings',
        'failed',
        'the verifier answered without the validated structured result',
        startedAt,
        {
          ...backendExtra(outcome),
          requestId: request.requestId,
          stage: 'verification',
          schemaHash: schemaHashOf('verification'),
        },
      ),
    };
  }
  const parsed = parseStructuredVerdicts(structured);
  // Two verdicts for one finding that contradict each other settle nothing:
  // the order of the answer must not decide the state of a finding.
  const verdicts = new Map<string, (typeof parsed.verdicts)[number]>();
  const contradictory = new Set<string>();
  for (const verdict of parsed.verdicts) {
    const known = verdicts.get(verdict.id);
    if (!known) {
      verdicts.set(verdict.id, verdict);
      continue;
    }
    if (known.verdict !== verdict.verdict) {
      contradictory.add(verdict.id);
      continue;
    }
    // Two verdicts that say the same thing are one verdict: their evidence is
    // merged, so a finding is not settled by the order of the answer.
    verdicts.set(verdict.id, {
      ...known,
      evidence: mergeEvidence(known.evidence, verdict.evidence),
      note: known.note ?? verdict.note,
    });
  }
  const findings = candidates.map((finding) =>
    resolveFinding(finding, verdicts.get(finding.id), contradictory),
  );

  const confirmed = findings.filter((finding) => finding.verification === 'confirmed').length;
  // A verification that answered for nobody is not a verification that passed.
  const answered = candidates.filter((finding) => verdicts.has(finding.id)).length;
  // Two verdicts that contradict each other settle nothing: the verification
  // did not finish its work, and the step says so.
  const complete =
    parsed.invalid.length === 0 && answered === candidates.length && contradictory.size === 0;
  return {
    findings,
    step: step(
      now,
      'verify-findings',
      complete ? 'passed' : 'failed',
      `${candidates.length} candidates, ${confirmed} confirmed, ${answered} answered` +
        (parsed.invalid.length > 0 ? `, ${parsed.invalid.length} invalid verdicts` : '') +
        (contradictory.size > 0 ? `, ${contradictory.size} contradictory verdicts` : '') +
        (complete ? '' : ' — the verification is incomplete'),
      startedAt,
      {
        ...backendExtra(outcome),
        requestId: request.requestId,
        stage: 'verification',
        schemaHash: schemaHashOf('verification'),
      },
    ),
  };
}

/**
 * The evidence of two verdicts that agree — both of them, without a duplicate.
 */
function mergeEvidence(first: string, second: string): string {
  const parts = [first, second].map((part) => part.trim()).filter((part) => part !== '');
  return [...new Set(parts)].join('\n');
}

/**
 * The profile of a run, validated against the catalog.
 *
 * The option is typed, but the pipeline is exported and a profile can arrive
 * from a caller the type system never saw. A typo is refused here rather than
 * read as a profile that does not exist — and rather than quietly becoming
 * the full review, which would answer a cheaper question with a costlier one
 * nobody asked for. The error names the profiles the catalog knows.
 *
 * A definition that could not be read is refused by name: the run asked for
 * that profile, and a review of another one is a review nobody asked for.
 */
function profileOf(
  profile: string | undefined,
  catalog: ReviewCatalog,
  errors: readonly ReviewCatalogError[] = [],
): string {
  if (profile === undefined) return DEFAULT_REVIEW_PROFILE;
  const id = profile.trim().toLowerCase();
  resolveCatalogProfile(catalog, id, errors);
  return id;
}

/* ── the stages of a run ───────────────────────────────────────────────── */

/**
 * The state the stages of a run share.
 *
 * The stages are the handlers of the application: they read the context of
 * the run and write into it what they found — the steps they record, the
 * findings they report and the decisions they audit.
 */
interface StageRun {
  /** The options of the run. */
  options: ReviewPipelineOptions;
  /** The id of the run. */
  runId: string;
  /** The clock of the run. */
  now: Clock;
  /** The steps of the run, in the order of the pipeline. */
  steps: StepOutcome[];
  /** The context of the run — absent when the collection failed. */
  context?: ReviewContext;
  /** The brief of the run — empty when there is no context. */
  brief: string;
  /** The candidate findings the reviewer passes reported. */
  candidates: Finding[];
  /** The findings of the run — the candidates until the verification settles them. */
  findings: Finding[];
  /** The decisions the reviewer passes reported. */
  decisions: Decision[];
  /** The advisory assessment of the run. */
  improvements?: ReviewImprovements;
  /** ChatGPT session assigned to this run's requests, when any. */
  chatgptSession?: string;
}

/** What a reviewer pass reported — its step, its findings and its decisions. */
interface ReviewerResult {
  step: StepOutcome;
  findings: Finding[];
  decisions: Decision[];
}

/**
 * One reviewer pass — an independent request to the backend.
 *
 * The pass sees the brief of the run and nothing else: no role ever sees the
 * findings of another, and every pass is a request of its own.
 */
async function runReviewerStage(
  stage: ResolvedReviewerStage,
  run: StageRun,
): Promise<ReviewerResult> {
  const { options, runId, now } = run;
  const role = stage.role;
  const roleStart = now();
  if (options.signal?.aborted) {
    return {
      step: step(
        now,
        stage.id,
        'failed',
        'the review run was cancelled before this stage started',
        roleStart,
        { submission: 'not_submitted', failureKind: 'cancelled' },
      ),
      findings: [],
      decisions: [],
    };
  }
  if (!run.context || !run.brief) {
    return {
      step: step(now, stage.id, 'skipped', 'no brief to review', roleStart),
      findings: [],
      decisions: [],
    };
  }
  let outputSchemaPath: string | undefined;
  try {
    outputSchemaPath = await schemaPathFor('reviewer');
  } catch (error) {
    return {
      step: step(
        now,
        stage.id,
        'failed',
        `reviewer schema unavailable: ${error instanceof Error ? error.message : String(error)}`,
        roleStart,
      ),
      findings: [],
      decisions: [],
    };
  }
  const request = {
    requestId: `${runId}-${role}`,
    prompt: composeStagePrompt(role, {
      instructions: stage.instructions,
      context: [run.brief],
    }),
    ...(options.model ? { model: options.model } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.chatgptProject ? { chatgptProject: options.chatgptProject } : {}),
    ...(run.chatgptSession ? { chatgptSession: run.chatgptSession } : {}),
    // The project context of the run: the worktree of the change, not the
    // directory the shell of the developer happens to be in.
    cwd: run.options.target.cwd,
    outputSchemaPath,
    ...(options.signal ? { signal: options.signal } : {}),
  };
  let outcome: BackendOutcome<BackendResponse>;
  if (options.signal?.aborted) {
    outcome = cancelledOutcome(request.requestId);
  } else {
    try {
      outcome = await options.backend.ask(request);
    } catch (error) {
      return {
        step: step(
          now,
          stage.id,
          'failed',
          error instanceof Error ? error.message : String(error),
          roleStart,
          {
            // A throw is not a typed outcome: the backend cannot say whether
            // the request ran. The record says so — the state is unknown, and
            // the request is named for an explicit recovery.
            failureKind: 'unknown_submission',
            submission: 'unknown',
            // The request may have reached the model, and a prompt that
            // reached the model is a part of the history of the
            // conversation, whether it answered or not.
            answered: true,
            requestId: request.requestId,
            stage: 'reviewer',
            schemaHash: schemaHashOf('reviewer'),
          },
        ),
        findings: [],
        decisions: [],
      };
    }
  }
  if (!outcome.ok) {
    return {
      step: step(
        now,
        stage.id,
        'failed',
        `${outcome.failure.kind}: ${outcome.failure.message}`,
        roleStart,
        {
          ...backendExtra(outcome),
          ...requestIdOf(outcome, request.requestId),
          stage: 'reviewer',
          schemaHash: schemaHashOf('reviewer'),
        },
      ),
      findings: [],
      decisions: [],
    };
  }
  if (outcome.value.truncated) {
    return {
      step: step(now, stage.id, 'failed', 'the answer of the reviewer was cut off', roleStart, {
        ...backendExtra(outcome),
        requestId: request.requestId,
        stage: 'reviewer',
        schemaHash: schemaHashOf('reviewer'),
      }),
      findings: [],
      decisions: [],
    };
  }
  const structured = structuredResult(outcome);
  if (structured === undefined) {
    return {
      step: step(
        now,
        stage.id,
        'failed',
        'the reviewer answered without the validated structured result',
        roleStart,
        {
          ...backendExtra(outcome),
          requestId: request.requestId,
          stage: 'reviewer',
          schemaHash: schemaHashOf('reviewer'),
        },
      ),
      findings: [],
      decisions: [],
    };
  }
  // Structured output comes from the upstream schema-validated envelope.
  // Do not scrape JSON from free-form text for structured stages.
  const parsed = parseStructuredFindings(structured, role);
  const parsedDecisions = parseStructuredDecisions(structured, role);
  const invalidEntries = [...parsed.invalid, ...parsedDecisions.invalid];
  const invalid = invalidEntries.length > 0 ? `, ${invalidEntries.length} invalid` : '';
  return {
    step: step(
      now,
      stage.id,
      // An entry that did not pass the schema may be the defect that
      // matters: a reviewer that lost one is a reviewer that did not finish.
      invalidEntries.length > 0 ? 'failed' : 'passed',
      `${parsed.findings.length} findings, ${parsedDecisions.decisions.length} decisions${invalid}${invalidEntries.length > 0 ? ` — ${invalidEntries.join('; ')}` : ''}`,
      roleStart,
      {
        ...backendExtra(outcome),
        requestId: request.requestId,
        stage: 'reviewer',
        schemaHash: schemaHashOf('reviewer'),
      },
    ),
    findings: parsed.findings,
    decisions: parsedDecisions.decisions,
  };
}

/**
 * The reviewer passes of a plan.
 *
 * The passes are independent of each other: none of them sees the findings of
 * another. When the backend can take them at the same time they run
 * concurrently; when it cannot the deterministic serialized order is kept. The
 * capacity is the backend's own claim — absent means 1, and the pipeline never
 * exceeds it.
 */
async function runReviewerStages(
  stages: readonly ResolvedReviewerStage[],
  run: StageRun,
): Promise<ReviewerResult[]> {
  const capacity = run.options.backend.capabilities.maxConcurrentRequests ?? 1;
  const parallel =
    stages.length > 1 && capacity >= stages.length && Boolean(run.context && run.brief);
  if (!parallel) {
    const results: ReviewerResult[] = [];
    for (const stage of stages) {
      results.push(await runReviewerStage(stage, run));
    }
    return results;
  }
  return Promise.all(stages.map((stage) => runReviewerStage(stage, run)));
}

/**
 * The verification of the candidate findings.
 *
 * The stage is owned by the application: it judges every candidate finding on
 * its own, and the agreement of two reviewers never replaces it.
 */
async function runVerificationStage(
  stage: ResolvedVerificationStage,
  run: StageRun,
): Promise<void> {
  const unique = run.findings;
  if (unique.length === 0) {
    // Nothing to verify is a finished verification — the status 'skipped' is
    // for a step that could not run, and it makes the verdict incomplete.
    run.steps.push(step(run.now, stage.id, 'passed', 'no candidate finding to verify', run.now()));
    return;
  }
  const context = run.context;
  const verification = await verifyCandidates({
    backend: run.options.backend,
    runId: run.runId,
    candidates: unique,
    repoRoot: context?.repoRoot ?? '',
    tracked: new Set(context?.trackedFiles ?? []),
    deleted: new Set(context?.deletedFiles ?? []),
    secret: new Set(context?.secretFiles ?? []),
    baseSha: context?.baseSha ?? '',
    headSha: context?.headSha ?? '',
    ...(context?.requirements ? { requirements: context.requirements } : {}),
    ...(run.options.model ? { model: run.options.model } : {}),
    ...(run.options.timeoutMs !== undefined ? { timeoutMs: run.options.timeoutMs } : {}),
    ...(run.options.chatgptProject ? { chatgptProject: run.options.chatgptProject } : {}),
    ...(run.chatgptSession ? { chatgptSession: run.chatgptSession } : {}),
    cwd: run.options.target.cwd,
    ...(run.options.signal ? { signal: run.options.signal } : {}),
    now: run.now,
  });
  run.steps.push(verification.step);
  run.findings = dedupeFindings(verification.findings);
}

/**
 * The merge of the findings and of the decisions.
 *
 * Two roles that name the same finding name it once, and two roles that name
 * the same decision name it once.
 */
async function runNormalizeStage(stage: ResolvedNormalizeStage, run: StageRun): Promise<void> {
  const normalizeStart = run.now();
  // The decisions of the roles are merged too: two roles that name the same
  // decision name it once.
  run.decisions = dedupeDecisions(run.decisions);
  run.steps.push(
    step(
      run.now,
      stage.id,
      'passed',
      `${run.candidates.length} reported, ${run.findings.length} after the merge, ${run.decisions.length} decisions`,
      normalizeStart,
    ),
  );
}

/**
 * The advisory assessment of the follow-up improvements.
 *
 * It runs after the findings are settled and it never changes the verdict: it
 * is not a step of the run, and a failure of it leaves the verdict alone.
 */
async function runAssessmentStage(stage: ResolvedAssessmentStage, run: StageRun): Promise<void> {
  const { options } = run;
  if (options.signal?.aborted) {
    run.improvements = {
      status: 'unavailable',
      recommendations: [],
      detail: 'the review run was cancelled before the advisory assessment started',
    };
    return;
  }
  if (!run.context || !run.brief) {
    run.improvements = {
      status: 'unavailable',
      recommendations: [],
      detail: 'required review inputs are missing, so the advisory assessment was not run',
    };
    return;
  }
  run.improvements = await assessImprovements({
    backend: options.backend,
    runId: run.runId,
    context: run.context,
    brief: run.brief,
    findings: run.findings,
    instructions: stage.instructions,
    ...(options.model ? { model: options.model } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.chatgptProject ? { chatgptProject: options.chatgptProject } : {}),
    ...(run.chatgptSession ? { chatgptSession: run.chatgptSession } : {}),
    cwd: run.options.target.cwd,
    ...(options.signal ? { signal: options.signal } : {}),
    now: run.now,
  });
}

/**
 * The handlers of the stages — the registry is closed.
 *
 * A stage of a plan is run by the handler registered for its kind, and the
 * kinds are the ones of the application: a definition of the catalog selects
 * among the stages, it never brings a handler of its own.
 */
const STAGE_HANDLERS = {
  reviewer: runReviewerStage,
  verification: runVerificationStage,
  normalize: runNormalizeStage,
  assessment: runAssessmentStage,
} as const;

/** Run one stage of the plan — its kind decides the handler that runs it. */
async function runStage(stage: ResolvedLaterStage, run: StageRun): Promise<void> {
  switch (stage.kind) {
    case 'verification':
      await STAGE_HANDLERS.verification(stage, run);
      return;
    case 'normalize':
      await STAGE_HANDLERS.normalize(stage, run);
      return;
    case 'assessment':
      await STAGE_HANDLERS.assessment(stage, run);
      return;
  }
}

/**
 * Run the stages of a plan.
 *
 * The reviewer passes run first, in the order of the plan: they are
 * independent of each other, and the record keeps that order whatever the
 * order of the answers. The other stages run one after the other, and the
 * stages a profile omits keep their id in the record: an omission is
 * reported as skipped, never dropped.
 */
async function executeStages(
  plan: ResolvedReviewProfile,
  run: StageRun,
  refusal?: string,
): Promise<void> {
  const reviewerStages = plan.stages.filter(
    (stage): stage is ResolvedReviewerStage => stage.kind === 'reviewer',
  );
  if (refusal !== undefined) {
    // The run is refused: it asks the model nothing, and every stage of the
    // plan is recorded as skipped, with the reason. The stages the profile
    // omits keep their own reason — the omission is the coverage of the
    // profile, and the refusal is something else.
    for (const stage of plan.stages) {
      if (stage.kind === 'assessment') continue;
      run.steps.push(step(run.now, stage.id, 'skipped', refusal, run.now()));
    }
    for (const role of REVIEW_ROLES) {
      if (reviewerStages.some((stage) => stage.role === role)) continue;
      run.steps.push(
        step(
          run.now,
          `review-${role}`,
          'skipped',
          `the ${plan.id} profile does not run it`,
          run.now(),
          { omittedByProfile: true },
        ),
      );
    }
    if (!plan.stages.some((stage) => stage.kind === 'verification')) {
      run.steps.push(
        step(
          run.now,
          'verify-findings',
          'skipped',
          `the ${plan.id} profile does not verify the findings — every finding stays unverified`,
          run.now(),
          { omittedByProfile: true },
        ),
      );
    }
    return;
  }
  const results = await runReviewerStages(reviewerStages, run);
  // The canonical order of the plan is the record order: concurrent execution
  // must not make steps, findings or decisions depend on which model answered
  // first.
  for (const result of results) {
    run.steps.push(result.step);
    run.candidates.push(...result.findings);
    run.decisions.push(...result.decisions);
  }
  // The findings of the run are the candidates of the reviewers until the
  // verification settles them.
  run.findings = dedupeFindings(run.candidates);

  // The stages the profile omits keep their id: the omission is visible, and
  // a run with an omitted stage never approves a change.
  for (const role of REVIEW_ROLES) {
    if (reviewerStages.some((stage) => stage.role === role)) continue;
    run.steps.push(
      step(
        run.now,
        `review-${role}`,
        'skipped',
        `the ${plan.id} profile does not run it`,
        run.now(),
        {
          omittedByProfile: true,
        },
      ),
    );
  }
  if (!plan.stages.some((stage) => stage.kind === 'verification')) {
    // An unverified finding is a hypothesis: the profile reports it as such
    // and its gate already refuses to approve the change.
    run.steps.push(
      step(
        run.now,
        'verify-findings',
        'skipped',
        `the ${plan.id} profile does not verify the findings — every finding stays unverified`,
        run.now(),
        { omittedByProfile: true },
      ),
    );
  }

  for (const stage of plan.stages) {
    if (stage.kind === 'reviewer') continue;
    await runStage(stage, run);
  }

  // The advisory assessment is not a stage of the plan when the profile omits
  // it: the omission is recorded, never silent.
  if (!run.improvements) {
    run.improvements = {
      status: 'unavailable',
      recommendations: [],
      detail: run.options.signal?.aborted
        ? 'the review run was cancelled before the advisory assessment started'
        : `the ${plan.id} profile does not run the advisory assessment`,
    };
  }
}

/**
 * Run a review pipeline.
 *
 * The pipeline knows the backend contract and the repository — no browser, no
 * provider, no selector. Every step has a stable id and its outcome is
 * reported, whether it passed or failed.
 */
export async function runReviewPipeline(options: ReviewPipelineOptions): Promise<ReviewRun> {
  const { backend, target } = options;
  // Every stage of the plan of a review needs a validated structured result:
  // a backend that answers with free text only cannot serve them. The run is
  // refused here — before the context is collected and before a single
  // request is issued — and the message names the backend that works.
  if (!backend.capabilities.structuredOutput) {
    throw new Error(
      `The backend '${backend.name}' does not return a validated structured result — the review cannot run on it. Use the 'chatgpt-use' backend.`,
    );
  }
  // The session of a run is the isolation of its stages: a backend that
  // ignores it answers in a history nobody chose. The run is refused here —
  // before the context is collected and before a single request is issued.
  const requireSession = (session: string | undefined): void => {
    if (!session || backend.capabilities.sessionSelection) return;
    throw new Error(
      `The backend '${backend.name}' does not honour the session of a request — the review cannot run on it. Use the 'chatgpt-use' backend.`,
    );
  };
  requireSession(options.chatgptSession);
  // A run that judges an Issue asks in the generated session of that Issue:
  // the session is derived from the Issue, so the capability is required
  // before the context is collected. A backend that cannot honour a session
  // is refused before the repository is read, not after it.
  if (target.issue !== undefined) {
    requireSession(`issue-${target.issue}`);
  }
  const runId = options.runId ?? randomUUID();
  // The session of the run: one session per Issue, so the conversations of
  // two Issues never share a tab. An explicit session of the caller wins, and
  // a run without an Issue uses the shared session of the CLI.
  const effectiveOptions: ReviewPipelineOptions = { ...options };
  const now = options.now ?? Date.now;
  const startedAt = new Date(now()).toISOString();
  const steps: StepOutcome[] = [];
  const collect = options.collect ?? collectReviewContext;
  // The profile is validated before anything else happens. A name this
  // version does not know is a mistake of the caller, and collecting the
  // context first would run git and `gh` against the repository — the
  // collected context of a request that was never valid is wasted work, and
  // the caller waits for it before learning the name was wrong.
  // The catalog is read before anything is asked, and it is read tolerantly:
  // a definition of the user that could not be read is a mistake of the user
  // and it does not break a review of a profile that does not use it. The
  // profile the run asked for is the exception — it is resolved strictly, and
  // a definition that could not be read refuses the run by name.
  const { catalog, errors } = options.catalog
    ? { catalog: options.catalog, errors: [] as ReviewCatalogError[] }
    : inspectReviewCatalog(
        // The layer of the repository is the one of the repository under
        // review — and only when the caller asks for it.
        options.includeProject === true ? { includeProject: true, cwd: target.cwd } : {},
      );
  const profile = profileOf(options.profile, catalog, errors);
  // The plan of the run: the stages the profile runs, with the instructions
  // of their prompts. It is resolved before the first request — a prompt that
  // is missing, or that belongs to another stage, fails the run before it
  // asks anything. The contract of the stages belongs to the application and
  // is added to the instructions by `composeStagePrompt`, and the verification
  // has no configured part at all.
  const plan = resolveReviewProfile(catalog, profile);

  // A profile that demands the requirements judges the change against the
  // Issue that governs it. The command line refuses such a run before it
  // starts, and the pipeline refuses it too: a review that judged nothing
  // is not a review, and the model is asked nothing. The gate of the verdict
  // refuses the approval of such a run as well — this is the second line of
  // the same rule, and it is the one a caller of the library meets.
  const coverageOfProfile = catalog.profiles[profile]?.coverage;
  const requiresIssue = coverageOfProfile !== undefined && gateOf(coverageOfProfile).requiresIssue;

  // The snapshot of the configuration is resolved once, here, and it is what
  // the run uses: a definition that changes under the run does not change the
  // run. It is written to the directory of the run before the first request,
  // so that a run can be accounted for later — and a run whose snapshot could
  // not be written says so instead of claiming that it can be reproduced.
  const runDir = options.runDir ?? getReviewDir(runId);
  const snapshot = buildDefinitionSnapshot(catalog, profile);
  const definition = await persistDefinition(snapshot, runDir);
  // A directory that holds the snapshot of another run belongs to that run.
  // This run asks nothing and writes nothing into it: the record of the other
  // run is evidence too, and a record that overwrites it is not a record of
  // anybody.
  const foreign = definition.error === FOREIGN_DIRECTORY;

  // ── collect-context ───────────────────────────────────────────
  const collectStart = now();
  let context: ReviewContext | undefined;
  try {
    context = await collect(target);
    steps.push(
      step(
        now,
        'collect-context',
        // A cut diff is a partial change: the reviewers cannot approve what
        // they did not see, so the review is not complete.
        context.diffTruncated ? 'failed' : 'passed',
        context.diffTruncated
          ? `the diff was cut at ${MAX_DIFF_CHARS} characters — the review covers only the beginning of the change`
          : `${context.changedFiles.length} changed files` +
              (context.diff ? `, ${context.diff.length} characters of diff` : ''),
        collectStart,
      ),
    );
  } catch (error) {
    steps.push(
      step(
        now,
        'collect-context',
        'failed',
        error instanceof Error ? error.message : String(error),
        collectStart,
      ),
    );
  }

  // The context of a run that judges the change against its Issue must hold
  // that Issue: a caller that collects the context itself decides what it
  // holds, and a context without the requirements is refused here, before
  // the reviewers are asked. A run whose directory belongs to another run is
  // refused as well: it judged nothing, so it asks nothing.
  const refusal = foreign
    ? 'the directory of the run holds the snapshot of another run — this run wrote nothing into it'
    : requiresIssue && !context?.requirements
      ? `the ${profile} profile judges the change against the Issue that governs it — this run has no Issue`
      : undefined;

  // ── build-bundle ──────────────────────────────────────────────
  // The brief carries the page of the change, not the change itself: a
  // reviewer that can open GitHub reads the whole change in its context, and a
  // pasted diff only burns the window of the model.
  let brief = '';
  const bundleSkippedAt = now();
  if (context) {
    const bundleStart = now();
    brief = contextBlock(context);
    steps.push(
      step(
        now,
        'build-bundle',
        'passed',
        context.repositoryUrl && !context.local
          ? 'the brief carries the GitHub coordinates of the change — no file is bundled'
          : 'the brief carries the diff — the change has no page on GitHub',
        bundleStart,
      ),
    );
  } else {
    steps.push(step(now, 'build-bundle', 'skipped', 'no context to bundle', bundleSkippedAt));
  }

  // A review with a governing Issue gets one stable, deterministic ChatGPT
  // session per Issue. All independent roles/stages for the same Issue reuse
  // that session. Different Issues get different sessions; a new review run
  // gets a new session by default because the run ID changes.
  // A run without a governing Issue gets a session of its own, named after
  // the run: two independent reviews must not share the tabs of the shared
  // session of the CLI.
  // An explicit user-supplied override wins and is not confused with review
  // profiles. This is context isolation, not a concurrency pool.
  // The value is used as it was given: a session is an identifier, and a
  // trimmed copy is a different session. Only a value that carries nothing
  // but blanks is no value at all.
  const explicitChatgptSession = options.chatgptSession;
  const assignedChatgptSession =
    explicitChatgptSession !== undefined && explicitChatgptSession.trim() !== ''
      ? explicitChatgptSession
      : context?.requirements
        ? reviewIssueSessionId(runId, context.requirements.repository, context.requirements.number)
        : target.issue !== undefined
          ? sessionForIssue(runId, target.issue)
          : sessionForRun(runId);
  // The generated session is a session like any other: a backend that cannot
  // honour it cannot run a review whose stages must not share a history.
  requireSession(assignedChatgptSession);
  // Every stage of the run asks in the session of the run — the reviewers,
  // the verification and the assessment alike.
  if (assignedChatgptSession) effectiveOptions.chatgptSession = assignedChatgptSession;

  // ── the stages of the run ──────────────────────────────────────
  // The plan is executed, not interpreted: every stage of it is run by the
  // handler the application registered for its kind, and the stages a profile
  // omits keep their id in the record.
  const state: StageRun = {
    options: effectiveOptions,
    runId,
    now,
    steps,
    ...(context ? { context } : {}),
    brief,
    candidates: [],
    findings: [],
    decisions: [],
    ...(assignedChatgptSession ? { chatgptSession: assignedChatgptSession } : {}),
  };
  await executeStages(plan, state, refusal);

  // The independence of the roles is checked, not promised: two stages that
  // answered in one conversation share its history, and their agreement is no
  // longer independent evidence. A check that could not be carried out is not
  // a check that passed: the step says so (`unverified`) and the report shows
  // it, but the run itself is not broken by it.
  const isolationStart = now();
  if (refusal !== undefined) {
    steps.push(
      step(now, CHECK_ISOLATION_STEP, 'skipped', 'the run asked the model nothing', isolationStart),
    );
  } else {
    const isolation = isolationOf(steps, state.improvements);
    steps.push(
      step(
        now,
        CHECK_ISOLATION_STEP,
        isolation.status === 'failed' ? 'failed' : 'passed',
        isolation.detail,
        isolationStart,
        isolation.status === 'unavailable' ? { unverified: true } : undefined,
      ),
    );
  }

  const findings = state.findings;
  const decisions = state.decisions;
  const improvements = state.improvements;

  // ── the requirements of the change ─────────────────────────────
  // The Issue is read again after the reviewers ran: a requirement that
  // changed in the meantime is a requirement the review did not judge, and
  // the baseline of the Issue moves only when the whole review finished.
  // The move itself waits for the record of the run: a baseline that says
  // "reviewed" without a review on the disk is a lie.
  let pendingAdvance: { requirements: IssueRequirements; startedAt: number } | undefined;
  if (context?.requirements) {
    const checkStart = now();
    const fresh = await checkFreshness(context.requirements, context.repoRoot);
    steps.push(
      step(
        now,
        CHECK_REQUIREMENTS_STEP,
        fresh.fresh ? 'passed' : 'failed',
        fresh.detail,
        checkStart,
      ),
    );

    const updateStart = now();
    // Every step the profile runs must have passed: an incomplete run has not
    // judged the requirements, and it must not advance their baseline. A
    // stage the profile omits is its coverage, not unfinished work.
    const complete = unfinishedSteps(steps).length === 0;
    if (!complete) {
      steps.push(
        step(
          now,
          UPDATE_REQUIREMENTS_STEP,
          'skipped',
          'the review is incomplete — the baseline of the issue was not advanced',
          updateStart,
        ),
      );
    } else {
      pendingAdvance = { requirements: context.requirements, startedAt: updateStart };
    }
  }

  // ── render-report ─────────────────────────────────────────────
  const renderStart = now();
  const run: ReviewRun = {
    id: runId,
    target,
    profile,
    definition,
    ...(context ? { context } : {}),
    steps,
    findings,
    improvements,
    decisions,
    verdict: 'APPROVE',
    verdictReason: '',
    report: '',
    backend: {
      name: backend.name,
      ...(options.provider ? { provider: options.provider } : {}),
      ...(options.model ? { model: options.model } : {}),
    },
    ...(assignedChatgptSession ? { chatgptSession: assignedChatgptSession } : {}),
    startedAt,
    finishedAt: new Date(now()).toISOString(),
  };
  // The verdict is data of the run, not only a line of the report: the caller
  // reads it to decide what to do with the review.
  const verdict = verdictOf(run);
  run.verdict = verdict.verdict;
  run.verdictReason = verdict.reason;
  run.report = renderReviewReport(run, {
    backendLabel: options.backendLabel ?? backend.name,
  });
  steps.push(step(now, 'render-report', 'passed', 'the report of the run', renderStart));

  // The run is written before the baseline of the Issue moves: a review that
  // could not be written did not happen, and its Issue was not reviewed.
  // The directory of another run is not written into: the record of that run
  // is evidence, and this run refused the directory.
  if (!foreign) {
    await persistRun(run, runDir);
  }

  if (pendingAdvance) {
    try {
      const advanced = await advanceBaseline(pendingAdvance.requirements);
      // A newer snapshot of a concurrent run was kept: the baseline is up
      // to date, and this run is not made older by it.
      steps.push(
        step(now, UPDATE_REQUIREMENTS_STEP, 'passed', advanced.detail, pendingAdvance.startedAt),
      );
    } catch (error) {
      steps.push(
        step(
          now,
          UPDATE_REQUIREMENTS_STEP,
          'failed',
          error instanceof Error ? error.message : String(error),
          pendingAdvance.startedAt,
        ),
      );
    }
    // The record of the run must say what happened to the baseline of the
    // Issue: the run on the disk is the one of the finished review. The
    // advisory assessment is unchanged — it does not affect the verdict.
    const after = verdictOf(run);
    run.verdict = after.verdict;
    run.verdictReason = after.reason;
    run.report = renderReviewReport(run, {
      backendLabel: options.backendLabel ?? backend.name,
    });
    run.finishedAt = new Date(now()).toISOString();
    await persistRun(run, runDir);
  }
  return run;
}

/** The verified findings, as the advisory assessment sees them. */
function findingsForAssessment(findings: Finding[]): string {
  if (findings.length === 0) return 'No finding survived the verification.';
  return findings
    .map(
      (finding) =>
        `- ${finding.id} [${finding.severity}, ${finding.verification}] ${finding.title}` +
        (finding.file ? ` (${finding.file}${finding.line ? `:${finding.line}` : ''})` : '') +
        `: ${finding.problem}` +
        (finding.fix ? ` Fix: ${finding.fix}` : ''),
    )
    .join('\n');
}

/**
 * The advisory post-review assessment.
 *
 * It runs after the findings are verified and normalized, and it never
 * changes the verdict, the required steps or the baseline of the Issue.
 */
async function assessImprovements(options: {
  backend: AiBackend;
  runId: string;
  context?: ReviewContext;
  brief: string;
  findings: Finding[];
  /** The configured instructions of the assessment stage. */
  instructions: string;
  model?: string;
  timeoutMs?: number;
  chatgptProject?: string;
  /** The session of the run — the assessment happens in the session of the Issue. */
  chatgptSession?: string;
  /** The directory the assessment runs in — the project context of the run. */
  cwd?: string;
  signal?: AbortSignal;
  /** The clock of the run — the duration of the assessment. */
  now: Clock;
}): Promise<ReviewImprovements> {
  if (!options.context || !options.brief) {
    return {
      status: 'unavailable',
      recommendations: [],
      detail: 'no review context was collected',
    };
  }

  // The final, normalized findings are the input of the assessment: the
  // assessment does not change them and does not repeat them.
  const prompt = composeStagePrompt('assessment', {
    instructions: options.instructions,
    context: [options.brief, '# Verified findings', findingsForAssessment(options.findings)],
  });

  // The assessment is not a step and never gates the verdict, but it is a
  // request to the backend: without its duration the time of the run would
  // not be accounted for, and a slow assessment would look like a slow review.
  const startedAt = options.now();
  /** The id of the request of the assessment — it names the request that ran. */
  const assessmentRequestId = `${options.runId}-improvements`;
  /** The assessment with its timing — every way it can end. */
  const timed = (value: ReviewImprovements): ReviewImprovements => {
    const durationMs = options.now() - startedAt;
    return {
      ...value,
      durationMs,
      ...(queueWaitMs !== undefined ? { queueWaitMs } : {}),
      ...(activeSlots !== undefined ? { activeSlots } : {}),
      ...(answered !== undefined ? { answered } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(failureKind ? { failureKind } : {}),
      ...(submission ? { submission } : {}),
      ...(requestId ? { requestId } : {}),
    };
  };
  let queueWaitMs: number | undefined;
  let activeSlots: number | undefined;
  let answered: boolean | undefined;
  let conversationId: string | undefined;
  let failureKind: BackendFailureKind | undefined;
  let submission: BackendSubmission | undefined;
  let requestId: string | undefined;
  let outputSchemaPath: string | undefined;
  try {
    outputSchemaPath = await schemaPathFor('assessment');
  } catch (error) {
    return timed({
      status: 'failed',
      recommendations: [],
      detail: `assessment schema unavailable: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  let outcome: Awaited<ReturnType<AiBackend['ask']>>;
  if (options.signal?.aborted) {
    outcome = cancelledOutcome(`${options.runId}-improvements`);
  } else {
    try {
      outcome = await options.backend.ask({
        requestId: assessmentRequestId,
        prompt,
        ...(options.model ? { model: options.model } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.chatgptProject ? { chatgptProject: options.chatgptProject } : {}),
        ...(options.chatgptSession ? { chatgptSession: options.chatgptSession } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        outputSchemaPath,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      // A throw is not a typed outcome: the backend cannot say whether the
      // request ran. The record says so — the state is unknown, and the
      // request is named. The request may have reached the model, and a
      // prompt that reached the model is a part of the history of the
      // conversation, whether it answered or not.
      answered = true;
      failureKind = 'unknown_submission';
      submission = 'unknown';
      requestId = assessmentRequestId;
      return timed({
        status: 'failed',
        recommendations: [],
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  queueWaitMs = outcome.ok ? outcome.value.queueWaitMs : outcome.failure.queueWaitMs;
  activeSlots = outcome.ok ? outcome.value.activeSlots : outcome.failure.activeSlots;
  // The assessment answered in a conversation like every other request of the
  // run: it is named in the record, and the audit of the isolation sees it.
  // A failure is not an empty answer either — an assessment that reached the
  // model and came back with an answer the backend could not use still
  // answered in a conversation, and that conversation belongs to the audit.
  const answer = answerState(outcome);
  answered = answer.answered;
  conversationId = answer.conversationId;
  if (!outcome.ok) {
    // The failure of the assessment is a typed outcome: the record names its
    // kind and the state of the request, like the record of a step does.
    failureKind = outcome.failure.kind;
    submission = outcome.failure.submission;
    // The id of the request is recorded only when the request reached the
    // backend — the same rule every step follows: a request that was never
    // submitted has no answer and no request to look up.
    if (answered) requestId = assessmentRequestId;
    return timed({
      status:
        outcome.failure.kind === 'timeout' || outcome.failure.kind === 'unavailable'
          ? 'unavailable'
          : 'failed',
      recommendations: [],
      detail: `${outcome.failure.kind}: ${outcome.failure.message}`,
    });
  }
  // The assessment answered: the request that ran is named, so the record of
  // the assessment can be correlated with the request of the backend.
  requestId = assessmentRequestId;
  if (outcome.value.truncated) {
    return timed({
      status: 'failed',
      recommendations: [],
      detail: 'the answer of the assessment was cut off',
    });
  }

  const structured = structuredResult(outcome);
  if (structured === undefined) {
    return timed({
      status: 'failed',
      recommendations: [],
      detail: 'the assessment answered without the validated structured result',
    });
  }
  const parsed = parseStructuredAssessment(structured);
  if (parsed.missing) {
    return timed({
      status: 'failed',
      recommendations: [],
      detail: parsed.invalid.join('; ') || 'the answer could not be read',
    });
  }
  // A malformed entry is not a recommendation: the answer is read, and the
  // invalid parts are named instead of being turned into advice. The status
  // says that the answer was only partly read — a "completed" assessment that
  // silently dropped the items it could not read is a lie about the plan.
  const notes: string[] = [];
  if (parsed.invalid.length > 0) {
    notes.push(
      `${parsed.invalid.length} item(s) could not be read and are not in the plan: ${parsed.invalid.join('; ')}`,
    );
  }
  // The required work of the plan is the fix of a confirmed finding: an item
  // that claims it and names none is demoted, and the demotion is named. An
  // item that names a finding the review does not have is refused.
  const grounded = groundRequirements(parsed.recommendations, {
    known: options.findings.map((finding) => finding.id),
    confirmed: options.findings
      .filter((finding) => finding.verification === 'confirmed')
      .map((finding) => finding.id),
  });
  if (grounded.demoted.length > 0) {
    notes.push(
      `${grounded.demoted.length} item(s) demoted to RECOMMENDED — they name no confirmed finding: ${grounded.demoted.join(', ')}`,
    );
  }
  if (grounded.unknown.length > 0) {
    notes.push(
      `${grounded.unknown.length} item(s) refused — they name a finding the review does not have: ${grounded.unknown.join(', ')}`,
    );
  }
  // The grounding removed items, and the items that waited for them are left
  // with a dependency on nothing: the graph is checked again, and the items
  // that do not hold are dropped and named.
  const reconciled = reconcilePlan(grounded.items);
  if (reconciled.invalid.length > 0) {
    notes.push(
      `${reconciled.invalid.length} item(s) dropped — the dependencies of the plan do not hold: ${reconciled.invalid.join('; ')}`,
    );
  }
  const detail = notes.length > 0 ? notes.join('; ') : undefined;
  return timed({
    // An answer that lost items — to its own syntax, to the graph of its
    // dependencies or to the grounding — is not a clean answer: the plan is
    // still the advice that was read, and the status says that it is
    // incomplete. Every loss is named in `detail`.
    status: notes.length > 0 ? 'incomplete' : 'completed',
    recommendations: reconciled.items,
    ...(parsed.rejected && parsed.rejected.length > 0 ? { rejected: parsed.rejected } : {}),
    ...(detail ? { detail } : {}),
  });
}

/**
 * Write the run to its directory: the steps and the findings as JSON, the
 * report as markdown.
 *
 * A run holds excerpts of the code of the repository and the findings of the
 * reviewers: the directory and the files belong to the owner alone, the way
 * the store of the secrets does (see `src/secrets.ts`). The POSIX modes are
 * ignored by the file system of Windows.
 */
export async function persistRun(run: ReviewRun, dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700);
  await writePrivate(
    path.join(dir, 'review.json'),
    JSON.stringify({ ...run, report: undefined }, null, 2),
  );
  await writePrivate(path.join(dir, 'report.md'), run.report);
}

/**
 * The name of the file of the snapshot of a run.
 *
 * It lives beside the record of the run and not in the store of the
 * requirements: a snapshot of the configuration of a run belongs to that run.
 */
export const DEFINITION_SNAPSHOT_FILE = 'definition.json';

/**
 * Write the snapshot of the configuration of a run and describe it.
 *
 * The write is atomic: the file is written beside its final name and moved
 * onto it, so a reader never sees a half-written snapshot. The name of the
 * temporary file is unique — two writers of the same run directory never share
 * one — and it is removed when the write fails, so a snapshot that could not
 * be written leaves nothing behind. The provenance the run carries says
 * whether the snapshot is on the disk — a run whose snapshot could not be
 * written does not claim that it can be reproduced.
 */
async function persistDefinition(
  snapshot: ReviewDefinitionSnapshot,
  dir: string,
): Promise<ReviewDefinitionProvenance> {
  const provenance: ReviewDefinitionProvenance = {
    version: snapshot.version,
    profileId: snapshot.profileId,
    summary: snapshot.summary,
    builtin: snapshot.builtin,
    layer: snapshot.layer,
    source: snapshot.source,
    profileHash: snapshot.profileHash,
    hash: snapshot.hash,
    coverage: snapshot.coverage,
    persisted: true,
    prompts: snapshot.prompts.map((prompt) => ({
      id: prompt.id,
      stage: prompt.stage,
      hash: prompt.hash,
      builtin: prompt.builtin,
      layer: prompt.layer,
    })),
    ...(snapshot.project
      ? {
          project: {
            root: snapshot.project.root,
            added: [...snapshot.project.added],
            refused: snapshot.project.refused.map((refusal) => ({ ...refusal })),
          },
        }
      : {}),
  };
  const file = path.join(dir, DEFINITION_SNAPSHOT_FILE);
  // The name of the temporary file is unique: two writers of the same run
  // directory never write the same file, and neither of them can move the
  // half-written file of the other onto the snapshot.
  const temporary = `${file}.${randomUUID()}.tmp`;
  const content = `${JSON.stringify(snapshot, null, 2)}\n`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') await chmod(dir, 0o700);
    // The temporary file is private before it is published: the link shares
    // the file, so the mode of the snapshot on the disk is the mode of the
    // file that was written.
    await writePrivate(temporary, content);
    const outcome = await publishSnapshot(temporary, file, content);
    if (!outcome.ok) {
      return { ...provenance, persisted: false, error: outcome.error };
    }
  } catch (error) {
    return {
      ...provenance,
      persisted: false,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    // The temporary file is removed: a snapshot that could not be written must
    // not leave a half-written file behind.
    await rm(temporary, { force: true }).catch(() => undefined);
  }
  return provenance;
}

/**
 * The error of a run whose directory holds the snapshot of another run.
 *
 * The directory of a run belongs to the run that published its snapshot: a
 * second run with another configuration writes nothing into it — neither its
 * snapshot nor its record. The record of the other run is evidence too.
 */
const FOREIGN_DIRECTORY = 'another run already stored a snapshot in this directory';

/** The outcome of the publication of the snapshot of a run. */
type PublishOutcome = { ok: true } | { ok: false; error: string };

/**
 * Publish the snapshot of a run.
 *
 * The snapshot of a run directory belongs to that run: a second run with the
 * same directory must not replace it. The link is the check and the write in
 * one: it fails when the snapshot is already there, and the file that appears
 * is the whole one.
 *
 * The path is inspected before it is read, and never through a link: a file
 * outside the run directory is neither read nor touched.
 *
 * A broken snapshot is repaired: the file is taken out of the way — the
 * rename is atomic — and the file that was taken is judged again, because
 * another writer can publish a snapshot in between the reading and the
 * taking. A snapshot of another run that this run took away is put back, and
 * this run refuses to claim the directory.
 */
async function publishSnapshot(
  temporary: string,
  file: string,
  content: string,
): Promise<PublishOutcome> {
  try {
    await link(temporary, file);
    return { ok: true };
  } catch (error) {
    if (!isAlreadyThere(error)) throw error;
  }

  // The snapshot is already there. The run keeps it when it is the same
  // configuration, it repairs it when it is broken, and it refuses to claim
  // a snapshot of another run.
  const stat = await lstat(file).catch(() => undefined);
  if (stat !== undefined && !stat.isFile()) {
    // A directory, a link, a pipe: the path belongs to something else, and
    // this run does not touch it.
    return {
      ok: false,
      error: 'the snapshot of the run cannot be written — the path is not a file',
    };
  }
  const existing = await readRegularFile(file);
  if (existing.kind === 'not-a-file') {
    return {
      ok: false,
      error: 'the snapshot of the run cannot be written — the path is not a file',
    };
  }
  if (existing.kind === 'gone') {
    // The file is gone: another writer took it away. This run publishes its
    // own snapshot.
    return linkOwn(temporary, file, content);
  }
  if (existing.text === content) {
    // The same configuration: the snapshot of the other run is this one.
    return { ok: true };
  }
  if (isSnapshotOfARun(existing.text)) {
    // The snapshot of another run: this run does not claim it.
    return {
      ok: false,
      error: FOREIGN_DIRECTORY,
    };
  }

  // The path holds a broken snapshot, and this run repairs it. The broken
  // file is taken out of the way first — the rename is atomic — and the file
  // that was taken is judged again: another writer can publish a snapshot in
  // between the reading and the taking, and the file that this run takes
  // away must not be that one. The file is absent for the moment the repair
  // takes, and a reader of the snapshot of a run that is being repaired waits
  // for the next one.
  const broken = `${file}.${randomUUID()}.broken`;
  try {
    await rename(file, broken);
  } catch (renameError) {
    // Another writer took the broken file away: it repairs it.
    if (!isMissing(renameError)) throw renameError;
    return linkOwn(temporary, file, content);
  }
  const taken = await readRegularFile(broken, 0o600);
  if (taken.kind !== 'read') {
    // The file that was taken is not a regular file: a link took its place in
    // the moment of the rename. It is put back, and this run refuses.
    await link(broken, file).catch(() => undefined);
    return {
      ok: false,
      error: 'the snapshot of the run cannot be written — the path is not a file',
    };
  }
  if (taken.text === content) {
    // The file that was taken holds the snapshot of this run: it is published
    // again, and this run keeps it.
    return publishTaken(broken, file, content, true);
  }
  if (isSnapshotOfARun(taken.text)) {
    // Another writer published its snapshot in between the reading and the
    // taking: the file that was taken belongs to it, and it is put back.
    return publishTaken(broken, file, content, false);
  }
  // The file that was taken is broken as well: this run publishes its own
  // snapshot, and the broken file is removed.
  const outcome = await linkOwn(temporary, file, content);
  await rm(broken, { force: true }).catch(() => undefined);
  return outcome;
}

/**
 * Publish the snapshot of a run when the path holds another one.
 *
 * The link is exclusive: two runs that write the same directory do not write
 * over each other, the first one wins and the other one says that its
 * snapshot is not stored.
 */
async function linkOwn(temporary: string, file: string, content: string): Promise<PublishOutcome> {
  try {
    await link(temporary, file);
    return { ok: true };
  } catch (linkError) {
    if (!isAlreadyThere(linkError)) throw linkError;
    // Another writer published its snapshot first: the file belongs to it,
    // and this run does not claim it.
    const published = await readRegularFile(file);
    if (published.kind === 'read' && published.text === content) {
      // The same configuration: the snapshot of the other run is this one.
      return { ok: true };
    }
    return {
      ok: false,
      error: FOREIGN_DIRECTORY,
    };
  }
}

/**
 * Put a snapshot that was taken out of the way back, or publish it.
 *
 * The file is put back with an exclusive link: the path is free — this run
 * took the file away and nobody else took it — and the snapshot that the
 * other run published is there again. When the path is not free, the file
 * that was taken stays where it is: it is the evidence of a snapshot that
 * another run published, and a snapshot is never thrown away.
 */
async function publishTaken(
  broken: string,
  file: string,
  content: string,
  ours: boolean,
): Promise<PublishOutcome> {
  try {
    await link(broken, file);
    await rm(broken, { force: true }).catch(() => undefined);
    return ours ? { ok: true } : { ok: false, error: FOREIGN_DIRECTORY };
  } catch (linkError) {
    if (!isAlreadyThere(linkError)) throw linkError;
    const published = await readRegularFile(file);
    if (published.kind === 'read' && published.text === content) {
      await rm(broken, { force: true }).catch(() => undefined);
      return { ok: true };
    }
    // The path holds another snapshot and the file that was taken cannot be
    // put back: it stays beside it, and this run does not claim the
    // directory.
    return {
      ok: false,
      error: FOREIGN_DIRECTORY,
    };
  }
}

/** The content of a file of the run, read without following a link. */
type FileRead = { kind: 'read'; text: string } | { kind: 'gone' } | { kind: 'not-a-file' };

/**
 * Read a file of the run without following a link.
 *
 * The file is opened with `O_NOFOLLOW`: a link that took the place of the
 * file is not read, and the file outside the run directory that it names is
 * never opened. The mode is set on the file that was opened — never on its
 * name — so the permissions of a file outside the run directory are never
 * changed.
 */
async function readRegularFile(file: string, mode?: number): Promise<FileRead> {
  let handle: FileHandle;
  try {
    handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
  } catch (error) {
    if (isMissing(error)) return { kind: 'gone' };
    // A link (the kernel refuses to open it) and every other refusal: the
    // path is not the file of a run.
    return { kind: 'not-a-file' };
  }
  try {
    if (mode !== undefined && process.platform !== 'win32') await handle.chmod(mode);
    return { kind: 'read', text: await handle.readFile('utf-8') };
  } catch {
    // A directory, a device: not the file of a run.
    return { kind: 'not-a-file' };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Whether an error says that the file is already there. */
function isAlreadyThere(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'EEXIST'
  );
}

/** Whether an error says that the file is not there. */
function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

/**
 * Whether a text is the snapshot of a run.
 *
 * The whole shape of the snapshot is checked, not two of its fields: a file
 * that parses and that carries a profile and a hash is not a snapshot when
 * the stages or the prompts of the run are missing from it — such a file
 * cannot reproduce the configuration it claims, so a run repairs it instead
 * of taking it for the snapshot of another run.
 */
function isSnapshotOfARun(text: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isRecord(value)) return false;
  return (
    typeof value.version === 'number' &&
    typeof value.profileId === 'string' &&
    typeof value.summary === 'string' &&
    typeof value.builtin === 'boolean' &&
    typeof value.source === 'string' &&
    typeof value.profileHash === 'string' &&
    typeof value.hash === 'string' &&
    isCoverage(value.coverage) &&
    Array.isArray(value.stages) &&
    value.stages.every(isSnapshotStage) &&
    Array.isArray(value.prompts) &&
    value.prompts.every(isSnapshotPrompt)
  );
}

/** Whether a value is an object of its own. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a value is the coverage of a profile. */
function isCoverage(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    Array.isArray(value.roles) &&
    value.roles.every((role) => typeof role === 'string') &&
    typeof value.verification === 'boolean' &&
    typeof value.assessment === 'boolean' &&
    typeof value.settleEveryFinding === 'boolean' &&
    typeof value.requiresIssue === 'boolean'
  );
}

/** Whether a value is a stage of the snapshot. */
function isSnapshotStage(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.kind === 'string' &&
    (value.role === undefined || typeof value.role === 'string') &&
    (value.promptId === undefined || typeof value.promptId === 'string')
  );
}

/** Whether a value is a prompt of the snapshot. */
function isSnapshotPrompt(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.stage === 'string' &&
    typeof value.instructions === 'string' &&
    typeof value.hash === 'string' &&
    typeof value.builtin === 'boolean' &&
    typeof value.source === 'string'
  );
}

/** Write a file of the run, readable by its owner only. */
async function writePrivate(file: string, content: string): Promise<void> {
  await writeFile(file, content, { encoding: 'utf-8', mode: 0o600 });
  // The mode of the file can be narrowed by the umask of the shell.
  if (process.platform !== 'win32') await chmod(file, 0o600);
}
