/**
 * The model of a review run.
 *
 * The types live here and not in the modules of the browser: the pipeline
 * knows a target, a backend and a set of findings — nothing else.
 */

import type { BackendFailureKind, BackendSubmission } from '../backend/contract.js';
import type {
  DecisionKind,
  FindingCategory,
  FindingSeverity,
  FindingVerification,
  ImprovementKind,
  ImprovementPriority,
} from './contracts/index.js';
import type { StructuredStage } from './schemas.js';

/**
 * The words of the contract — the kinds the pipeline and the schemas share.
 *
 * They are declared once, beside the Zod schema that emits the JSON Schema of
 * the answer and validates it. A severity, a category, a verification, a kind
 * of decision and a kind of work that a type of this model names are the words
 * of the contract, so a type cannot promise a value the schema refuses.
 */
export type {
  DecisionKind,
  FindingCategory,
  FindingSeverity,
  FindingVerification,
  ImprovementKind,
  ImprovementPriority,
} from './contracts/index.js';

/**
 * The reviewer roles of the pipeline — the perspectives of the review.
 *
 * The list is the canonical order of the record: a role the profile of a run
 * omits keeps its place in the table of the report.
 */
export const REVIEW_ROLES = Object.freeze(['correctness', 'architecture', 'tests'] as const);

/** The reviewer roles of the pipeline. */
export type ReviewRole = (typeof REVIEW_ROLES)[number];

/**
 * An implicit decision of a change — what the implementation chose on its own.
 *
 * It is the reading of the reviewers, not a verified fact: a decision that is
 * also a defect is a finding, and a decision that names a risk is not one.
 */
export interface Decision {
  /** A stable id: the same decision keeps it across the roles. */
  id: string;
  /** The kind of the decision — what kind of attention it needs. */
  kind: DecisionKind;
  /** What was decided. */
  decision: string;
  /** The previous behavior or the alternative that was available. */
  previous: string;
  /** The evidence and the rationale of the decision. */
  rationale: string;
  /** What changes because of the decision. */
  consequence: string;
  /** The failure scenario or the unresolved risk. */
  risk: string;
  /** Whether a human has to confirm the decision. */
  needsHuman: boolean;
  /** The roles that reported the decision — more than one after a merge. */
  reportedBy: ReviewRole[];
}

/** A finding of a review. */
export interface Finding {
  /** A stable id: the same finding keeps it across runs and reviewers. */
  id: string;
  /** A short title — the one line of the finding. */
  title: string;
  severity: FindingSeverity;
  category: FindingCategory;
  /** The file of the finding, relative to the root of the repository. */
  file?: string;
  /** The first line of the finding, when it is anchored. */
  line?: number;
  /** The last line of the finding, when it spans more than one. */
  endLine?: number;
  /** What is wrong, in one or two sentences. */
  problem: string;
  /** The concrete failure scenario: which input or state produces what. */
  impact: string;
  /** The proof: the code, the trace, the reproduction. */
  evidence: string[];
  /** The minimal correction, when the reviewer names one. */
  fix?: string;
  /** Whether an independent pass confirmed, rejected or left the finding. */
  verification: FindingVerification;
  /** Why the finding was confirmed or rejected. */
  verificationNote?: string;
  /** The roles that reported the finding — more than one after a merge. */
  reportedBy: ReviewRole[];
}

/** The outcome of a step of the pipeline. */
export type StepStatus = 'passed' | 'failed' | 'skipped' | 'unavailable';

/** A step of the pipeline — the id is stable, the outcome is reported. */
export interface StepOutcome {
  id: string;
  status: StepStatus;
  /** What the step did, or why it failed. */
  detail?: string;
  /** The wall-clock duration of the step, in milliseconds. */
  durationMs?: number;
  /**
   * When the step started and when it ended, as ISO timestamps.
   *
   * The duration says how long, the bounds say when: a stage that waited for
   * the other stages is only visible with both.
   */
  startedAt?: string;
  finishedAt?: string;
  /**
   * The part of `durationMs` the step spent waiting for the backend to be
   * free, in milliseconds.
   *
   * Absent when the backend does not queue its requests, or when the stage
   * never reached the backend. `durationMs - queueWaitMs` is the time the
   * provider really worked on the request.
   */
  queueWaitMs?: number;
  /**
   * How many backend slots were active when the stage outcome was reported.
   *
   * Completion-time snapshot, not peak concurrency. Absent when the backend
   * does not report slot diagnostics.
   */
  activeSlots?: number;
  /**
   * Whether the failed request reached the model.
   *
   * It is what makes a failure actionable: `not_submitted` can be sent again,
   * `submitted` can only be resumed — sending it again would run it twice.
   */
  submission?: BackendSubmission;
  /** Why a failed stage failed — the kind of the backend failure. */
  failureKind?: BackendFailureKind;
  /**
   * The stage was omitted on purpose by the profile of the run.
   *
   * A `skipped` step is normally a step that could not run, and a run with one
   * is incomplete. The profile of a run may omit a stage by design — `quick`
   * runs one reviewer and no verification — and that is not a failure of the
   * run: it is the coverage its caller asked for. The flag keeps the two
   * apart, so a cheaper profile can be measured without being read as a broken
   * run. It never relaxes the gate: `quick` still cannot approve, because its
   * own coverage has no verification.
   */
  omittedByProfile?: boolean;
  /**
   * The id of the backend request of the step.
   *
   * It is the id a `status`, a `resume` or a `cancel` of the step targets: the
   * request of the stage, not of the run. It is recorded only for a step that
   * reached the backend — a stage that never asked has no request to name.
   */
  requestId?: string;
  /**
   * The kind of the stage — the schema its request asked for.
   *
   * A recovery rebuilds the request of the step from the record of the run:
   * the stage says which schema the request carried, and the path of the
   * schema is derived from the stage, so the record stays true when the app
   * dir of the machine moves.
   */
  stage?: StructuredStage;
  /**
   * The identity of the schema of the request — the hash of its content.
   *
   * A recovery after an upgrade of the application must not continue a request
   * with a schema that is not the one the request was made with: the hash
   * tells the two apart.
   */
  schemaHash?: string;
  /**
   * The conversation the answer of the step came from.
   *
   * A conversation is the unit of the history of the model: two stages that
   * answer in one conversation see each other's prompts and answers, and their
   * agreement is no longer independent evidence. The record names the
   * conversation of every step that reached a backend that reports one, so the
   * isolation of the roles is a fact of the record and not a promise of the
   * documentation.
   */
  conversationId?: string;
  /**
   * The request of this step was sent to the backend — and it may have
   * reached the model.
   *
   * It does not say that an answer came back: the failure kind of the step
   * says that — `invalid_output` is a model that answered and a contract that
   * refused the answer, `timeout` is an answer that never came back,
   * `not_submitted` is a request that was never sent. A backend that throws
   * instead of answering does not say either, and the record names the state of
   * the request as `unknown` — the flag is then the conservative truth, and a
   * prompt that reached the model is a part of the history of the conversation
   * whether it answered or not.
   *
   * A step that never reached the model has no conversation and cannot share
   * one: it is not a part of the isolation of the run. A step that reached the
   * model without a conversation to name is the other case — its history is
   * unknown, and the check of the isolation says so instead of passing over
   * it.
   */
  answered?: boolean;
  /**
   * The step ran, but what it checks could not be verified.
   *
   * A check that could not be carried out is not a passed check — but it is
   * not a broken one either: the run stays complete, and the report says
   * `UNAVAILABLE` instead of `PASSED`, so a reader sees that the property
   * was not observed. The verdict is the verdict of the run, and the note
   * travels with it.
   */
  unverified?: boolean;
}

/** What answered a review run — the backend and the model of it. */
export interface ReviewBackend {
  /** The name of the backend — the key of the registry. */
  name: string;
  /** The provider underneath it, when the backend drives one. */
  provider?: string;
  /** The model the reviewers asked for, when one was named. */
  model?: string;
}

/**
 * The requirements of a review — the governing GitHub Issue.
 *
 * The snapshot is a version: the hash is the content of the Issue, and the
 * status says whether that content is the one of the last completed review.
 */
export interface IssueRequirements {
  /** The repository of the Issue — `owner/name`. */
  repository: string;
  /** The number of the Issue. */
  number: number;
  /** The URL of the Issue. */
  url: string;
  /** The title of the Issue. */
  title: string;
  /** The complete body of the Issue. */
  body: string;
  /** The SHA-256 of the title and the body — the version of the requirements. */
  hash: string;
  /**
   * How the version relates to the last completed review of the Issue:
   * `initial` — the Issue is seen for the first time, `unchanged` — the
   * requirements did not drift, `changed` — they did.
   */
  status: 'initial' | 'unchanged' | 'changed';
  /** When this version was observed — the order of two runs. */
  observedAt: string;
  /** The hash of the last completed review — absent when the Issue is new. */
  previousHash?: string;
  /** The title of the last completed review — absent when the Issue is new. */
  previousTitle?: string;
}

/** What is reviewed. */
export interface ReviewTarget {
  /** The directory of the repository. */
  cwd: string;
  /** The pull request to review — its metadata comes from `gh`. */
  pr?: number;
  /** The Issue that governs the change — its requirements come from `gh`. */
  issue?: number;
  /** The base of the comparison — the default branch of `origin` when absent. */
  base?: string;
  /** The head of the comparison — `HEAD` when absent. */
  head?: string;
  /**
   * The change is local: its head commit is not on `origin`.
   *
   * A change that was never pushed has no page on GitHub, so the reviewers
   * read its diff instead of a comparison that would show nothing. It is the
   * way a worktree of a workflow is reviewed before it is pushed.
   */
  local?: boolean;
}

/** The context of a review: the coordinates and the change itself. */
export interface ReviewContext {
  /** The root of the repository. */
  repoRoot: string;
  /** The repository — `owner/name` when it has a remote. */
  repository: string;
  /**
   * The web page of the repository — the reviewers read the change there.
   *
   * It is absent when the remote is not a URL (a local path): such a change
   * has no page, and the reviewers get its diff instead.
   */
  repositoryUrl?: string;
  /** The pull request under review, when the target is one. */
  pr?: number;
  /** The URL of the pull request. */
  prUrl?: string;
  /** The requirements of the change — the governing Issue, when there is one. */
  requirements?: IssueRequirements;
  /** The subject of the change. */
  title?: string;
  /** The base ref and its commit. */
  baseRef: string;
  baseSha: string;
  /** The head ref and its commit. */
  headRef: string;
  headSha: string;
  /** The files the change touches. */
  changedFiles: string[];
  /**
   * The files of the revision under review — the paths, relative to the root.
   *
   * A file that is not in this list is not a file of the change: the
   * verification must not read it, so that a local file that is not committed
   * (a secret, a key) never leaves the machine.
   */
  trackedFiles: string[];
  /**
   * The files the change removes — the paths, relative to the root.
   *
   * A file of this list is not in the head any more, but it is a file of the
   * change: a finding against it is verified against its content in the base
   * revision, not rejected because the file is gone.
   */
  deletedFiles: string[];
  /**
   * The files of the revision whose content is never read.
   *
   * A file of this list may hold a secret: its content reaches neither the
   * diff of the fallback nor the evidence of a finding.
   */
  secretFiles: string[];
  /**
   * The diff of the change, bounded.
   *
   * It is empty for a change that has a page on GitHub: the reviewers read it
   * there.
   */
  diff: string;
  /** Whether the diff was cut — the bound of the fallback. */
  diffTruncated: boolean;
  /**
   * The change is local — its head commit is not on `origin`.
   *
   * Such a change has no page on GitHub: the reviewers read the diff.
   */
  local?: boolean;
}

/** The verdict of a review — the two the report format knows. */
export type ReviewVerdict = 'APPROVE' | 'REQUEST CHANGES';

/**
 * The ids of the built-in profiles — the ones the application owns.
 *
 * The union of `ReviewProfile` is closed on them: the name of a profile of the
 * user is its own, and the built-in names are reserved — a definition of the
 * user cannot shadow one of them.
 */
export const BUILTIN_REVIEW_PROFILE_IDS = ['quick', 'standard', 'deep', 'critical'] as const;

/**
 * The cost/coverage profile of a review.
 *
 * It selects which stages run and how strict the gate of the verdict is — it
 * never changes a stage. A run of an older version has none, and it is read as
 * `standard`: the full review it was.
 */
export type ReviewProfile = (typeof BUILTIN_REVIEW_PROFILE_IDS)[number];

/** What a profile runs, and what its verdict gate asks. */
export interface ReviewProfileCoverage {
  /** The reviewer passes of the profile — the frozen array of the map. */
  roles: readonly ReviewRole[];
  /** Whether the candidate findings are verified against the source. */
  verification: boolean;
  /** Whether the advisory post-review assessment runs. */
  assessment: boolean;
  /** Whether a finding the verification left unverified asks for changes. */
  settleEveryFinding: boolean;
  /** Whether the change must have the Issue that governs it. */
  requiresIssue: boolean;
}

/**
 * A plan item of the remediation plan — a fix or an improvement.
 *
 * The item is the answer of the assessment stage, and its fields are the ones
 * the contract of that answer requires: an item without a kind, without the
 * findings it fixes, without its acceptance criteria or without its non-goals
 * is an answer the contract refuses, so the model of the pipeline cannot say
 * that such an item may exist.
 *
 * The kind of the work is not the priority of it. `REQUIRED` is the fix of a
 * confirmed finding; `RECOMMENDED` and `OPTIONAL` are improvements nobody is
 * blocked by, and an optional improvement never becomes required work.
 *
 * **Breaking, for a consumer of the package.** `kind`, `findingIds`,
 * `acceptanceCriteria` and `nonGoals` were optional and are required, and
 * `order` was removed — the position of an item is the order of the plan, not
 * a field of the item. A `ReviewRun` built by a consumer with the previous
 * shape does not compile until those fields are supplied. The change is the
 * contract the assessment of the model is held to, so the type says what that
 * contract says; a consumer that only reads a run it did not build is not
 * affected.
 *
 * **This is the model of the application, not the answer of the model.** The
 * answer is `PlanItemSchema` in `contracts/assessment.ts`, and the two are not
 * the same document: the schema is what a request asks for and what its parser
 * validates, and this interface is what the rest of the pipeline reads. They
 * agree today, and that is why they are not merged — the transport contract
 * may tighten (a new field of the request, a stricter rule) without a
 * consumer of a run seeing it, and this model may carry what the answer never
 * does (the identifiers `findingId` and `decisionId` derive, `reportedBy`, the
 * verification state). The seam between them is `toPlanItem()` in
 * `findings.ts`: a field this model carries and the schema does not is added
 * there, and a field the schema carries and this model does not is dropped
 * there, in one place that a reader can find.
 */
export interface ReviewImprovement {
  /**
   * The stable machine id of the item — the key the dependencies name.
   *
   * The id is not the title: the title is the text a reader sees and two
   * items may carry the same one, while the id names one item of the plan.
   */
  id: string;
  /** A short title. */
  title: string;
  /** Why it is worth considering, grounded in the reviewed change. */
  rationale: string;
  /** Paths, symbols or finding IDs that support the recommendation. */
  evidence: string[];
  /** The expected benefit. */
  benefit: string;
  /** The suggested scope of the improvement. */
  scope: string;
  /** How urgent the work of the item is. */
  priority: ImprovementPriority;
  /** A maintained existing solution or library that could help, if any. */
  existingSolution?: string;
  /** Whether it should be a separate Issue/PR. */
  separateWork: boolean;
  /** The kind of the work of the item — a fix, a refactoring, a reuse, a test, a documentation. */
  kind: ImprovementKind;
  /**
   * The ids of the findings the item fixes.
   *
   * The link is explicit: a required item is the fix of a confirmed finding,
   * and the ids say which one. A substring of the title is not a link — the
   * title is a text, and the same id may appear in it by accident. An empty
   * array means the item is not grounded in a finding.
   */
  findingIds: string[];
  /** The ids of the plan items that come before this one. */
  dependsOn?: string[];
  /** What says that the item is done. */
  acceptanceCriteria: string[];
  /** What the item deliberately does not do. */
  nonGoals: string[];
}

/** An idea that was considered and left out of the plan. */
export interface RejectedIdea {
  /** The idea that was left out. */
  title: string;
  /** Why it was not taken. */
  reason: string;
}

/** The advisory post-review assessment — separate from findings and steps. */
export interface ReviewImprovements {
  /**
   * The outcome of the assessment.
   *
   * `completed` is a plan that was read whole. `incomplete` is a plan that was
   * read in part: its items were judged one by one, the ones that could not be
   * read are left out, and `detail` names them. It is not a failure — the
   * advice that was read is still advice — and it never gates the verdict.
   *
   * A consumer that switches over the three previous states exhaustively does
   * not compile until the third one is handled: that is the point of the added
   * state, and it is named here so the break is found at the build, not at run
   * time.
   */
  status: 'completed' | 'incomplete' | 'unavailable' | 'failed';
  /** The recommendations — empty when there are none. */
  recommendations: ReviewImprovement[];
  /** The ideas that were considered and left out of the plan. */
  rejected?: RejectedIdea[];
  /** Why the assessment could not be completed, when it could not. */
  detail?: string;
  /**
   * How long the assessment took, in milliseconds.
   *
   * It is not a step and never gates the verdict, but it is a request to the
   * backend like the others: without its duration the time of the run would
   * not be accounted for.
   */
  durationMs?: number;
  /** The part of that time the assessment waited for the backend to be free. */
  queueWaitMs?: number;
  /** Backend slots active while the assessment ran, when reported. */
  activeSlots?: number;
  /**
   * The request of the assessment was sent to the backend — and it may have
   * reached the model.
   *
   * It does not say that an answer came back — the status of the assessment
   * says that. The assessment is not a step and never gates the verdict, but
   * it is a request to the backend like the others: it answers in a
   * conversation, and that conversation is a part of the isolation of the run.
   *
   * A backend that throws instead of answering leaves the state of the request
   * unknown: the record of the assessment carries the flag and the status, and
   * the assessment stays a part of the audit of the isolation — its history is
   * unknown, and the audit says that it could not be checked.
   */
  answered?: boolean;
  /**
   * The conversation the answer of the assessment came from.
   *
   * The audit of the isolation names it: the assessment shares the session of
   * the run, and the check has to see that it answered in a conversation of its
   * own.
   */
  conversationId?: string;
  /**
   * The kind of the failure of the assessment, when it failed.
   *
   * The assessment is not a step, but it is a request to the backend like the
   * others: the kind says what happened to it — `timeout` is an answer that
   * never came back, `unknown_submission` is a request the backend cannot say
   * anything about.
   */
  failureKind?: BackendFailureKind;
  /**
   * The state of the submission of the assessment — how far it got.
   *
   * It follows the kind of the failure: a request that was never submitted
   * can be sent again, a submitted one must not, and an unknown one has to be
   * treated like a submitted one.
   */
  submission?: BackendSubmission;
  /**
   * The id of the request of the assessment.
   *
   * The assessment is not a step and its request is not recovered by the
   * recovery of a step, but the id names the request that ran — a failure
   * that cannot name it is a failure nobody can look up.
   */
  requestId?: string;
}

/**
 * The layer a definition was read in — the label the commands show.
 *
 * `built-in` is a packaged definition, `user` a definition of the home and
 * `project` a definition of the repository. A record of an older version
 * carries none, and it is read as the layer its `builtin` flag names.
 */
export type ReviewDefinitionLayer = 'built-in' | 'user' | 'project';

/**
 * The configuration a review run used — the provenance of the run.
 *
 * A profile is a name, and a name does not identify the definitions it was
 * built from: the YAML of the user changes, and a run of last week used
 * instructions that no longer exist. The provenance of a run says what it
 * asked for, and the hashes say whether two runs asked for the same thing.
 *
 * Additive: a run of an older version has none, and it is read as the
 * definitions of the built-in profile it names.
 */
export interface ReviewDefinitionProvenance {
  /** The version of the schema of the definitions. */
  version: number;
  /** The id of the profile the run used. */
  profileId: string;
  /** The one line that tells the reader what the profile is worth. */
  summary: string;
  /** Whether the profile is a packaged one. */
  builtin: boolean;
  /**
   * The layer the profile was read in.
   *
   * Additive: a record of an older version carries none, and it is read as
   * the layer its `builtin` flag names.
   */
  layer?: ReviewDefinitionLayer;
  /** The file the profile was read from. */
  source: string;
  /** The SHA-256 of the definition of the profile. */
  profileHash: string;
  /** The SHA-256 of the canonical resolved pipeline. */
  hash: string;
  /** What the profile ran and what its gate asked. */
  coverage: ReviewProfileCoverage;
  /**
   * Whether the snapshot is on the disk.
   *
   * A run whose snapshot could not be written does not claim that it can be
   * reproduced: the reason is named, and the report says so.
   */
  persisted: boolean;
  /** Why the snapshot is not on the disk, when it is not. */
  error?: string;
  /** The prompts the run used — their ids and their hashes, never their text. */
  prompts: {
    id: string;
    stage: string;
    hash: string;
    builtin: boolean;
    layer?: ReviewDefinitionLayer;
  }[];
  /**
   * The layer of the repository — absent when it was not read.
   *
   * Additive: a run of an older version has none, and the report says that
   * the definitions of the repository were not read.
   */
  project?: {
    /** The worktree whose `.agents` directory was read. */
    root: string;
    /**
     * The definitions the repository added — the id and the kind of each.
     *
     * The kind is carried with the id: a profile and a prompt live in two
     * namespaces, and a repository may add both of the same id.
     */
    added: { id: string; kind: string }[];
    /** The definitions the repository was not allowed to add. */
    refused: { id: string; kind: string; owner?: string; reason: string }[];
  };
}

/** The result of a review run. */
export interface ReviewRun {
  /** The id of the run — the name of its directory. */
  id: string;
  /** The target of the run. */
  target: ReviewTarget;
  /** The context the run collected. */
  context?: ReviewContext;
  /** The outcome of every step, in the order of the pipeline. */
  steps: StepOutcome[];
  /** The findings of the run — normalized, deduplicated and verified. */
  findings: Finding[];
  /** The advisory post-review improvements — separate from findings and verdict. */
  improvements?: ReviewImprovements;
  /** The implicit decisions of the run — what the change decided on its own. */
  decisions: Decision[];
  /** The verdict of the run — the machine-readable answer of the review. */
  verdict: ReviewVerdict;
  /**
   * The profile the run selected.
   *
   * Additive: a run of an older version has none, and it is read as
   * `standard` — the full review, which is what it was. A run of a profile of
   * the user names it, and the definitions it used are in `definition`.
   */
  profile?: string;
  /**
   * The configuration the run used — its profile, its stages and its prompts.
   *
   * Additive: a run of an older version has none, and its profile is read as
   * the built-in one it names.
   */
  definition?: ReviewDefinitionProvenance;
  /** The reason of the verdict, in one sentence. */
  verdictReason: string;
  /** The report of the run, in the format of the repository. */
  report: string;
  /**
   * What answered the run — the backend, its provider and the model.
   *
   * Additive: a run of an older version has none, and the report says so
   * instead of failing.
   */
  backend?: ReviewBackend;
  /**
   * The ChatGPT session assigned to this review run's requests — the tab the
   * conversations of the Issue live in.
   *
   * When the run has a governing Issue, the pipeline generates one stable,
   * deterministic session per Issue and reuses it across all reviewer,
   * verification and assessment requests. An explicit `chatgptSession`
   * override takes precedence. Persisted so resume/cancel can target the
   * original session.
   *
   * Additive: a run of an older version has none. The record keeps it, so a
   * resume or a cancel of the run targets the session it was started in.
   */
  chatgptSession?: string;
  startedAt: string;
  finishedAt: string;
}
