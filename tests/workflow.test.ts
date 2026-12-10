import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiBackend } from '../src/backend/contract.js';
import { createFakeBackend, FAKE_BACKEND_CAPABILITIES } from '../src/backend/fake.js';
import type {
  CodingAgent,
  CodingAgentBinding,
  CodingAgentSession,
  CodingAgentTurn,
} from '../src/coding-agent/contract.js';
import type { FakeThread } from '../src/coding-agent/fake.js';
import { createFakeCodingAgent, type FakeTurn } from '../src/coding-agent/fake.js';
import { getWorkflowDir, getWorkflowsDir } from '../src/paths.js';
import { persistRun } from '../src/pipeline/review.js';
import type {
  Finding,
  IssueRequirements,
  ReviewRun,
  ReviewVerdict,
  StepOutcome,
} from '../src/pipeline/types.js';
import type { WorkflowGit } from '../src/workflow/git.js';
import { nodeWorkflowGit } from '../src/workflow/git.js';
import {
  createWorkflowContext,
  removeWorkflowWorktree,
  renderWorkflowReport,
  resumeWorkflow,
  startWorkflow,
  stopWorkflow,
  type WorkflowContext,
  type WorkflowReviewRequest,
  type WorkflowScopes,
} from '../src/workflow/orchestrator.js';
import type { ResidueReport } from '../src/workflow/residue.js';
import {
  appendEvent,
  listWorkflows,
  loadWorkflow,
  readEvents,
  saveWorkflow,
} from '../src/workflow/store.js';
import { isTerminal } from '../src/workflow/transitions.js';
import type { WorkflowRecord } from '../src/workflow/types.js';
import { nodeWorkflowWorktrees, workspaceRoot, worktreePathOf } from '../src/workflow/worktree.js';

/**
 * The disk of the workflows — the fault that a test arms.
 *
 * A proof that cannot be written down is not a proof: the store of the
 * workflows is mocked here so that a test can say that the write fails.
 */
const store = vi.hoisted(() => ({
  saveFails: false,
  // The next write of the record fails — and only that one: a proof that
  // could not be written down must not be lost by the write that follows.
  failNextSave: false,
  // The number of reads of the record — the race of the stop is armed with
  // it: the second read of the record is the one of the mark of the stop.
  loadCalls: 0,
  // The record that a read returns instead of the one on the disk.
  loadOverride: undefined as undefined | ((record: WorkflowRecord, call: number) => WorkflowRecord),
  // The history cannot be written: it is diagnostic, and it must not stop the
  // workflow.
  eventsFail: false,
}));

vi.mock('../src/workflow/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/workflow/store.js')>();
  return {
    ...actual,
    saveWorkflow: async (record: WorkflowRecord) => {
      if (store.failNextSave) {
        store.failNextSave = false;
        throw new Error('the disk of the workflows is full');
      }
      if (store.saveFails) throw new Error('the disk of the workflows is full');
      return actual.saveWorkflow(record);
    },
    loadWorkflow: async (id: string) => {
      const record = await actual.loadWorkflow(id);
      store.loadCalls += 1;
      return store.loadOverride ? store.loadOverride(record, store.loadCalls) : record;
    },
    appendEvent: async (id: string, event: Parameters<typeof actual.appendEvent>[1]) => {
      if (store.eventsFail) throw new Error('the history of the workflows cannot be written');
      return actual.appendEvent(id, event);
    },
  };
});

const execFileAsync = promisify(execFile);

/** Run a git command in a directory and say what it printed. */
async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=Test', ...args],
    { cwd },
  );
  return String(stdout).trim();
}

/**
 * A git that writes a file right after the state of a worktree was read.
 *
 * The race between the check of the state of a worktree and the removal of
 * it: the file appears behind the back of the check, and the real git does
 * the work. The function that is returned puts the PATH of the machine
 * back.
 */
async function gitThatCreatesAfterTheStatus(file: string, content: string): Promise<() => void> {
  const { stdout: found } = await execFileAsync('which', ['git']);
  const real = String(found).trim();
  const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-fake-git-'));
  const bin = path.join(dir, 'git');
  await writeFile(
    bin,
    [
      '#!/bin/sh',
      'if [ "$1" = "status" ] && [ "$2" = "--porcelain" ] && [ "$3" = "--ignored" ]; then',
      `  out=$(${real} "$@")`,
      `  mkdir -p "$(dirname "$PWD/${file}")"`,
      `  printf '%s' '${content}' > "$PWD/${file}"`,
      '  printf \'%s\' "$out"',
      '  exit 0',
      'fi',
      `exec ${real} "$@"`,
      '',
    ].join('\n'),
    'utf-8',
  );
  await chmod(bin, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before ?? ''}`;
  return () => {
    process.env.PATH = before;
  };
}

/**
 * A git that writes a file right after the tracked files were removed.
 *
 * The window between the removal of the tracked files of a worktree and the
 * last look at the directory: a file that appears there is the work of the
 * developer, and a restore of the tracked files would overwrite it. The
 * function that is returned puts the PATH of the machine back.
 */
async function gitThatCreatesAfterTheRm(file: string, content: string): Promise<() => void> {
  const { stdout: found } = await execFileAsync('which', ['git']);
  const real = String(found).trim();
  const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-fake-git-'));
  const bin = path.join(dir, 'git');
  await writeFile(
    bin,
    [
      '#!/bin/sh',
      'if [ "$1" = "rm" ] && [ "$2" = "-r" ]; then',
      `  ${real} "$@"`,
      `  mkdir -p "$(dirname "$PWD/${file}")"`,
      `  printf '%s' '${content}' > "$PWD/${file}"`,
      '  exit 0',
      'fi',
      `exec ${real} "$@"`,
      '',
    ].join('\n'),
    'utf-8',
  );
  await chmod(bin, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before ?? ''}`;
  return () => {
    process.env.PATH = before;
  };
}

/**
 * A git that refuses to drop the registration of a worktree.
 *
 * The registration of the worktree and the pointer of the git are one
 * state: a git that keeps the registration keeps the pointer too, and the
 * state of it can be repaired by hand. The function that is returned puts
 * the PATH of the machine back.
 */
async function gitThatRefusesToRemoveAWorktree(): Promise<() => void> {
  const { stdout: found } = await execFileAsync('which', ['git']);
  const real = String(found).trim();
  const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-fake-git-'));
  const bin = path.join(dir, 'git');
  await writeFile(
    bin,
    [
      '#!/bin/sh',
      'if [ "$1" = "worktree" ] && [ "$2" = "remove" ]; then',
      '  echo "fatal: the worktree is locked" >&2',
      '  exit 1',
      'fi',
      `exec ${real} "$@"`,
      '',
    ].join('\n'),
    'utf-8',
  );
  await chmod(bin, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before ?? ''}`;
  return () => {
    process.env.PATH = before;
  };
}

/**
 * A git that cannot read the tracked files of a checkout.
 *
 * The git of the worktree is broken: it cannot say what is tracked in it.
 * The rest of the git is the real one — the repository, the worktree and the
 * files of the developer are the real ones, and only the read of the tracked
 * files fails.
 *
 * The function that is returned puts the PATH of the machine back.
 */
async function gitThatCannotListTheTrackedFiles(): Promise<() => void> {
  const { stdout: found } = await execFileAsync('which', ['git']);
  const real = String(found).trim();
  const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-fake-git-'));
  const bin = path.join(dir, 'git');
  await writeFile(
    bin,
    [
      '#!/bin/sh',
      'if [ "$#" -eq 1 ] && [ "$1" = "ls-files" ]; then',
      '  echo "fatal: the index of the repository cannot be read" >&2',
      '  exit 128',
      'fi',
      `exec ${real} "$@"`,
      '',
    ].join('\n'),
    'utf-8',
  );
  await chmod(bin, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before ?? ''}`;
  return () => {
    process.env.PATH = before;
  };
}

/**
 * A git of 2.35 and older — it does not know the NUL separated listing.
 *
 * The listing of such a git is read in lines, and a path with a space at its
 * end is a part of the path. The function that is returned puts the PATH of
 * the machine back.
 */
async function gitThatNamesThePathsInLines(): Promise<() => void> {
  const { stdout: found } = await execFileAsync('which', ['git']);
  const real = String(found).trim();
  const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-fake-git-'));
  const bin = path.join(dir, 'git');
  await writeFile(
    bin,
    [
      '#!/bin/sh',
      'for a in "$@"; do',
      '  if [ "$a" = "-z" ]; then',
      '    echo "error: unknown option: worktree list -z" >&2',
      '    exit 129',
      '  fi',
      'done',
      `exec ${real} "$@"`,
      '',
    ].join('\n'),
    'utf-8',
  );
  await chmod(bin, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before ?? ''}`;
  return () => {
    process.env.PATH = before;
  };
}

/**
 * The tests of the development workflow.
 *
 * Nothing here touches GitHub, a model or the runtime of the agent: the
 * coding agent, the git of the checkout, the worktrees of the repository and
 * the review of the change are the seams of the workflow, and every test
 * replaces them with a fake that answers the way the real one does.
 */

/**
 * A backend that records the prompts it got — the evidence of the review.
 *
 * The answers are the ones of a reviewer without a finding: the review of the
 * change is the pipeline of the repository, and the backend is the only part
 * of it that is faked.
 */
function recordingBackend(): { backend: AiBackend; prompts: string[] } {
  const prompts: string[] = [];
  const backend: AiBackend = {
    name: 'fake',
    capabilities: FAKE_BACKEND_CAPABILITIES,
    testDouble: true,
    async ask(request) {
      prompts.push(request.prompt);
      const structured = request.prompt.startsWith('# Verification')
        ? { verdicts: [] }
        : { findings: [], decisions: [] };
      const answer = JSON.stringify(structured);
      return {
        ok: true,
        value: {
          requestId: request.requestId,
          conversationId: `fake-conversation-${request.requestId}`,
          text: answer,
          markdown: answer,
          structured,
          truncated: false,
          submission: 'submitted',
        },
      };
    },
    async status(requestId) {
      return { requestId, submission: 'submitted' };
    },
    async resume(request) {
      return backend.ask(request);
    },
    async cancel() {
      return { ok: true, value: { cancelled: true } };
    },
  };
  return { backend, prompts };
}

/**
 * The branch of the worktree of a workflow.
 *
 * The branch belongs to the workflow, not to the Issue: two runs of one
 * Issue never share a branch.
 */
function branchOf(id: string): string {
  return `10x-chat/${id}`;
}

/** The git of the tests — the head of the worktree is a variable. */
class FakeGit implements WorkflowGit {
  head = 'base-sha';
  /** The repository of the checkout — an empty name is a broken checkout. */
  repositoryName = 'gazon1/10x-chat';
  /** The base ref is unknown — the git of the checkout cannot tell. */
  baseRefError?: Error;
  /** The root of the checkout — the clone of the user. */
  rootPath = '/repo';
  /** The paths of the worktree that are not committed. */
  dirtyPaths: string[] = [];
  /**
   * The paths that are not committed — one list per call of `dirty()`.
   *
   * A worktree that is clean when the workflow creates it and dirty when the
   * agent starts is a worktree that became dirty in between: the list of
   * the calls is the way to say it.
   */
  dirtySequence?: string[][];
  /** The calls of `dirty()` — the place of the sequence. */
  private dirtyCalls = 0;
  /** The paths that are not committed — the map of the paths. */
  dirtyByPath: Record<string, string[]> = {};
  /** The commits of the paths — the map of the paths. */
  heads: Record<string, string> = {};
  /** The head of a path cannot be read — the git of the path is broken. */
  revParseError?: Error;
  /**
   * The common directory of the git of the paths — the map of the paths that
   * belong to another repository. A path that is not in the map belongs to
   * the repository of the checkout.
   */
  commonDirs: Record<string, string> = {};
  /** The branches of the paths — the map of the paths that are on a branch. */
  branches: Record<string, string> = {};
  /** The repositories of the paths — the map of the paths of another repository. */
  repositories: Record<string, string> = {};
  /** The remotes of the paths — the map of the paths of another host. */
  remotes: Record<string, string> = {};
  /**
   * The physical root of the paths — the map of the paths that resolve
   * somewhere else. A path that is not in the map is its own root.
   */
  toplevels: Record<string, string> = {};
  /**
   * The main worktree of the repository of the paths — the map of the paths.
   * A path that is not in the map belongs to the main worktree of the
   * checkout of the user.
   */
  mainWorktrees: Record<string, string> = {};
  /** The branch of the checkout of the user — the branch of a path that is not a worktree. */
  defaultBranch = 'main';
  /** The worktrees of the repository — the git knows the branch of a worktree. */
  worktrees?: FakeWorktrees;
  /** The paths that a removal of the worktree would take with them. */
  residueByPath: Record<string, string[]> = {};
  /** The state of a worktree cannot be read — the doubt of the tree. */
  residueDoubtByPath: Record<string, string> = {};
  /** The state of the worktree cannot be read. */
  residueError?: Error;
  /** The URL of the origin remote of the checkout. */
  remote = 'https://github.com/gazon1/10x-chat.git';

  async repository(cwd: string) {
    return this.repositories[cwd] ?? this.repositoryName;
  }

  async remoteUrl(cwd: string) {
    return this.remotes[cwd] ?? this.remote;
  }

  async revParse(cwd: string, ref = 'HEAD') {
    if (this.revParseError) throw this.revParseError;
    return this.heads[cwd] ?? this.head;
  }

  async defaultBaseRef() {
    if (this.baseRefError) throw this.baseRefError;
    return 'main';
  }

  async root() {
    return this.rootPath;
  }

  async dirty(cwd: string) {
    if (this.dirtySequence) {
      const index = this.dirtySequence.length - 1;
      return this.dirtySequence[Math.min(this.dirtyCalls++, index)] ?? [];
    }
    return this.dirtyByPath[cwd] ?? this.dirtyPaths;
  }

  async commonDir(cwd: string) {
    return this.commonDirs[cwd] ?? '/repo/.git';
  }

  async branch(cwd: string) {
    if (cwd in this.branches) return this.branches[cwd];
    const own = this.worktrees?.worktrees.find((entry) => entry.path === cwd);
    return own?.branch ?? this.defaultBranch;
  }

  async residue(cwd: string): Promise<ResidueReport> {
    if (this.residueError) throw this.residueError;
    const doubt = this.residueDoubtByPath[cwd];
    if (doubt !== undefined) {
      return { verdict: 'unknown', entries: [], detail: doubt, uninitialized: [], submodules: [] };
    }
    const entries = this.residueByPath[cwd] ?? [];
    if (entries.length === 0) {
      return { verdict: 'clean', entries: [], detail: '', uninitialized: [], submodules: [] };
    }
    return {
      verdict: 'residue',
      entries,
      detail: entries.slice(0, 10).join('; '),
      uninitialized: [],
      submodules: [],
    };
  }

  async toplevel(cwd: string) {
    return this.toplevels[cwd] ?? cwd;
  }

  async mainWorktree(cwd: string) {
    return this.mainWorktrees[cwd] ?? '/repo';
  }
}

/**
 * The worktrees of the repository — the git of the checkout owns them.
 *
 * The fake is the list of the git: it holds the worktrees of the repository
 * and it records the ones the workflow creates and removes.
 */
class FakeWorktrees {
  /** The worktrees of the repository — the main one is the first. */
  worktrees: { path: string; branch: string; head: string }[] = [];
  /** The worktrees the workflow created. */
  readonly created: { path: string; branch: string; baseRef: string }[] = [];
  /** The worktrees the workflow removed. */
  readonly removed: string[] = [];
  /** The list of the worktrees cannot be read. */
  listError?: Error;
  /** The creation of a worktree fails. */
  createError?: Error;
  /** The removal of a worktree is refused — the worktree stays as it is. */
  removeError?: Error;

  async list(): Promise<{ path: string; branch: string; head: string }[]> {
    if (this.listError) throw this.listError;
    return this.worktrees;
  }

  async create(
    _repoPath: string,
    options: { path: string; branch: string; baseRef: string },
  ): Promise<void> {
    this.created.push(options);
    if (this.createError) throw this.createError;
    this.worktrees.push({ path: options.path, branch: options.branch, head: 'base-sha' });
  }

  async remove(_repoPath: string, worktreePath: string): Promise<void> {
    if (this.removeError) throw this.removeError;
    this.removed.push(worktreePath);
    this.worktrees = this.worktrees.filter((entry) => entry.path !== worktreePath);
  }
}

/**
 * The coding agent of the tests.
 *
 * It is the fake of the port, with one addition: the turn may do something
 * before it answers — the head of the worktree moves when the agent commits.
 */
interface TestCodingAgent extends CodingAgent {
  /** The prompts of the turns — the evidence of what the agent was asked. */
  readonly prompts: readonly string[];
  /** The threads the agent was asked for. */
  readonly threads: readonly FakeThread[];
}

function agentOf(
  options: {
    turns?: FakeTurn[];
    onTurn?: () => void | Promise<void>;
    afterTurn?: () => void | Promise<void>;
    /** The runtime does not answer the stop — it hangs for ever. */
    hangOnCancel?: boolean;
  } = {},
): TestCodingAgent {
  const fake = createFakeCodingAgent({ turns: options.turns ?? [] });
  const wrap = (session: CodingAgentSession): CodingAgentSession => ({
    threadId: session.threadId,
    binding: session.binding,
    run(turn: CodingAgentTurn) {
      const inner = session.run(turn);
      return (async function* () {
        await options.onTurn?.();
        try {
          // The outcome of the turn is the value of the generator: the
          // workflow reads it there.
          return yield* inner;
        } finally {
          await options.afterTurn?.();
        }
      })();
    },
    outcome: (invocationId) => session.outcome(invocationId),
    cancel: (invocationId) =>
      options.hangOnCancel
        ? new Promise<CodingAgentCancellation>(() => undefined)
        : session.cancel(invocationId),
  });
  return {
    get prompts() {
      return fake.prompts;
    },
    get threads() {
      return fake.threads;
    },
    start: async (binding: CodingAgentBinding, task: string) =>
      wrap(await fake.start(binding, task)),
    resume: async (threadId: string, binding: CodingAgentBinding) =>
      wrap(await fake.resume(threadId, binding)),
    close: () => fake.close(),
  };
}

/**
 * A runtime that answers the stop at once and whose turn does not end.
 *
 * The turn ignores the abort of the workflow — the stream stays pending —
 * and the stop is answered with `requested`: the runtime says that it was
 * asked, and the turn is still there. The workflow must give the turn up
 * instead of asking again and again: a deadline that is moved at every poll
 * is a deadline that never expires, and the workflow would hold its lock
 * for ever.
 */
function agentThatIgnoresTheAbort(): { agent: CodingAgent; stops: () => number } {
  const fake = createFakeCodingAgent({ turns: [{ waits: true }] });
  let stops = 0;
  const wrap = (session: CodingAgentSession): CodingAgentSession => ({
    threadId: session.threadId,
    binding: session.binding,
    run: () =>
      (async function* (): AsyncGenerator<never, never> {
        await new Promise<void>(() => undefined);
      })(),
    outcome: () => undefined,
    cancel: async () => {
      stops += 1;
      return 'requested';
    },
  });
  return {
    agent: {
      start: async (binding: CodingAgentBinding, task: string) =>
        wrap(await fake.start(binding, task)),
      resume: async (threadId: string, binding: CodingAgentBinding) =>
        wrap(await fake.resume(threadId, binding)),
      close: () => fake.close(),
    },
    stops: () => stops,
  };
}

/**
 * The turn of the agent has begun.
 *
 * A stop of another process must land while the agent holds the turn: a
 * stop that lands while the workflow is still starting its agent ends the
 * run of the workflow, and the workflow is not the thing the test stops.
 */
function aTurnThatBegins(): { started: Promise<void>; began: () => void } {
  let mark: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    mark = resolve;
  });
  return { started, began: () => mark() };
}

/**
 * The directory of the workflow of the test — the only one in the store.
 *
 * The id of a workflow is not known before it is created, and a test that
 * needs its directory (to break the store of it, for example) finds it the
 * way a human does: in the store.
 */
async function theWorkflowDir(): Promise<string> {
  const entries = await readdir(getWorkflowsDir(), { withFileTypes: true });
  const dirs = entries.filter((entry) => entry.isDirectory());
  if (dirs.length !== 1) {
    throw new Error(`the store of the workflows holds ${dirs.length} workflows`);
  }
  return path.join(getWorkflowsDir(), dirs[0].name);
}

/** A finding of the review — the shape the pipeline produces. */
function aFinding(id = 'F-1'): Finding {
  return {
    id,
    title: 'The check does not run',
    severity: 'BLOCKING',
    category: 'correctness',
    file: 'src/workflow/orchestrator.ts',
    line: 42,
    problem: 'The check of the change is never run.',
    impact: 'A broken change is merged.',
    evidence: ['the test of the check does not exist'],
    fix: 'Run the check before the commit.',
    verification: 'confirmed',
    reportedBy: ['correctness'],
  };
}

/** What a review answers with. */
interface Verdict {
  verdict: ReviewVerdict;
  reason: string;
  steps?: StepOutcome[];
  findings?: Finding[];
  /** The commit the review compared the change with. */
  baseSha?: string;
  /** The version of the requirements the review read. */
  requirementsHash?: string;
}

const PASSED_STEPS: StepOutcome[] = [
  { id: 'collect-context', status: 'passed' },
  { id: 'build-bundle', status: 'passed' },
  { id: 'review-correctness', status: 'passed' },
  { id: 'review-architecture', status: 'passed' },
  { id: 'review-tests', status: 'passed' },
  { id: 'verify-findings', status: 'passed' },
  { id: 'normalize-findings', status: 'passed' },
  { id: 'render-report', status: 'passed' },
  { id: 'check-requirements', status: 'passed' },
  { id: 'update-requirements', status: 'passed' },
];

/** A review that answers with the verdicts, one after the other. */
function fakeReview(git: FakeGit, verdicts: Verdict[]) {
  const seen: WorkflowReviewRequest[] = [];
  const review = async (request: WorkflowReviewRequest): Promise<ReviewRun> => {
    seen.push(request);
    const next = verdicts.shift() ?? { verdict: 'APPROVE' as ReviewVerdict, reason: 'clean' };
    return {
      id: request.runId,
      target: { cwd: request.cwd, base: request.base, issue: request.issue, local: true },
      context: {
        repoRoot: request.cwd,
        repository: 'gazon1/10x-chat',
        baseRef: request.base,
        baseSha: next.baseSha ?? 'base-sha',
        headRef: 'HEAD',
        headSha: git.head,
        changedFiles: ['src/workflow/orchestrator.ts'],
        trackedFiles: ['src/workflow/orchestrator.ts'],
        deletedFiles: [],
        secretFiles: [],
        diff: 'diff --git a/src/workflow/orchestrator.ts b/src/workflow/orchestrator.ts',
        diffTruncated: false,
        local: true,
        requirements: {
          repository: 'gazon1/10x-chat',
          number: request.issue ?? 59,
          url: `https://github.com/gazon1/10x-chat/issues/${request.issue ?? 59}`,
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: next.requirementsHash ?? 'hash-of-the-issue',
          status: 'initial',
          observedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      steps: next.steps ?? PASSED_STEPS,
      findings: next.findings ?? [],
      decisions: [],
      verdict: next.verdict,
      verdictReason: next.reason,
      report: '# The report of the review',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:01:00.000Z',
    };
  };
  return { review, seen };
}

describe('the development workflow', () => {
  // The environment of the process is changed in place, not replaced with a
  // copy of it: the child processes inherit the environment that the process
  // has when they are started, and a copy of it is not that environment.
  const originalHome = process.env.TEN_X_CHAT_HOME;
  const originalWorkspace = process.env.TEN_X_CHAT_WORKSPACE;
  let home = '';
  let workspace = '';

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-'));
    workspace = await mkdtemp(path.join(os.tmpdir(), '10x-chat-worktrees-'));
    process.env.TEN_X_CHAT_HOME = home;
    process.env.TEN_X_CHAT_WORKSPACE = workspace;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env.TEN_X_CHAT_HOME;
    else process.env.TEN_X_CHAT_HOME = originalHome;
    if (originalWorkspace === undefined) delete process.env.TEN_X_CHAT_WORKSPACE;
    else process.env.TEN_X_CHAT_WORKSPACE = originalWorkspace;
  });

  /** The context of a test — the clock moves on every call. */
  function contextOf(
    agent: CodingAgent,
    git: FakeGit,
    worktrees: FakeWorktrees,
    options: {
      review?: (request: WorkflowReviewRequest) => Promise<ReviewRun>;
      requirements?: (issue: number, repository: string) => Promise<IssueRequirements>;
      assertAuthenticated?: () => Promise<void>;
      waitTimeoutMs?: number;
      /** How long the workflow waits for a stop that was asked for. */
      abandonMs?: number;
      /** The `gh` CLI of the machine is used — the real integration. */
      useRealGh?: boolean;
      /** The checkout of the workflow — the `gh` CLI runs there. */
      cwd?: string;
      /** The clock of the test — the state of the workflow may change in it. */
      now?: () => Date;
      /** The instructions of the repository — the `AGENTS.md` of the checkout. */
      readInstructions?: (cwd: string) => Promise<string>;
      /** The environment of the `gh` CLI — the CLI of another PATH. */
      ghEnv?: NodeJS.ProcessEnv;
      /** The runtime of the agent — the bindings of the thread name it. */
      runtimeVersion?: string;
      /** The scopes of the runs of the agent — the units a stop reaches. */
      scopes?: WorkflowScopes;
      /** Whether a new review of the change is allowed. */
      allowNewReview?: boolean;
      /** Whether a new thread of the agent is allowed. */
      allowNewThread?: boolean;
    } = {},
  ): WorkflowContext {
    let tick = 0;
    const cwd = options.cwd ?? '/repo';
    // The git of the checkout knows the branch of every worktree of the
    // repository — the branch a worktree is on is what the git says.
    git.worktrees = worktrees;
    return createWorkflowContext({
      agent,
      cwd,
      git,
      worktrees,
      backend: createFakeBackend(),
      now: options.now ?? (() => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, tick++))),
      waitTimeoutMs: options.waitTimeoutMs ?? 60_000,
      ...(options.abandonMs === undefined ? {} : { abandonMs: options.abandonMs }),
      ...(options.runtimeVersion ? { runtimeVersion: options.runtimeVersion } : {}),
      ...(options.scopes ? { scopes: options.scopes } : {}),
      ...(options.review ? { review: options.review } : {}),
      ...(options.allowNewReview ? { allowNewReview: options.allowNewReview } : {}),
      ...(options.allowNewThread ? { allowNewThread: options.allowNewThread } : {}),
      ...(options.readInstructions ? { readInstructions: options.readInstructions } : {}),
      ...(options.ghEnv ? { ghEnv: options.ghEnv } : {}),
      ...(options.useRealGh
        ? {}
        : {
            readRequirements: async (issue: number, repository: string) => ({
              repository,
              number: issue,
              url: `https://github.com/${repository}/issues/${issue}`,
              title: 'The issue of the workflow',
              body: 'The body of the issue.',
              hash: 'hash-of-the-issue',
              status: 'initial',
              observedAt: '2026-01-01T00:00:00.000Z',
              ...(await options.requirements?.(issue, repository)),
            }),
            assertAuthenticated: options.assertAuthenticated ?? (async () => {}),
          }),
    });
  }

  /** A record of a workflow that was interrupted in a state. */
  function aRecord(id: string, state: WorkflowRecord['state']): WorkflowRecord {
    return {
      version: 2,
      id,
      state,
      repository: 'gazon1/10x-chat',
      issue: {
        number: 59,
        url: 'https://github.com/gazon1/10x-chat/issues/59',
        title: 'The issue of the workflow',
        body: 'The body of the issue.',
        hash: 'hash-of-the-issue',
        observedAt: '2026-01-01T00:00:00.000Z',
      },
      agent: 'deepagents',
      backend: 'fake',
      maxIterations: 3,
      iterations: [],
      operations: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
  }

  /** The bindings of the thread of a record — they do not change. */
  function bindingOf(record: WorkflowRecord): CodingAgentBinding {
    return {
      workflowId: record.id,
      repository: record.repository,
      worktree: record.worktree?.path ?? '',
      baseCommit: record.worktree?.baseSha ?? '',
      runtimeVersion: record.agent,
    };
  }

  /**
   * The record of a workflow whose turn was interrupted.
   *
   * The turn of the agent is `started`: the CLI of the workflow died while
   * the agent was working, and the scope of the run of the agent is on the
   * disk — the launcher is the only thing that can say that the tree of the
   * agent is gone. The state of the worktree is the thing that says whether
   * the turn may be asked again — and a state that cannot be read is not a
   * proof of anything.
   */
  function interruptedRecord(id: string): WorkflowRecord {
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-interrupted-turn'],
      },
    ];
    return record;
  }

  /**
   * The scopes of the launcher — the scope of the interrupted turn is over.
   *
   * The launcher is the only thing that can say that the tree of the agent
   * is gone. A scope that is over needs no stop, and a turn that may be
   * asked again is a turn whose scope is over.
   */
  function stoppedScopes(): WorkflowScopes {
    return {
      state: async () => 'stopped',
      stop: async () => 'stopped',
    };
  }

  it('runs the loop and completes when the review approves the change', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('completed');
    expect(record.worktree?.branch).toBe(branchOf(record.id));
    // The worktree lives under the root of the worktrees — outside of the home
    // of the developer — and it is named after the workflow that owns it.
    expect(record.worktree?.path).toBe(path.join(workspace, record.id));
    expect(record.worktree?.path.startsWith(home)).toBe(false);
    // The thread belongs to the workflow, and the operations of the run are
    // named: the turn of the agent and the review of the change.
    expect(record.threadId).toBeTruthy();
    expect(record.operations?.map((operation) => operation.id)).toEqual([
      `${record.id}:agent-turn:1:1`,
      `${record.id}:review:1:1`,
    ]);
    expect(record.operations?.every((operation) => operation.state === 'completed')).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.cwd).toBe(record.worktree?.path);
  });

  it('takes the repository of the checkout of the context — one path, one place', async () => {
    const git = new FakeGit();
    // Two checkouts of two repositories: the checkout of the context names
    // one of them, and the other one is not the checkout of the workflow.
    git.repositories = { '/other-repo': 'gazon1/other-repo' };
    const worktrees = new FakeWorktrees();
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    const ctx = contextOf(agent, git, worktrees, { cwd: '/repo' });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    // The repository of the record is the repository of the checkout of the
    // context: the lock of the Issue and the worktree of the agent belong to
    // the same repository as the checkout.
    expect(record.repository).toBe('gazon1/10x-chat');
    expect(record.repository).not.toBe('gazon1/other-repo');
  });

  it('binds the thread of the agent to the workflow and to its worktree', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    git.worktrees = worktrees;
    const bindings: CodingAgentBinding[] = [];
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const seen = createWorkflowContext({
      agent,
      cwd: '/repo',
      git,
      worktrees,
      backend: createFakeBackend(),
      now: () => new Date(Date.UTC(2026, 0, 1)),
      waitTimeoutMs: 60_000,
      readRequirements: async (issue: number, repository: string) => ({
        repository,
        number: issue,
        url: `https://github.com/${repository}/issues/${issue}`,
        title: 'The issue of the workflow',
        body: 'The body of the issue.',
        hash: 'hash-of-the-issue',
        status: 'initial',
        observedAt: '2026-01-01T00:00:00.000Z',
      }),
      assertAuthenticated: async () => {},
    });
    const wrapped: CodingAgent = {
      start: async (binding, task) => {
        bindings.push(binding);
        return agent.start(binding, task);
      },
      resume: async (threadId, binding) => {
        bindings.push(binding);
        return agent.resume(threadId, binding);
      },
      close: () => agent.close(),
    };
    const ctx = { ...seen, agent: wrapped };

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(bindings[0]?.workflowId).toBe(record.id);
    expect(bindings[0]?.worktree).toBe(record.worktree?.path);
    expect(bindings[0]?.baseCommit).toBe(record.worktree?.baseSha);
  });

  it('sends the findings back to the agent and approves the second iteration', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review, seen } = fakeReview(git, [
      { verdict: 'REQUEST_CHANGES', reason: 'the check does not run', findings: [aFinding()] },
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    let turn = 0;
    const agent = agentOf({
      turns: [
        { events: [{ kind: 'text', text: 'the work is done' }] },
        { events: [{ kind: 'text', text: 'the corrections are done' }] },
      ],
      onTurn: () => {
        turn += 1;
        git.head = `head-sha-${turn}`;
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('completed');
    expect(record.iterations).toHaveLength(2);
    expect(record.iterations[1]?.baseSha).toBe('head-sha-1');
    expect(record.iterations[1]?.headSha).toBe('head-sha-2');
    // The corrections are a new turn with an identity of its own.
    expect(record.iterations[1]?.invocationId).toBe(`${record.id}-i2`);
    expect(seen).toHaveLength(2);
  });

  it('blocks when the limit of the iterations is reached', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [
      { verdict: 'REQUEST_CHANGES', reason: 'the check does not run', findings: [aFinding()] },
    ]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow(
      { issue: 59, backend: createFakeBackend(), maxIterations: 1 },
      ctx,
    );

    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/the limit of 1 iterations/);
  });

  it('blocks when the head of the worktree changed during the review', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const moving = async (request: WorkflowReviewRequest): Promise<ReviewRun> => {
      const run = await review(request);
      // A commit that lands under the review is a change nobody judged.
      git.head = 'head-after-the-review';
      return run;
    };
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review: moving });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/changed during the review/);
  });

  it('blocks when the issue changed while the agent was working', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    let reads = 0;
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, {
      review,
      requirements: async () => {
        reads += 1;
        // The Issue changed while the agent worked: the change is judged
        // against a version of the requirements that nobody read.
        return reads === 1
          ? { hash: 'hash-of-the-issue', status: 'initial' as const }
          : { hash: 'hash-of-the-changed-issue', status: 'changed' as const };
      },
    });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/changed while the agent was working/);
  });

  it('does not start an agent in a worktree that is not clean', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    // The worktree is dirty before the agent starts: the change would travel
    // into the change of the Issue. The worktree is clean when the workflow
    // creates it — the change appears in between.
    git.dirtySequence = [[], ['src/workflow/orchestrator.ts']];
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    const ctx = contextOf(agent, git, worktrees);

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/not clean/);
    // The agent was never asked: the worktree was dirty before the turn.
    expect(agent.prompts).toHaveLength(0);
  });

  it('does not review a worktree that is not clean', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
        // The agent left a change that it did not commit.
        git.dirtyPaths = ['src/workflow/orchestrator.ts'];
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/not clean/);
  });

  it('blocks when the agent reports a failure', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const agent = agentOf({
      turns: [{ outcome: 'failed', message: 'the tests do not run' }],
    });
    const ctx = contextOf(agent, git, worktrees);

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/failed — the tests do not run/);
    expect(record.iterations[0]?.agentOutcome).toBe('failed');
  });

  it('blocks when the outcome of the agent is unknown', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const agent = agentOf({
      turns: [{ outcome: 'unknown', message: 'the runtime cannot say' }],
    });
    const ctx = contextOf(agent, git, worktrees);

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/outcome of the agent .* is unknown/);
    expect(record.iterations[0]?.agentOutcome).toBe('unknown');
  });

  it('blocks when the agent changed nothing', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const agent = agentOf({ turns: [{ events: [{ kind: 'text', text: 'nothing to do' }] }] });
    const ctx = contextOf(agent, git, worktrees);

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/changed nothing/);
  });

  it('gives the turn back instead of blocking a workflow whose agent it cannot read', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const agent = agentOf({ turns: [{ waits: true }] });
    let tick = 0;
    const ctx = contextOf(agent, git, worktrees, {
      waitTimeoutMs: 1000,
      // The clock of the test moves a second with every read: the wait of the
      // workflow ends in a second of its own time.
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    // The workflow waits for its agent: it is not blocked, and a `resume`
    // continues the iteration.
    expect(record.state).toBe('implementation-running');
    expect(record.iterations[0]?.agentOutcome).toBe('unknown');
    // The turn that may have reached the model is never asked again with the
    // same identity: the operation is `unknown`.
    expect(record.operations?.[0]?.state).toBe('unknown');
    expect(record.operations?.[0]?.submission).toBe('unknown');
  });

  it('gives the turn back when the runtime does not answer the stop', async () => {
    // A runtime that does not answer the stop cannot hold the workflow with
    // it: the stop is bounded, and the workflow gives the turn up when the
    // bound is over — saying that it knows nothing about the turn.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const agent = agentOf({ turns: [{ waits: true }], hangOnCancel: true });
    let tick = 0;
    const ctx = contextOf(agent, git, worktrees, {
      waitTimeoutMs: 1000,
      abandonMs: 50,
      // The clock of the test moves a second with every read: the wait of the
      // workflow ends in a second of its own time.
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    });

    const started = Date.now();
    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    // The workflow returned: it did not wait for the runtime for ever.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(record.state).toBe('implementation-running');
    // Nobody can say that the agent of the workflow is stopped, and the turn
    // that may have reached the model is never asked again.
    expect(record.iterations[0]?.agentOutcome).toBe('unknown');
    expect(record.operations?.[0]?.state).toBe('unknown');
  });

  it('gives the turn up when the runtime answers the stop and the turn does not end', async () => {
    // A runtime that answers the stop at once and a turn that ignores the
    // abort: the stop is asked ONCE, the bound of the abandonment is counted
    // from that ask, and the workflow gives the turn up when the bound is
    // over. A deadline that is moved at every poll never expires, and the
    // workflow would hold its lock for ever.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const runtime = agentThatIgnoresTheAbort();
    let tick = 0;
    const ctx = contextOf(runtime.agent, git, worktrees, {
      waitTimeoutMs: 1000,
      abandonMs: 50,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    });

    const started = Date.now();
    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    // The workflow returned: it did not wait for the turn for ever.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(record.state).toBe('implementation-running');
    expect(record.iterations[0]?.agentOutcome).toBe('unknown');
    expect(record.operations?.[0]?.state).toBe('unknown');
    // The stop was asked once: a stop that is asked again at every poll is a
    // poll, and the bound of the abandonment moves with it.
    expect(runtime.stops()).toBe(1);
  });

  it('keeps the scope of a run whose write failed when it blocks the workflow', async () => {
    // The scope of a run is the id of a tree of processes: the write of it
    // fails, and the id stays in the record of the process. The blocking of
    // the workflow merges that record with the one on the disk, and the id
    // of the tree must not be lost by the merge — a scope that is known and
    // forgotten is a tree that nobody could stop.
    //
    // The merge decides here: the workflow is stopping (another process
    // marked it), and the blocking of it is the first write that follows
    // the failure of the write of the scope.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    let turning = false;
    const agent = agentOf({
      turns: [{ scope: 'scope-of-the-run' }],
      onTurn: () => {
        turning = true;
        store.failNextSave = true;
      },
    });
    const ctx = contextOf(agent, git, worktrees);
    store.loadOverride = (stored) => (turning ? { ...stored, state: 'stopping' } : stored);

    try {
      const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

      expect(record.state).toBe('blocked');
      expect(record.operations?.[0]?.scopes).toContain('scope-of-the-run');
      // And the scope is on the disk: the record of the workflow holds the
      // id of the tree of the agent.
      const stored = await loadWorkflow(record.id);
      expect(stored.operations?.[0]?.scopes).toContain('scope-of-the-run');
    } finally {
      store.loadOverride = undefined;
    }
  });

  it('asks the turn again with the same identity when it never reached the model', async () => {
    // The run was interrupted between the intent of the turn and the turn
    // itself: the turn never reached the model, and it may be asked again.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'intent',
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    // The thread of the interrupted run exists: the resume opens it.
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { review });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('completed');
    // The same logical operation has the same identity after the restart.
    expect(resumed.operations?.map((operation) => operation.id)).toEqual([
      `${id}:agent-turn:1:1`,
      `${id}:review:1:1`,
    ]);
    expect(resumed.iterations[0]?.invocationId).toBe(`${id}-i1`);
  });

  it('never asks again a turn that may have changed the worktree', async () => {
    // The run was interrupted after the turn reached the model: the worktree
    // moved, and nobody may ask the turn again.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-interrupted-turn'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    // The worktree moved: the turn may have changed it.
    git.heads[record.worktree.path] = 'head-sha-1';
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'head-sha-1',
    });
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf({ turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }] });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    // The agent was not asked again: the operation stays `unknown`.
    expect(agent.prompts).toHaveLength(0);
    expect(resumed.operations?.[0]?.state).toBe('unknown');
    expect(resumed.iterations[0]?.agentOutcome).toBe('unknown');
    expect(seen).toHaveLength(1);
  });

  it('never opens a new thread behind the back of the user when a turn may have run', async () => {
    // The record lost its thread, but its ledger holds a turn: a resume that
    // opened a new thread would lose the history of the work that was judged
    // already and would run the first task again.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [{ index: 1, startedAt: '2026-01-01T00:00:00.000Z', baseSha: 'base-sha' }];
    record.issue.hash = 'hash-of-the-issue';
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        // The scope is confirmed stopped: the reconciliation passes, and the
        // turn is asked again in a thread that the record does not name.
        scopes: ['scope-of-the-interrupted-turn'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const agent = agentOf({ turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }] });

    await expect(
      resumeWorkflow(id, contextOf(agent, git, worktrees, { scopes: stoppedScopes() })),
    ).rejects.toThrow(/--new-thread/);
    // Nothing of the agent ran: the refusal comes before the thread is opened.
    expect(agent.prompts).toHaveLength(0);
    // The refusal blocks the workflow with a reason a human may lift, and the
    // identifiers of the operations are kept.
    const refused = await loadWorkflow(id);
    expect(refused.state).toBe('blocked');
    expect(refused.blockedStep).toBe('thread');
    expect(refused.blocked).toMatch(/no thread of the agent/);
    // The operation that may have run keeps its identity and its state: it
    // is not reset as if it never ran.
    expect(refused.operations[0]?.id).toBe(`${id}:agent-turn:1:1`);
    expect(refused.operations[0]?.state).not.toBe('intent');
    // A human who says so continues the SAME workflow: no record is rewritten
    // by hand, and the turn that may have run is not repeated as if it never
    // had.
    const resumed = await resumeWorkflow(
      id,
      contextOf(agent, git, worktrees, { allowNewThread: true, scopes: stoppedScopes() }),
    );
    expect(agent.prompts).toHaveLength(1);
    expect(resumed.threadId).toBeTruthy();
    // The first operation keeps its identity, and the retry is a new one.
    expect(resumed.operations.map((operation) => operation.id)).toEqual([
      `${id}:agent-turn:1:1`,
      `${id}:agent-turn:1:2`,
    ]);
    expect(resumed.operations[0]?.state).not.toBe('intent');
  });

  it('does not lift an arbitrary block with --new-thread', async () => {
    // The flag is the key of ONE block: a workflow that was blocked for another
    // reason is not continued by it.
    const id = 'issue-59-known';
    await saveWorkflow({
      ...aRecord(id, 'blocked'),
      blocked: 'the review did not pass',
      blockedStep: 'review',
    });
    const agent = agentOf();
    const resumed = await resumeWorkflow(
      id,
      contextOf(agent, new FakeGit(), new FakeWorktrees(), {
        allowNewThread: true,
        scopes: stoppedScopes(),
      }),
    );
    expect(resumed.state).toBe('blocked');
    expect(agent.prompts).toHaveLength(0);
  });

  it('asks the turn again with a new identity when the worktree did not move', async () => {
    // The turn was interrupted before it changed anything: it is safe to ask
    // again, and the retry is an operation of its own.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-interrupted-turn'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    await agent.start(bindingOf(record), 'the task of the run');
    record.threadId = agent.threads[0]?.threadId;
    await saveWorkflow(record);
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    // The retry is a new operation: the identity of the operation that may
    // have run stays on the disk.
    expect(resumed.operations?.map((operation) => operation.id)).toEqual([
      `${id}:agent-turn:1:1`,
      `${id}:agent-turn:1:2`,
      `${id}:review:1:1`,
    ]);
    expect(resumed.iterations[0]?.invocationId).toBe(`${id}-i1-2`);
    expect(agent.prompts).toHaveLength(1);
  });

  it('reads the review of an interrupted run back instead of running it again', async () => {
    const id = 'issue-59-known';
    const record = aRecord(id, 'awaiting-review');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        headSha: 'head-sha-1',
      },
    ];
    await saveWorkflow(record);

    // The run of the interrupted review is on the disk: the pipeline wrote it
    // before the workflow died.
    const runDir = path.join(getWorkflowDir(id), 'reviews', 'iteration-1');
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    const run: ReviewRun = {
      id: `${id}-iteration-1`,
      target: { cwd: record.worktree.path, base: 'base-sha', issue: 59, local: true },
      context: {
        repoRoot: record.worktree.path,
        repository: 'gazon1/10x-chat',
        baseRef: 'main',
        baseSha: 'base-sha',
        headRef: 'HEAD',
        headSha: 'head-sha-1',
        changedFiles: [],
        trackedFiles: [],
        deletedFiles: [],
        secretFiles: [],
        diff: '',
        diffTruncated: false,
        local: true,
        requirements: {
          repository: 'gazon1/10x-chat',
          number: 59,
          url: '',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          status: 'initial',
          observedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      steps: PASSED_STEPS,
      findings: [],
      decisions: [],
      verdict: 'APPROVE',
      verdictReason: 'the change is correct',
      report: '# The report of the review',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:01:00.000Z',
    };
    await writeFile(path.join(runDir, 'review.json'), JSON.stringify(run), 'utf-8');
    await writeFile(path.join(runDir, 'report.md'), '# The report of the review', 'utf-8');
    await writeFile(
      path.join(runDir, 'binding.json'),
      JSON.stringify({
        version: 1,
        headSha: 'head-sha-1',
        baseSha: 'base-sha',
        requirementsHash: 'hash-of-the-issue',
        backend: 'fake',
        model: '',
      }),
      'utf-8',
    );

    const git = new FakeGit();
    git.heads[record.worktree.path] = 'head-sha-1';
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'head-sha-1',
    });
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('completed');
    // The review ran once: the run of the interrupted review was read back.
    expect(seen).toHaveLength(0);
    expect(resumed.operations?.map((operation) => operation.id)).toEqual([`${id}:review:1:1`]);
  });

  it('stops a workflow that nobody works on', async () => {
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    const stopped = await stopWorkflow(id, ctx);

    expect(stopped.state).toBe('cancelled');
    const stored = await loadWorkflow(id);
    expect(stored.state).toBe('cancelled');
  });

  it('stops the agent of a workflow that another process works on', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const turn = aTurnThatBegins();
    const agent = agentOf({ turns: [{ waits: true }], onTurn: turn.began });
    const ctx = contextOf(agent, git, worktrees);

    // The workflow runs in the background: the process that works on it holds
    // the turn of the agent.
    const running = startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);
    const id = await waitForWorkflow();
    // The stop must land while the agent holds the turn: a stop that lands
    // while the workflow is still starting its agent kills the run of the
    // workflow instead of the turn of the agent.
    await turn.started;

    const stopped = await stopWorkflow(id, ctx);
    await running;

    expect(stopped.state).toBe('cancelled');
    const stored = await loadWorkflow(id);
    expect(stored.state).toBe('cancelled');
    // The agent was stopped: the turn ended and the workflow does not wait
    // for it any more.
    expect(stored.iterations[0]?.agentOutcome).toBe('stopped');
  }, 20_000);

  it('does not claim that the workflow stopped when the agent could not be stopped', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    // The stop of the turn cannot be confirmed: the agent may still work in
    // the worktree.
    const turn = aTurnThatBegins();
    const agent = agentOf({ turns: [{ waits: true, ambiguous: true }], onTurn: turn.began });
    const ctx = contextOf(agent, git, worktrees);

    const running = startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);
    const id = await waitForWorkflow();
    // The stop must land while the agent holds the turn: a stop that lands
    // while the workflow is still starting its agent kills the run of the
    // workflow instead of the turn of the agent.
    await turn.started;

    const stopped = await stopWorkflow(id, ctx);
    await running;

    expect(stopped.state).toBe('blocked');
    expect(stopped.blocked).toMatch(/could not be stopped/);
  }, 20_000);

  it('does not cancel a workflow whose agent may still work in its worktree', async () => {
    // The CLI of the workflow died: nobody works on the workflow any more,
    // and the tree of the agent may be there. The stop asks the launcher
    // about the scope of the run — a scope that is still there is stopped,
    // and a scope that cannot be stopped blocks the workflow instead of
    // claiming a stop that nobody confirmed.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const stopped: string[] = [];
    const scopes: WorkflowScopes = {
      state: async () => 'running',
      stop: async (scopeId: string) => {
        stopped.push(scopeId);
        return 'running';
      },
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    const stoppedRecord = await stopWorkflow(id, ctx);

    // The scope was asked and stopped — and the scope is still there: the
    // workflow is blocked, not cancelled.
    expect(stopped).toEqual(['scope-of-the-agent']);
    expect(stoppedRecord.state).toBe('blocked');
    expect(stoppedRecord.blocked).toMatch(/scope-of-the-agent/);
  });

  it('does not claim that the agent of a workflow whose turn never ended is stopped', async () => {
    // The CLI of the workflow died while the turn of the agent ran, and the
    // turn wrote no scope down: the launcher may have started a command whose
    // scope nobody holds. A stop cannot claim that the agent is stopped — the
    // workflow is blocked, and the launcher is not even asked, because there
    // is no scope to ask about.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const asked: string[] = [];
    const scopes: WorkflowScopes = {
      state: async (scopeId: string) => {
        asked.push(scopeId);
        return 'running';
      },
      stop: async (scopeId: string) => {
        asked.push(scopeId);
        return 'running';
      },
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    const stoppedRecord = await stopWorkflow(id, ctx);

    // The workflow is NOT cancelled: nobody can confirm that the agent is
    // stopped, and a stop that nobody confirmed is not a stop.
    expect(stoppedRecord.state).toBe('blocked');
    expect(stoppedRecord.blocked).toMatch(/no scope down/);
    expect(asked).toEqual([]);
  });

  it('cleans up the scopes of a workflow that became terminal while it was stopped', async () => {
    // Another process finished the workflow between the read of the record and
    // the mark of the stop: the state of the workflow says that it is over,
    // and a terminal state is NOT a proof that the processes of the agent are
    // gone. The tree of the agent is cleaned up all the same.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const stopped: string[] = [];
    const scopes: WorkflowScopes = {
      state: async () => 'running',
      stop: async (scopeId: string) => {
        stopped.push(scopeId);
        return 'stopped';
      },
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    // The first read of the record is the one of the stop, and the second one
    // is the one of the mark of the stop: the workflow is over by then.
    store.loadCalls = 0;
    store.loadOverride = (stored, call) =>
      call === 1 ? stored : { ...stored, state: 'completed' };

    try {
      const stoppedRecord = await stopWorkflow(id, ctx);

      // The scope of the agent was asked and stopped: the workflow was over,
      // and the tree of the agent was cleaned up all the same.
      expect(stopped).toEqual(['scope-of-the-agent']);
      expect(stoppedRecord.state).toBe('completed');
    } finally {
      store.loadOverride = undefined;
    }
  });

  it('cancels a workflow whose agent is confirmed stopped', async () => {
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const scopes: WorkflowScopes = {
      state: async () => 'running',
      stop: async () => 'stopped',
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    const stoppedRecord = await stopWorkflow(id, ctx);

    expect(stoppedRecord.state).toBe('cancelled');
  });

  it('does not cancel a workflow whose scopes cannot be asked', async () => {
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    // The launcher cannot say anything about the scope: nobody can confirm
    // that the agent is stopped.
    const scopes: WorkflowScopes = {
      state: async () => 'unknown',
      stop: async () => 'unknown',
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    const stoppedRecord = await stopWorkflow(id, ctx);

    expect(stoppedRecord.state).toBe('blocked');
    expect(stoppedRecord.blocked).toMatch(/unknown state/);
  });

  it('stops the agent of a workflow that is blocked', async () => {
    // The workflow was blocked because the scope of the agent was in an
    // unknown state: the launcher was not there. The launcher is back, and a
    // stop of a workflow that is over reaches the tree of the agent all the
    // same — a terminal state says nothing about the processes of the agent.
    const id = 'issue-59-known';
    const record = aRecord(id, 'blocked');
    record.blocked =
      'The scope scope-of-the-agent of the agent of the workflow is in an unknown state.';
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const stopped: string[] = [];
    const scopes: WorkflowScopes = {
      state: async () => 'running',
      stop: async (scopeId: string) => {
        stopped.push(scopeId);
        return 'stopped';
      },
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    const stoppedRecord = await stopWorkflow(id, ctx);

    // The scope was stopped, and the proof of it is on the disk: the state of
    // the workflow does not move — it stays blocked, and a human decides.
    expect(stopped).toEqual(['scope-of-the-agent']);
    expect(stoppedRecord.state).toBe('blocked');
    const stored = await loadWorkflow(id);
    expect(stored.operations?.[0]?.stoppedScopes).toEqual(['scope-of-the-agent']);

    // A repeated stop is safe: the scope is confirmed by the record itself,
    // and the launcher is not asked about a session that is over.
    const again = await stopWorkflow(id, ctx);
    expect(again.state).toBe('blocked');
    expect(stopped).toEqual(['scope-of-the-agent']);
    const storedAgain = await loadWorkflow(id);
    expect(storedAgain.operations?.[0]?.stoppedScopes).toEqual(['scope-of-the-agent']);
  });

  it('does not claim that the agent of a blocked workflow is stopped', async () => {
    // The scope is in an unknown state: nobody can confirm that the agent is
    // stopped, and `unknown` is never `stopped`.
    const id = 'issue-59-known';
    const record = aRecord(id, 'blocked');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const stopped: string[] = [];
    const scopes: WorkflowScopes = {
      state: async () => 'unknown',
      stop: async (scopeId: string) => {
        stopped.push(scopeId);
        return 'unknown';
      },
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    const stoppedRecord = await stopWorkflow(id, ctx);

    expect(stopped).toEqual([]);
    expect(stoppedRecord.state).toBe('blocked');
    expect(stoppedRecord.blocked).toMatch(/unknown state/);
    const stored = await loadWorkflow(id);
    expect(stored.operations?.[0]?.stoppedScopes).toBeUndefined();
  });

  it('reaches the scopes of a workflow that is over', async () => {
    // A workflow that completed may still hold a scope that nobody
    // confirmed: the state of the workflow is not a proof that the agent is
    // over, and the stop reaches it all the same.
    const id = 'issue-59-known';
    const record = aRecord(id, 'completed');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'completed',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const stopped: string[] = [];
    const scopes: WorkflowScopes = {
      state: async () => 'running',
      stop: async (scopeId: string) => {
        stopped.push(scopeId);
        return 'stopped';
      },
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    const stoppedRecord = await stopWorkflow(id, ctx);

    expect(stopped).toEqual(['scope-of-the-agent']);
    // The state of a workflow that is over does not move.
    expect(stoppedRecord.state).toBe('completed');
    const stored = await loadWorkflow(id);
    expect(stored.operations?.[0]?.stoppedScopes).toEqual(['scope-of-the-agent']);
  });

  it('does not start a second agent in a worktree that the interrupted turn left dirty', async () => {
    // The head of the worktree did not move, but the worktree is dirty: the
    // turn may have left changes that were never committed. They are not
    // removed, and a second agent does not start in a worktree that may
    // still be worked in.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-interrupted-turn'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    git.residueByPath[record.worktree.path] = ['src/changed.ts'];
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/uncommitted changes/);
    // The changes are not removed by the workflow.
    expect(git.residueByPath[record.worktree.path]).toEqual(['src/changed.ts']);
  });

  it('does not start a second agent when the head of the worktree cannot be read', async () => {
    // The state of the worktree cannot be read: the workflow does not know
    // what the interrupted turn did, and a second agent never starts in a
    // worktree whose state nobody could see.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    await saveWorkflow(record);

    const git = new FakeGit();
    git.revParseError = new Error('the git of the worktree is broken');
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/cannot be read/);
  });

  it('does not start a second agent when the state of the worktree cannot be read', async () => {
    // The status of the worktree cannot be read: an empty answer of the git
    // is not a clean worktree, it is an unknown one.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    await saveWorkflow(record);

    const git = new FakeGit();
    git.residueError = new Error('the git of the worktree cannot answer');
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/cannot be read/);
  });

  it('does not start a second agent when the head of the worktree is empty', async () => {
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    await saveWorkflow(record);

    const git = new FakeGit();
    git.heads[record.worktree?.path ?? ''] = '';
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/empty/);
  });

  it('does not start a second agent in a worktree that holds an ignored file', async () => {
    // The turn left a file that the git ignores: no review reads it, and a
    // retry beside it inherits a state that nobody judged.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    await saveWorkflow(record);

    const git = new FakeGit();
    git.residueByPath[record.worktree?.path ?? ''] = ['!! build/output.js'];
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/ignores/);
    // The file is not removed by the workflow.
    expect(git.residueByPath[record.worktree?.path ?? '']).toEqual(['!! build/output.js']);
  });

  it('does not start a second agent in a worktree that holds an ignored directory', async () => {
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    await saveWorkflow(record);

    const git = new FakeGit();
    git.residueByPath[record.worktree?.path ?? ''] = ['!! node_modules/'];
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/ignores/);
  });

  it('does not start a second agent when the interrupted turn wrote no scope down', async () => {
    // The CLI of the workflow died between the start of the turn and the
    // handoff of the scope: the launcher may have started a command whose
    // scope nobody holds, and the ABSENCE of a scope is not a proof that the
    // agent is stopped. The workflow asks no second turn — it blocks, and it
    // says why.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const asked: string[] = [];
    const scopes: WorkflowScopes = {
      state: async (scopeId: string) => {
        asked.push(scopeId);
        return 'running';
      },
      stop: async (scopeId: string) => {
        asked.push(scopeId);
        return 'running';
      },
    };
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes });

    const resumed = await resumeWorkflow(id, ctx);

    // The second agent did not start, and the launcher was not even asked:
    // there is no scope to ask about, and nobody may treat the absence of one
    // as a proof.
    expect(agent.prompts).toHaveLength(0);
    expect(asked).toEqual([]);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/no scope down/);
  });

  it('does not start a second agent when the interrupted turn is unknown and wrote no scope down', async () => {
    // The turn that was given back is not a turn that is over: it may have
    // reached the model, and nobody can say that the agent of the workflow
    // is stopped. The absence of a scope is not a proof — the launcher may
    // have started a command whose scope nobody holds.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        // The turn is in doubt: nobody can say how far it got, and it wrote
        // no scope down.
        state: 'unknown',
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const asked: string[] = [];
    const scopes: WorkflowScopes = {
      state: async (scopeId: string) => {
        asked.push(scopeId);
        return 'running';
      },
      stop: async (scopeId: string) => {
        asked.push(scopeId);
        return 'running';
      },
    };
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    record.threadId = agent.threads[0]?.threadId;
    await saveWorkflow(record);
    const ctx = contextOf(agent, git, worktrees, { scopes });

    const resumed = await resumeWorkflow(id, ctx);

    // The second agent did not start, and the launcher was not even asked:
    // a turn that may still be running is in doubt, and the doubt is not a
    // proof.
    expect(agent.prompts).toHaveLength(0);
    expect(asked).toEqual([]);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/no scope down/);
  });

  it('asks the agent again when the turn in doubt is proven over', async () => {
    // The runtime confirmed that the turn is over: the proof of it is on the
    // disk, and the absence of a scope is then the absence of a command of
    // the account. The turn may be asked again.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'unknown',
        // The runtime confirmed the end of the turn.
        turnEnded: true,
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    record.threadId = agent.threads[0]?.threadId;
    await saveWorkflow(record);
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(1);
    const turns = (resumed.operations ?? []).filter(
      (operation) => operation.kind === 'agent-turn' && operation.iteration === 1,
    );
    expect(turns.map((operation) => operation.sequence)).toEqual([1, 2]);
  });

  it('asks the launcher about every scope of a turn that is in doubt', async () => {
    // A turn that may still be running holds many scopes: every run of the
    // agent has its own, and the proof of the end of the work of the agent
    // is the proof of EVERY one of them.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'unknown',
        scopes: ['scope-a', 'scope-b'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const asked: string[] = [];
    const scopes: WorkflowScopes = {
      state: async (scopeId: string) => {
        asked.push(scopeId);
        return 'running';
      },
      stop: async (scopeId: string) => {
        asked.push(scopeId);
        return 'stopped';
      },
    };
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    record.threadId = agent.threads[0]?.threadId;
    await saveWorkflow(record);
    const ctx = contextOf(agent, git, worktrees, { scopes });

    const resumed = await resumeWorkflow(id, ctx);

    // BOTH scopes were asked and BOTH were stopped: the proof of one scope
    // is never the proof of another one.
    expect(asked).toEqual(['scope-a', 'scope-a', 'scope-b', 'scope-b']);
    expect(agent.prompts).toHaveLength(1);
    const stored = resumed.operations?.find((operation) => operation.id === `${id}:agent-turn:1:1`);
    expect(stored?.stoppedScopes).toEqual(['scope-a', 'scope-b']);
  });

  it('asks the agent again when the worktree is clean and the head did not move', async () => {
    // The agent is stopped, the head of the worktree did not move and the
    // worktree is clean: the turn may be asked again — as a new operation,
    // with the next sequence.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    record.threadId = agent.threads[0]?.threadId;
    await saveWorkflow(record);
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(1);
    // The retry is a new operation: the identity of the first attempt stays
    // on the disk.
    const turns = (resumed.operations ?? []).filter(
      (operation) => operation.kind === 'agent-turn' && operation.iteration === 1,
    );
    expect(turns.map((operation) => operation.sequence)).toEqual([1, 2]);
  });

  it('does not ask the turn again when it was interrupted in the middle of a command', async () => {
    // The interrupted turn was in the middle of a command: the command was
    // counted as started, and its end was never counted. A command can have
    // an effect outside of the worktree — a push, a call of an API — and the
    // worktree holds no trace of it: the turn is not asked again, and a human
    // decides what the command did.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    record.operations[0]!.command = { started: 1, ended: 0 };
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/middle of a command/);
    // The turn is not asked again: no new operation of the agent is on the
    // disk.
    const turns = resumed.operations.filter(
      (operation) => operation.kind === 'agent-turn' && operation.iteration === 1,
    );
    expect(turns.map((operation) => operation.sequence)).toEqual([1]);
  });

  it('does not review a worktree that holds an ignored file even when the head moved', async () => {
    // The interrupted turn committed its change AND left a file that the git
    // ignores. The change goes to the review — but the review reads the
    // committed state only, and the next agent would start beside a file
    // that nobody judged. The residue is a doubt before the head is read.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    await saveWorkflow(record);

    const git = new FakeGit();
    git.head = 'head-of-the-interrupted-turn';
    git.residueByPath[record.worktree?.path ?? ''] = ['!! build/output.js'];
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    // No review runs beside a residue: the file is not removed either.
    expect(seen).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/ignores/);
    expect(git.residueByPath[record.worktree?.path ?? '']).toEqual(['!! build/output.js']);
  });

  it('does not ask the agent again when the head of the worktree moved', async () => {
    // The interrupted turn committed something: the change goes to the
    // review, and the turn is not asked again.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    await saveWorkflow(record);

    const git = new FakeGit();
    git.head = 'head-of-the-interrupted-turn';
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    // The change of the interrupted turn goes to the review — the turn is
    // not asked again.
    expect(seen).toHaveLength(1);
    expect(seen[0]?.head).toBe('head-of-the-interrupted-turn');
  });

  it('stops the scope of an interrupted turn before it asks the agent again', async () => {
    // The CLI of the workflow died while the agent was working: the scope of
    // its run may be there, and a clean worktree does not prove that the
    // agent is stopped. The scope is asked and stopped BEFORE a second agent
    // starts in the worktree of the workflow.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const order: string[] = [];
    const scopes: WorkflowScopes = {
      state: async () => 'running',
      stop: async (scopeId: string) => {
        order.push(`stopped:${scopeId}`);
        return 'stopped';
      },
    };
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        order.push('turn');
        git.head = 'head-sha-1';
      },
    });
    await agent.start(bindingOf(record), 'the task of the run');
    record.threadId = agent.threads[0]?.threadId;
    await saveWorkflow(record);
    const ctx = contextOf(agent, git, worktrees, { scopes, review });

    const resumed = await resumeWorkflow(id, ctx);

    // The scope of the interrupted turn was stopped before the new turn, and
    // the new turn was asked: the workflow did not wait for a human.
    expect(order[0]).toBe('stopped:scope-of-the-agent');
    expect(order).toContain('turn');
    expect(agent.prompts).toHaveLength(1);
    expect(resumed.state).not.toBe('blocked');
  });

  it('does not start a second agent while the scope of the interrupted turn may be there', async () => {
    // The scope of the interrupted turn cannot be asked: nobody can say that
    // the agent is stopped, and a second agent must not start in a worktree
    // that another agent may still work in.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const scopes: WorkflowScopes = {
      state: async () => 'unknown',
      stop: async () => 'unknown',
    };
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/scope-of-the-agent/);
  });

  it('stops every scope of an operation — one scope is not the proof of another', async () => {
    // One operation holds many scopes: every run of the agent has its own.
    // The stop of the first one is not the proof that the second one is
    // over — every scope is asked and stopped on its own.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-a', 'scope-b'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const stopped: string[] = [];
    const scopes: WorkflowScopes = {
      state: async () => 'running',
      stop: async (scopeId: string) => {
        stopped.push(scopeId);
        return 'stopped';
      },
    };
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    await agent.start(bindingOf(record), 'the task of the run');
    record.threadId = agent.threads[0]?.threadId;
    await saveWorkflow(record);
    const ctx = contextOf(agent, git, worktrees, { scopes, review });

    const resumed = await resumeWorkflow(id, ctx);

    // Both scopes were asked and stopped: the second one was not skipped
    // because the first one was stopped.
    expect(stopped).toEqual(['scope-a', 'scope-b']);
    expect(resumed.state).not.toBe('blocked');
  });

  it('does not start a second agent while a scope of the operation may be there', async () => {
    // One scope of the operation is stopped, the other one cannot be asked:
    // the second scope is asked on its own, and nobody can confirm that the
    // agent is stopped.
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        invocationId: `${id}-i1`,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-a', 'scope-b'],
      },
    ];
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: record.worktree.branch,
      head: 'base-sha',
    });
    const asked: string[] = [];
    const scopes: WorkflowScopes = {
      state: async (scopeId: string) => {
        asked.push(scopeId);
        return scopeId === 'scope-a' ? 'stopped' : 'unknown';
      },
      stop: async () => 'stopped',
    };
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes });

    const resumed = await resumeWorkflow(id, ctx);

    expect(asked).toEqual(['scope-a', 'scope-b']);
    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/scope-b/);
  });

  it('does not start a second agent when the scope of the turn could not be written down', async () => {
    // The scope of a run of the agent is written down while the turn runs: a
    // write that fails leaves a tree of processes that nobody could stop. The
    // turn is refused, the workflow is blocked, and the id of the scope stays
    // on the disk — a stop can still reach the tree of the agent.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    /** The record of the workflow — the store is broken while it is read. */
    let recordOfTheStore: string | undefined;
    const agent = agentOf({
      turns: [
        {
          scope: 'scope-of-the-agent',
          events: [{ kind: 'text', text: 'the work is done' }],
        },
      ],
      onTurn: async () => {
        // The store of the workflow cannot be read or written while the scope
        // is handed over: the record of the workflow is not a file any more,
        // and the store refuses it.
        const file = path.join(await theWorkflowDir(), 'workflow.json');
        recordOfTheStore = await readFile(file, 'utf-8');
        await rm(file, { force: true });
        await mkdir(file);
      },
      afterTurn: async () => {
        const file = path.join(await theWorkflowDir(), 'workflow.json');
        await rm(file, {
          recursive: true,
          force: true,
        });
        await writeFile(file, recordOfTheStore ?? '', { mode: 0o600 });
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/the turn of the agent failed/);
    expect(record.operations?.[0]?.scopes).toEqual(['scope-of-the-agent']);

    // A resume of a blocked workflow asks no new turn: a second agent does
    // not start in a worktree that the tree of the agent may still hold.
    const resumed = await resumeWorkflow(record.id, ctx);
    expect(resumed.state).toBe('blocked');
    expect(agent.prompts).toHaveLength(1);
  });

  it('refuses the handoff of a scope when the workflow is not on the disk', async () => {
    // The record of the workflow is GONE while the scope of the run of the
    // agent is handed over: the write of the scope has nowhere to go. A write
    // that answers without a record on the disk is a write that proves
    // nothing — the handoff fails, the turn is refused, and the workflow is
    // blocked. A scope that nobody holds is a tree of processes that nobody
    // could stop.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [
        {
          scope: 'scope-of-the-agent',
          events: [{ kind: 'text', text: 'the work is done' }],
        },
      ],
      onTurn: async () => {
        // The record of the workflow is not a file any more: the store has no
        // workflow of this id.
        const file = path.join(await theWorkflowDir(), 'workflow.json');
        await rm(file, { force: true });
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    // The handoff failed: the turn is refused and the workflow is blocked.
    expect(record.state).toBe('blocked');
    expect(record.blocked).toMatch(/the turn of the agent failed/);
    expect(record.blocked).toMatch(/not on the disk/);
  });

  it('writes the scope of a run down before the turn of the agent ends', async () => {
    // The scope is handed over while the turn runs — it is not waited for
    // the next event of the graph: a command of the model may run for
    // minutes, and the scope has to be on the disk before it does.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [
        {
          scope: 'scope-of-the-agent',
          events: [{ kind: 'text', text: 'the work is done' }],
        },
      ],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    expect(record.operations?.[0]?.scopes).toEqual(['scope-of-the-agent']);
  });

  it('writes the scopes of the runs of the agent down while the turn runs', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [
        {
          events: [
            { kind: 'scope', id: 'scope-of-the-agent' },
            { kind: 'text', text: 'the work is done' },
          ],
        },
      ],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    // The scope is the unit of the cleanup: it is written down while the
    // turn runs, and its state is the proof that the work of the agent is
    // over.
    expect(record.operations?.[0]?.scopes).toEqual(['scope-of-the-agent']);
    expect(record.operations?.[0]?.stoppedScopes).toEqual(['scope-of-the-agent']);
  });

  it('counts the commands of the agent that run at the same time', async () => {
    // The agent may run SEVERAL commands at once: the ledger holds a number
    // and not a state, and the difference between the commands that started
    // and the commands that ended is the number of the commands that may
    // still be running. A state of one command would be overwritten by the
    // end of another one.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [
        {
          commands: [
            { command: 'the first command', phase: 'intent' },
            { command: 'the second command', phase: 'intent' },
            { command: 'the second command', phase: 'completed' },
          ],
          events: [{ kind: 'text', text: 'the work is done' }],
        },
      ],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    // One command is still running: the ledger says so.
    expect(record.operations?.[0]?.command).toEqual({ started: 2, ended: 1 });
  });

  it('does not ask the turn again when a command of it may still be running', async () => {
    // The interrupted turn ran two commands: one of them ended, and the
    // other one did not. The command that did not end may have had an effect
    // outside of the worktree, and the end of the other one proves nothing
    // about it: the turn is not asked again.
    const id = 'issue-59-known';
    const record = interruptedRecord(id);
    record.operations[0]!.command = { started: 2, ended: 1 };
    await saveWorkflow(record);

    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'base-sha',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/middle of a command/);
  });

  it('does not go to the review when a command of the turn may still be running', async () => {
    // The interrupted turn ran a command that did not end — and the head of
    // the worktree moved: the command committed before it was interrupted.
    // The head that moved is a proof that the turn may have changed the
    // worktree, and it is NOT a proof that the command is over: the command
    // may still be running, it may commit more of the worktree while the
    // review reads it, and its effect outside of the worktree is unknown.
    // The workflow does not go to the review beside a command nobody can
    // account for.
    const id = 'issue-59-moved';
    const record = interruptedRecord(id);
    record.operations[0]!.command = { started: 1, ended: 0 };
    await saveWorkflow(record);

    const git = new FakeGit();
    git.head = 'the-head-of-the-turn';
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree?.path ?? '',
      branch: record.worktree?.branch ?? '',
      head: 'the-head-of-the-turn',
    });
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    await agent.start(bindingOf(record), 'the task of the run');
    const ctx = contextOf(agent, git, worktrees, { scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(agent.prompts).toHaveLength(0);
    expect(resumed.state).toBe('blocked');
    expect(resumed.state).not.toBe('awaiting-review');
    expect(resumed.blocked).toMatch(/middle of a command/);
  });

  it('keeps a command that was killed in the ledger of the turn', async () => {
    // A command that was killed — a timeout, a cancellation — did not end:
    // it may have had its effect outside of the worktree, and nobody can
    // say that it is over. The end of it is not counted, so the ledger keeps
    // it, and the recovery of the workflow blocks instead of asking the turn
    // again.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [
        {
          commands: [{ command: 'the command of the model', phase: 'intent' }],
          events: [{ kind: 'text', text: 'the work is done' }],
        },
      ],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    // The command is in the ledger, and its end is not: the workflow knows
    // that a command may still be running.
    expect(record.operations?.[0]?.command).toEqual({ started: 1, ended: 0 });
  });

  it('does not start a second agent when two processes resume the same workflow', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    let turn = 0;
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        turn += 1;
        git.head = 'head-sha-1';
      },
    });
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const ctx = contextOf(agent, git, worktrees, { review });

    const id = 'issue-59-known';
    const record = aRecord(id, 'issue-loaded');
    await saveWorkflow(record);

    const [first, second] = await Promise.all([resumeWorkflow(id, ctx), resumeWorkflow(id, ctx)]);

    expect(first.state).toBe('completed');
    expect(second.state).toBe('completed');
    // The agent was asked once: the lock of the workflow is held for the run.
    expect(turn).toBe(1);
  });

  /** The workflow that runs in the background — the test waits for its record. */
  async function waitForWorkflow(): Promise<string> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const ids = await listWorkflows();
      for (const id of ids) {
        const record = await loadWorkflow(id);
        if (record.state === 'implementation-running') return id;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('the workflow did not start its agent');
  }

  it('adopts the worktree of a lost answer instead of creating a second one', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    // The worktree of this workflow is already there: the answer of a lost
    // command is not a reason to make a second worktree of the same Issue.
    worktrees.worktrees.push({
      path: worktreePathOf(id),
      branch: branchOf(id),
      head: 'base-sha',
    });
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.worktree?.path).toBe(worktreePathOf(id));
    expect(worktrees.created).toHaveLength(0);
  });

  it('never works in a worktree that resolves to the checkout of the user', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    // The worktree of the workflow resolves to the checkout of the user: a
    // symbolic link to it is not a worktree of its own.
    git.toplevels[worktreePathOf(id)] = '/repo';
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/checkout of the user/);
  });

  it('never works in the main worktree of the repository', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    // The main worktree of the repository is the checkout of the user, and a
    // worktree that resolves to it is that checkout too.
    git.mainWorktrees['/repo'] = worktreePathOf(id);
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/checkout of the user/);
  });

  it('refuses a worktree that belongs to another repository', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    git.commonDirs[worktreePathOf(id)] = '/other/.git';
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/belongs to another repository/);
  });

  it('refuses a worktree that works on another branch', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    git.branches[worktreePathOf(id)] = 'another-branch';
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/works on the branch another-branch/);
  });

  it('refuses a worktree whose branch cannot be read', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    git.branches[worktreePathOf(id)] = '';
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/cannot be read/);
  });

  it('refuses a worktree with changes that are not committed', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    git.dirtyByPath[worktreePathOf(id)] = ['src/workflow/orchestrator.ts'];
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/not committed/);
  });

  it('refuses a worktree that starts at another commit', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    git.heads[worktreePathOf(id)] = 'another-sha';
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/starts at another/);
  });

  it('does not guess which worktree is its own when the repository has two of them', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push(
      { path: worktreePathOf(id, '/one'), branch: branchOf(id), head: 'base-sha' },
      { path: worktreePathOf(id, '/two'), branch: branchOf(id), head: 'base-sha' },
    );
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/does not guess which one is its own/);
  });

  it('never takes over a worktree of another workflow', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    // The worktree of another workflow is on the branch of the Issue: it is
    // not the worktree of this one, and the record of it is not there.
    worktrees.worktrees.push({
      path: worktreePathOf('issue-59-other'),
      branch: branchOf(id),
      head: 'base-sha',
    });
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(
      /does not take the worktree of somebody else/,
    );
  });

  it('never takes over the worktree of a blocked workflow', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    // The workflow of the worktree is blocked: a blocked workflow is not a
    // stopped workflow — nobody can say that its agent is over.
    await saveWorkflow(aRecord('issue-59-other', 'blocked'));
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: worktreePathOf('issue-59-other'),
      branch: branchOf(id),
      head: 'base-sha',
    });
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/is blocked/);
    // The worktree of the blocked workflow is left alone, and no agent is
    // started in it.
    expect(worktrees.removed).toEqual([]);
    expect(worktrees.created).toEqual([]);
  });

  it('never takes over the worktree of a workflow whose agent is not confirmed stopped', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    // The workflow of the worktree is over, but the run of its agent is not
    // confirmed: the scope of it was never stopped, and there is no launcher
    // here that could be asked about it.
    const other = aRecord('issue-59-other', 'completed');
    other.operations = [
      {
        id: 'issue-59-other:agent-turn:1:1',
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'completed',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(other);
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: worktreePathOf('issue-59-other'),
      branch: branchOf(id),
      head: 'base-sha',
    });
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/not confirmed stopped/);
    expect(worktrees.removed).toEqual([]);
    expect(worktrees.created).toEqual([]);
  });

  it('never takes over the worktree of a workflow whose scope is in an unknown state', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const other = aRecord('issue-59-other', 'completed');
    other.operations = [
      {
        id: 'issue-59-other:agent-turn:1:1',
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'completed',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(other);
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: worktreePathOf('issue-59-other'),
      branch: branchOf(id),
      head: 'base-sha',
    });
    const ctx = contextOf(agentOf(), git, worktrees, {
      scopes: {
        state: async () => 'unknown',
        stop: async () => 'unknown',
      },
    });

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/unknown state/);
    expect(worktrees.removed).toEqual([]);
  });

  it('stops the scope of a workflow that is over before it refuses its worktree', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const other = aRecord('issue-59-other', 'completed');
    other.operations = [
      {
        id: 'issue-59-other:agent-turn:1:1',
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'completed',
        scopes: ['scope-of-the-agent'],
      },
    ];
    await saveWorkflow(other);
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: worktreePathOf('issue-59-other'),
      branch: branchOf(id),
      head: 'base-sha',
    });
    const stopped: string[] = [];
    const ctx = contextOf(agentOf(), git, worktrees, {
      scopes: {
        state: async () => 'running',
        stop: async (scope: string) => {
          stopped.push(scope);
          return 'stopped';
        },
      },
    });

    // The worktree of the workflow that is over is NOT taken: the workflow
    // does not remove a worktree on its own accord, and it says how the
    // removal is done by hand.
    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(
      /does not remove a worktree on its own accord/,
    );
    // The scope of the agent of the workflow that is over is stopped and
    // confirmed before its worktree is refused.
    expect(stopped).toEqual(['scope-of-the-agent']);
    // Nothing is removed: the removal is a request of a human.
    expect(worktrees.removed).toEqual([]);
    expect(worktrees.created).toEqual([]);
    expect(worktrees.worktrees.map((entry) => entry.path)).toContain(
      worktreePathOf('issue-59-other'),
    );
  });

  it('never removes a worktree that holds something a removal would take with it', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    await saveWorkflow(aRecord('issue-59-other', 'completed'));
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: worktreePathOf('issue-59-other'),
      branch: branchOf(id),
      head: 'base-sha',
    });
    // The work of the developer is in the worktree: a change that is not
    // committed, a file that is not tracked, a file that the git ignores —
    // the removal of the directory would take all of it away.
    git.residueByPath[worktreePathOf('issue-59-other')] = [
      ' M src/workflow/orchestrator.ts',
      '?? notes.md',
      '!! node_modules/',
    ];
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(
      /does not remove a worktree on its own accord/,
    );
    expect(worktrees.removed).toEqual([]);
    expect(worktrees.created).toEqual([]);
  });

  it('never removes a worktree whose state cannot be read', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    await saveWorkflow(aRecord('issue-59-other', 'completed'));
    const git = new FakeGit();
    git.residueError = new Error('the disk is gone');
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: worktreePathOf('issue-59-other'),
      branch: branchOf(id),
      head: 'base-sha',
    });
    const ctx = contextOf(agentOf(), git, worktrees);

    // The state of the worktree is a doubt, and the doubt is not a reason
    // to remove it: the workflow does not remove a worktree in any case —
    // the removal is a request of a human.
    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(
      /does not remove a worktree on its own accord/,
    );
    expect(worktrees.removed).toEqual([]);
  });

  it('leaves a worktree as it is when the git refuses the removal of it', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    await saveWorkflow(aRecord('issue-59-other', 'completed'));
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: worktreePathOf('issue-59-other'),
      branch: branchOf(id),
      head: 'base-sha',
    });
    // The worktree is left as it is: the workflow does not remove a
    // worktree on its own accord, and it never removes one with a force
    // behind the back of the user.
    worktrees.removeError = new Error(
      'git worktree remove failed: fatal: contains modified or untracked files, use --force to delete it',
    );
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(
      /does not remove a worktree on its own accord/,
    );
    expect(worktrees.removed).toEqual([]);
    expect(worktrees.created).toEqual([]);
    expect(worktrees.worktrees.map((entry) => entry.path)).toContain(
      worktreePathOf('issue-59-other'),
    );
  });

  it('gives a second workflow of an Issue its own branch and the base commit', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const first = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);
    // The first run of the Issue leaves a commit on its own branch.
    git.heads[first.worktree?.path ?? ''] = 'head-of-the-first-run';
    const second = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);

    // The branch belongs to the workflow: the second run of the Issue does
    // not share the branch of the first one, and it does not start at the
    // commit of the first one.
    expect(second.worktree?.branch).toBe(branchOf(second.id));
    expect(second.worktree?.branch).not.toBe(first.worktree?.branch);
    expect(second.worktree?.baseSha).toBe('base-sha');
    expect(worktrees.created[1]?.baseRef).toBe('main');
    // The worktree of the first run is left alone — it is not taken over.
    expect(worktrees.removed).toEqual([]);
    expect(worktrees.worktrees.map((entry) => entry.path)).toContain(first.worktree?.path);
  });

  it('does not continue on a worktree that the git does not have anymore', async () => {
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    await saveWorkflow(record);
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(
      /not a worktree of the repository any more/,
    );
  });

  it('does not continue on a worktree that the git moved to another branch', async () => {
    const id = 'issue-59-known';
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    await saveWorkflow(record);
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    worktrees.worktrees.push({
      path: record.worktree.path,
      branch: 'another-branch',
      head: 'base-sha',
    });
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/is on the branch another-branch/);
  });

  it('refuses to start a second workflow of the same Issue', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'implementation-running'));
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx)).rejects.toThrow(
      /already has a running workflow/,
    );
  });

  it('refuses to guess the base ref', async () => {
    const id = 'issue-59-known';
    await saveWorkflow(aRecord(id, 'issue-loaded'));
    const git = new FakeGit();
    git.baseRefError = new Error('the base ref of the checkout cannot be read');
    const worktrees = new FakeWorktrees();
    const ctx = contextOf(agentOf(), git, worktrees);

    await expect(resumeWorkflow(id, ctx)).rejects.toThrow(/the base ref of the checkout/);
  });

  it('names everything a removal of the worktree would take with it', async () => {
    // The real git of a real checkout: the removal of a worktree is the
    // removal of a directory, and the ignored files go with it.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-lossy-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await writeFile(path.join(repo, '.gitignore'), 'ignored.txt\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');

    // A clean checkout holds nothing that a removal would take with it.
    expect((await nodeWorkflowGit.residue(repo)).verdict).toBe('clean');

    await writeFile(path.join(repo, 'src.txt'), 'two\n', 'utf-8');
    await writeFile(path.join(repo, 'notes.md'), 'notes\n', 'utf-8');
    await writeFile(path.join(repo, 'ignored.txt'), 'ignored\n', 'utf-8');
    const residue = (await nodeWorkflowGit.residue(repo)).entries.join('\n');
    expect(residue).toContain('src.txt');
    expect(residue).toContain('notes.md');
    expect(residue).toContain('ignored.txt');

    // The names are NUL separated: a name with a space or a newline in it is
    // a name and not a line of a text.
    await writeFile(path.join(repo, 'a file with spaces.txt'), 'spaces\n', 'utf-8');
    await writeFile(path.join(repo, 'a file\nwith a newline.txt'), 'newline\n', 'utf-8');
    const names = (await nodeWorkflowGit.residue(repo)).entries;
    expect(names).toContain('?? a file with spaces.txt');
    expect(names).toContain('?? a file\nwith a newline.txt');
  });

  it('reviews the change of the worktree with the real pipeline of the repository', async () => {
    // The real integration: the worktree is a worktree of the git of the
    // checkout, the review is the pipeline of the repository, and it reads the
    // diff of a commit that was never pushed.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-review-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await gitIn(repo, 'remote', 'add', 'origin', 'https://github.com/gazon1/10x-chat.git');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const baseSha = await gitIn(repo, 'rev-parse', 'HEAD');

    // The `gh` CLI of the PATH answers with the Issue: the workflow and the
    // pipeline read the same requirements.
    const bin = path.join(dir, 'bin');
    await mkdir(bin, { recursive: true });
    const issueFile = path.join(dir, 'issue.json');
    await writeFile(
      issueFile,
      JSON.stringify({
        number: 59,
        url: 'https://github.com/gazon1/10x-chat/issues/59',
        title: 'The issue of the workflow',
        body: 'The body of the issue.',
      }),
      'utf-8',
    );
    const gh = path.join(bin, 'gh');
    await writeFile(
      gh,
      `#!/bin/sh\ncase "$1 $2" in\n"auth status") exit 0;;\n"issue view") cat "${issueFile}";;\nesac\n`,
      'utf-8',
    );
    await chmod(gh, 0o755);
    const pathBefore = process.env.PATH;
    process.env.PATH = `${bin}:${pathBefore ?? ''}`;

    try {
      const { backend, prompts } = recordingBackend();
      // The agent of the workflow commits its change in the worktree.
      const agent = committingAgent();
      const ctx = createWorkflowContext({
        agent,
        backend,
        cwd: repo,
        git: nodeWorkflowGit,
        now: () => new Date(Date.UTC(2026, 0, 1)),
        waitTimeoutMs: 30_000,
      });

      const record = await startWorkflow({ issue: 59, backend, baseRef: 'main' }, ctx);

      expect(record.state).toBe('completed');
      // The worktree is a worktree of the git of the repository, and it lives
      // under the root of the worktrees.
      expect(record.worktree?.path.startsWith(workspace)).toBe(true);
      // The review compared the exact commits of the worktree.
      const headSha = await gitIn(record.worktree?.path ?? '', 'rev-parse', 'HEAD');
      expect(record.iterations[0]?.review?.baseSha).toBe(baseSha);
      expect(record.iterations[0]?.review?.headSha).toBe(headSha);
      // The reviewers got the diff of the commit that was never pushed.
      expect(prompts[0]).toContain('+two');
      // The run of the review is written next to the record of the workflow:
      // it carries the diff of the change that was never pushed.
      const run = JSON.parse(
        await readFile(
          path.join(getWorkflowDir(record.id), 'reviews', 'iteration-1', 'review.json'),
          'utf-8',
        ),
      ) as {
        context: { diff: string; changedFiles: string[]; baseSha: string };
        steps: { id: string; status: string; conversationId?: string }[];
      };
      expect(run.context.changedFiles).toContain('src.txt');
      expect(run.context.diff).toContain('+two');
      expect(run.context.baseSha).toBe(baseSha);
      // The stages of the run answered in conversations of their own.
      const answered = run.steps.filter((step) => step.conversationId !== undefined);
      const conversations = answered.map((step) => step.conversationId);
      expect(new Set(conversations).size).toBe(conversations.length);
      const isolation = run.steps.find((step) => step.id === 'check-isolation');
      expect(isolation?.status).toBe('passed');
    } finally {
      process.env.PATH = pathBefore;
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * The coding agent of the real integration — it commits the change in the
   * worktree of the run, like an agent that works in it.
   */
  function committingAgent(): CodingAgent {
    const session = (binding: CodingAgentBinding): CodingAgentSession => ({
      threadId: binding.workflowId,
      binding,
      async *run(turn) {
        await writeFile(path.join(binding.worktree, 'src.txt'), 'one\ntwo\n', 'utf-8');
        await gitIn(binding.worktree, 'add', '.');
        await gitIn(binding.worktree, 'commit', '-m', 'second');
        yield { kind: 'text', text: 'the change is committed' };
        return {
          kind: 'completed',
          invocationId: turn.invocationId,
          threadId: binding.workflowId,
          submission: 'submitted',
        };
      },
      outcome: () => undefined,
      cancel: async () => 'stopped',
    });
    return {
      start: async (binding) => session(binding),
      resume: async (_threadId, binding) => session(binding),
      close: async () => {},
    };
  }

  it('writes the report of the workflow with its thread and its operations', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);
    const report = renderWorkflowReport(record);

    expect(report).toContain(`- Thread: ${record.threadId}`);
    expect(report).toContain(`- ${record.id}:agent-turn:1:1`);
    expect(report).toContain('- Worktree: ');
    expect(report).not.toMatch(/Orca/);
  });

  it('keeps the history of the workflow', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });

    const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);
    const events = await readEvents(record.id);

    expect(events.map((event) => event.state)).toEqual([
      'created',
      'issue-loaded',
      'worktree-created',
      'implementation-running',
      'awaiting-review',
      'review-running',
      'completed',
    ]);
    expect(isTerminal(record.state)).toBe(true);
  });

  it('does not stop the workflow when the history cannot be written', async () => {
    // The history is diagnostic: the record is the source of truth, and a
    // failure of the history is a lost diagnostic, never a failed transition.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const { review } = fakeReview(git, [{ verdict: 'APPROVE', reason: 'the change is correct' }]);
    const agent = agentOf({
      turns: [{ events: [{ kind: 'text', text: 'the work is done' }] }],
      onTurn: () => {
        git.head = 'head-sha-1';
      },
    });
    const ctx = contextOf(agent, git, worktrees, { review });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    store.eventsFail = true;
    try {
      const record = await startWorkflow({ issue: 59, backend: createFakeBackend() }, ctx);
      // The workflow completed although not one event could be written.
      expect(record.state).toBe('completed');
      // It said so, instead of hiding the lost history.
      expect(errors).toHaveBeenCalled();
      expect(String(errors.mock.calls[0]?.[0])).toMatch(
        /history of the workflow .* could not be written/,
      );
    } finally {
      store.eventsFail = false;
      errors.mockRestore();
    }
  });

  /**
   * The record of a workflow whose turn ended and whose process died before
   * the workflow could move on.
   *
   * The outcome of the turn is on the disk, and the state of the workflow is
   * not: the recovery reads the outcome of the turn and says what happens
   * next. A turn that is over is not a turn that succeeded.
   */
  function crashedAfterTurn(
    id: string,
    outcome: 'succeeded' | 'failed' | 'stopped' | 'unknown',
    options: { turnEnded?: boolean; scopes?: string[] } = {},
  ): WorkflowRecord {
    const record = aRecord(id, 'implementation-running');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        headSha: 'head-sha-1',
        agentOutcome: outcome,
      },
    ];
    record.operations = [
      {
        id: `${id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'completed',
        ...(options.turnEnded !== undefined ? { turnEnded: options.turnEnded } : {}),
        ...(options.scopes ? { scopes: options.scopes } : {}),
        ...(outcome === 'failed' ? { detail: 'the tests do not run' } : {}),
      },
    ];
    return record;
  }

  /**
   * The record of a workflow whose review may have reached the backend.
   *
   * The operation of the review is `started`: the request left the workflow,
   * and the process died before the result was written down. Nothing on the
   * disk says what the backend answered.
   */
  function crashedAfterReview(id: string): WorkflowRecord {
    const record = aRecord(id, 'awaiting-review');
    record.worktree = {
      path: worktreePathOf(id),
      branch: branchOf(id),
      baseRef: 'main',
      baseSha: 'base-sha',
    };
    record.iterations = [
      {
        index: 1,
        startedAt: '2026-01-01T00:00:00.000Z',
        baseSha: 'base-sha',
        headSha: 'head-sha-1',
      },
    ];
    record.operations = [
      {
        id: `${id}:review:1:1`,
        kind: 'review',
        iteration: 1,
        sequence: 1,
        state: 'started',
        submission: 'submitted',
      },
    ];
    return record;
  }

  /** A workflow that was blocked at the review of the change. */
  function blockedAfterReview(id: string): WorkflowRecord {
    const record = crashedAfterReview(id);
    record.state = 'blocked';
    record.blocked = `The review of the iteration 1 may have reached the backend — the operation ${id}:review:1:1 is 'started' and its result is not on the disk.`;
    record.blockedStep = 'review';
    return record;
  }

  /** The git and the worktrees of a workflow whose head moved. */
  function gitOf(record: WorkflowRecord): { git: FakeGit; worktrees: FakeWorktrees } {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const worktree = record.worktree;
    if (!worktree) throw new Error('The record of the test has no worktree.');
    git.heads[worktree.path] = 'head-sha-1';
    git.head = 'head-sha-1';
    worktrees.worktrees.push({
      path: worktree.path,
      branch: worktree.branch,
      head: 'head-sha-1',
    });
    return { git, worktrees };
  }

  /**
   * The artifacts of a run of a review — the files of one attempt.
   *
   * The attempt has its own directory: the first attempt of an iteration has
   * the directory of the iteration, and every attempt after it has a directory
   * of its own below it.
   */
  async function artifactsOf(
    id: string,
    iteration: number,
    sequence: number,
    options: {
      /** The report of the run is missing — the run was interrupted. */
      report?: boolean;
      /** The binding of the run — the binding of the attempt by default. */
      binding?: Record<string, unknown>;
    } = {},
  ): Promise<string> {
    const base = path.join(getWorkflowDir(id), 'reviews', `iteration-${iteration}`);
    const dir = sequence <= 1 ? base : path.join(base, `operation-${sequence}`);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const run = {
      id: `${id}-iteration-${iteration}`,
      target: { cwd: worktreePathOf(id), base: 'base-sha', issue: 59, local: true },
      context: {
        repoRoot: worktreePathOf(id),
        repository: 'gazon1/10x-chat',
        baseRef: 'main',
        baseSha: 'base-sha',
        headRef: 'HEAD',
        headSha: 'head-sha-1',
        changedFiles: [],
        trackedFiles: [],
        deletedFiles: [],
        secretFiles: [],
        diff: '',
        diffTruncated: false,
        local: true,
        requirements: {
          repository: 'gazon1/10x-chat',
          number: 59,
          url: '',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          status: 'initial',
          observedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      steps: PASSED_STEPS,
      findings: [],
      decisions: [],
      verdict: 'APPROVE',
      verdictReason: 'the change is correct',
      report: '# The report of the review',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:01:00.000Z',
    };
    await writeFile(path.join(dir, 'review.json'), JSON.stringify(run), 'utf-8');
    if (options.report !== false) {
      await writeFile(path.join(dir, 'report.md'), '# The report of the review', 'utf-8');
    }
    const binding = options.binding ?? {
      version: 2,
      operationId: `${id}:review:${iteration}:${sequence}`,
      headSha: 'head-sha-1',
      baseSha: 'base-sha',
      requirementsHash: 'hash-of-the-issue',
      backend: 'fake',
      model: '',
    };
    await writeFile(path.join(dir, 'binding.json'), JSON.stringify(binding), 'utf-8');
    return dir;
  }

  it('does not review a turn that failed before the process of the workflow died', async () => {
    // The turn is over and it failed: the change is not a change to review,
    // and the workflow says why.
    const id = 'issue-59-known';
    const record = crashedAfterTurn(id, 'failed', { turnEnded: false });
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/failed — the tests do not run/);
    expect(seen).toHaveLength(0);
    expect(agent.prompts).toHaveLength(0);
  });

  it('does not review a turn that was stopped before the process of the workflow died', async () => {
    // A stopped turn is not a change to review either: the stop of the
    // workflow owns the outcome of a turn that was stopped in it.
    const id = 'issue-59-known';
    const record = crashedAfterTurn(id, 'stopped', { turnEnded: true });
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/was stopped/);
    expect(seen).toHaveLength(0);
    expect(agent.prompts).toHaveLength(0);
  });

  it('reviews a turn that succeeded before the process of the workflow died', async () => {
    // The other side of the same door: a turn that succeeded is a change to
    // review, and the review reads the commit the agent left behind.
    const id = 'issue-59-known';
    const record = crashedAfterTurn(id, 'succeeded', { turnEnded: true });
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('completed');
    expect(seen).toHaveLength(1);
  });

  it('does not take a turn that is over for a turn that is stopped', async () => {
    // The operation is `completed` and nobody proved that the tree of the
    // agent is gone: the state of the operation is not the proof, and the
    // workflow does not start a second agent in the worktree.
    const id = 'issue-59-known';
    const record = crashedAfterTurn(id, 'unknown', { turnEnded: false });
    // A record of another version: the outcome of the turn was not written
    // down at all.
    record.iterations[0]!.agentOutcome = undefined;
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/may still be running and wrote no scope down/);
    expect(agent.prompts).toHaveLength(0);
    expect(seen).toHaveLength(0);
  });

  it('does not run the review again when the review may have reached the backend', async () => {
    // The request of the review left the workflow, and the result is not on
    // the disk: nobody can say what the backend answered, and a second review
    // would ask it twice.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/may have reached the backend/);
    expect(seen).toHaveLength(0);
  });

  it('does not run the review again when the run of the review is damaged', async () => {
    // The run of the review is on the disk, and it is not a run: a file that
    // cannot be read is not an absence, and it is not a reason to ask again.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    await saveWorkflow(record);

    const runDir = path.join(getWorkflowDir(id), 'reviews', 'iteration-1');
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(runDir, 'review.json'), '{ not json at all', 'utf-8');

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/not valid JSON/);
    expect(seen).toHaveLength(0);
  });

  it('does not run the review again when the binding of the run cannot be read', async () => {
    // The binding ties the run to this review: a binding that cannot be read
    // is not a binding, and the review is not asked again behind the back of
    // the user.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    await saveWorkflow(record);

    const runDir = path.join(getWorkflowDir(id), 'reviews', 'iteration-1');
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(runDir, 'review.json'),
      JSON.stringify({ steps: [], verdict: 'APPROVE' }),
      'utf-8',
    );
    await writeFile(path.join(runDir, 'report.md'), '# The report of the review', 'utf-8');
    const binding = path.join(runDir, 'binding.json');
    await writeFile(
      binding,
      JSON.stringify({
        version: 1,
        headSha: 'head-sha-1',
        baseSha: 'base-sha',
        requirementsHash: 'hash-of-the-issue',
        backend: 'fake',
        model: '',
      }),
      'utf-8',
    );
    await chmod(binding, 0o000);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(seen).toHaveLength(0);
    await chmod(binding, 0o600);
  });

  it('runs a new review when the user allows one', async () => {
    // The new review is an operation of its own: the attempt that may have
    // reached the backend keeps its identity on the disk.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, {
      review,
      scopes: stoppedScopes(),
      allowNewReview: true,
    });

    const resumed = await resumeWorkflow(id, ctx);

    expect(seen).toHaveLength(1);
    expect(resumed.operations?.map((operation) => operation.id)).toEqual([
      `${id}:review:1:1`,
      `${id}:review:1:2`,
    ]);
    expect(resumed.state).toBe('completed');
  });

  it('asks the review again with the same identity when the request never left', async () => {
    // The intent of the review is on the disk and the request never left:
    // the review may be asked again — with the same identity and in the same
    // directory of the attempt.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    record.operations![0]!.state = 'intent';
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.runId).toBe(`${id}:review:1:1`);
    expect(resumed.operations?.map((operation) => operation.id)).toEqual([`${id}:review:1:1`]);
    expect(resumed.state).toBe('completed');
  });

  it('does not run the review again when the request left and no result is on the disk', async () => {
    // The request of the review left the workflow: nobody can say what the
    // backend answered, and the artifacts of the attempt are not there.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(seen).toHaveLength(0);
    // No new attempt: a new attempt is the explicit wish of the user.
    expect(resumed.operations?.map((operation) => operation.id)).toEqual([`${id}:review:1:1`]);
  });

  it('does not run the review again when the report of the run is not on the disk', async () => {
    // The run of the review is on the disk and its report is not: the run was
    // interrupted between the two writes, and nobody may say what it judged.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    await saveWorkflow(record);
    await artifactsOf(id, 1, 1, { report: false });

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(resumed.blocked).toMatch(/report of the review is not on the disk/);
    expect(seen).toHaveLength(0);
  });

  it('reads the run of an interrupted attempt back and keeps its artifacts', async () => {
    // The run of the attempt is complete on the disk: the workflow died
    // before it wrote the state of the operation down. The run is the result
    // of THAT attempt, and its artifacts are not touched.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    await saveWorkflow(record);
    const dir = await artifactsOf(id, 1, 1);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('completed');
    expect(seen).toHaveLength(0);
    expect(resumed.operations?.map((operation) => operation.state)).toEqual(['completed']);
    // The artifacts of the attempt are the ones of that attempt.
    const binding = JSON.parse(await readFile(path.join(dir, 'binding.json'), 'utf-8')) as {
      operationId: string;
    };
    expect(binding.operationId).toBe(`${id}:review:1:1`);
  });

  it('gives a new review its own identity, its own directory and its own session', async () => {
    // The user allows a new review: the attempt that may have run keeps its
    // artifacts, and the new attempt is an operation of its own — with the
    // identity of that operation and a directory of its own.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    await saveWorkflow(record);
    const firstDir = await artifactsOf(id, 1, 1);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, {
      review,
      scopes: stoppedScopes(),
      allowNewReview: true,
    });

    const resumed = await resumeWorkflow(id, ctx);

    expect(seen).toHaveLength(1);
    // The identity of the new attempt is the identity of its operation.
    expect(seen[0]!.runId).toBe(`${id}:review:1:2`);
    // The directory of the new attempt is its own.
    expect(seen[0]!.runDir).not.toBe(firstDir);
    expect(seen[0]!.runDir).toBe(path.join(firstDir, 'operation-2'));
    // The binding of the new attempt names the new attempt.
    const binding = JSON.parse(
      await readFile(path.join(seen[0]!.runDir, 'binding.json'), 'utf-8'),
    ) as { operationId: string };
    expect(binding.operationId).toBe(`${id}:review:1:2`);
    // The artifacts of the attempt before are untouched.
    const first = JSON.parse(await readFile(path.join(firstDir, 'binding.json'), 'utf-8')) as {
      operationId: string;
    };
    expect(first.operationId).toBe(`${id}:review:1:1`);
    expect(resumed.operations?.map((operation) => operation.id)).toEqual([
      `${id}:review:1:1`,
      `${id}:review:1:2`,
    ]);
  });

  it('does not return the result of the attempt before a new one', async () => {
    // The run of the attempt before is on the disk and it is a run — but the
    // user asked for a new review: the new attempt has a verdict of its own,
    // and the result of the attempt before is not returned as its own.
    const id = 'issue-59-known';
    const record = crashedAfterReview(id);
    await saveWorkflow(record);
    await artifactsOf(id, 1, 1, {
      binding: {
        version: 2,
        operationId: `${id}:review:1:1`,
        headSha: 'head-sha-1',
        baseSha: 'base-sha',
        requirementsHash: 'hash-of-the-issue',
        backend: 'fake',
        model: '',
      },
    });

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'REQUEST CHANGES', reason: 'the change is not correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, {
      review,
      scopes: stoppedScopes(),
      allowNewReview: true,
    });

    const resumed = await resumeWorkflow(id, ctx);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.runId).toBe(`${id}:review:1:2`);
    expect(resumed.iterations[0]?.review?.verdict).toBe('REQUEST CHANGES');
  });

  it('continues a blocked workflow at the review when the user allows a new one', async () => {
    // The workflow was blocked at the review: a review that may have reached
    // the backend was never answered. The user allows a new one: the workflow
    // continues at the review, and the new attempt is an operation of its own.
    const id = 'issue-59-known';
    const record = blockedAfterReview(id);
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, {
      review,
      scopes: stoppedScopes(),
      allowNewReview: true,
    });

    const resumed = await resumeWorkflow(id, ctx);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.runId).toBe(`${id}:review:1:2`);
    expect(resumed.state).toBe('completed');
    expect(resumed.blocked).toBeUndefined();
  });

  it('leaves a blocked workflow blocked when the user allows nothing', async () => {
    // A blocked workflow is over: without the explicit wish of the user it is
    // not continued, and the backend is not asked again.
    const id = 'issue-59-known';
    const record = blockedAfterReview(id);
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, { review, scopes: stoppedScopes() });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(seen).toHaveLength(0);
  });

  it('leaves a workflow blocked at another step blocked even with a new review', async () => {
    // The workflow was blocked at another step: a new review of the change
    // does not touch it. Only the review of the change may be asked again.
    const id = 'issue-59-known';
    const record = blockedAfterReview(id);
    record.blocked = 'The worktree is not clean — the review reads the committed state only.';
    record.blockedStep = undefined;
    await saveWorkflow(record);

    const { git, worktrees } = gitOf(record);
    const { review, seen } = fakeReview(git, [
      { verdict: 'APPROVE', reason: 'the change is correct' },
    ]);
    const agent = agentOf();
    const ctx = contextOf(agent, git, worktrees, {
      review,
      scopes: stoppedScopes(),
      allowNewReview: true,
    });

    const resumed = await resumeWorkflow(id, ctx);

    expect(resumed.state).toBe('blocked');
    expect(seen).toHaveLength(0);
  });

  it('names a worktree whose path holds a newline', async () => {
    // The real git of a real checkout: the listing of the worktrees is NUL
    // separated, and a path with a newline in it is a path and not a line of
    // a text.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'a worktree\nwith a newline');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    const listed = await nodeWorkflowWorktrees.list(repo);

    expect(listed.map((entry) => entry.path)).toContain(worktree);
    expect(listed.find((entry) => entry.path === worktree)?.branch).toBe('the-branch');
  });

  it('does not remove a worktree that holds an ignored file', async () => {
    // The build of the project is in the worktree and the git ignores it:
    // the git removes such a worktree without asking, and the workflow does
    // not throw the work of the developer away — the state of the worktree
    // is read in the moment of the removal, and a worktree that holds
    // something is not removed.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await writeFile(path.join(repo, '.gitignore'), 'build/\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    await mkdir(path.join(worktree, 'build'), { recursive: true });
    await writeFile(path.join(worktree, 'build', 'out.txt'), 'two\n', 'utf-8');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /holds something that a removal would take with it/,
    );

    // The file of the developer is still there, and so is the worktree.
    expect(await readFile(path.join(worktree, 'build', 'out.txt'), 'utf-8')).toBe('two\n');
    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it('does not remove a worktree that holds an untracked file', async () => {
    // The state of the worktree is read in the moment of the removal: a file
    // that is not tracked is something that the removal would take with it,
    // so the worktree is not removed and the file stays.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    await writeFile(path.join(worktree, 'notes.md'), 'mine\n', 'utf-8');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /holds something that a removal would take with it/,
    );

    expect(await readFile(path.join(worktree, 'notes.md'), 'utf-8')).toBe('mine\n');
    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it('leaves a worktree as it is when the git refuses the removal of it', async () => {
    // The git refuses the removal of a worktree that is locked: the removal
    // is not forced, so the refusal is the end of the removal — the worktree
    // stays as it is and the reason is reported.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    await gitIn(repo, 'worktree', 'lock', worktree);

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /was not removed — the git refused it/,
    );

    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it('removes a worktree that holds nothing', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    await nodeWorkflowWorktrees.remove(repo, worktree);

    await expect(stat(worktree)).rejects.toThrow();
    // The git does not hold the worktree any more: the directory is gone
    // and the registration of it is gone with it.
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).not.toContain(worktree);
  });

  it('does not remove a worktree whose git cannot say what is tracked in it', async () => {
    // The git of the worktree is broken: it cannot read its own index. An
    // error of the git is NOT an empty list of tracked files — the state of
    // the worktree is not known then, and nothing is removed on the word of
    // a git that could not answer.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    const restore = await gitThatCannotListTheTrackedFiles();
    try {
      await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
        /the tracked files of it could not be read/,
      );
    } finally {
      restore();
    }

    // The worktree was moved aside, and it is kept WHOLE: the files of the
    // developer and the pointer of the git are there.
    const names = await readdir(dir);
    const quarantine = names.find((name) => name.startsWith('.quarantine-'));
    expect(quarantine).toBeDefined();
    const kept = path.join(dir, quarantine ?? '');
    expect(await readFile(path.join(kept, 'src.txt'), 'utf-8')).toBe('one\n');
    expect((await stat(path.join(kept, '.git'))).isFile()).toBe(true);
    // The registration of the worktree is kept too: the worktree can be put
    // back by hand, and the removal can be tried again.
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).toContain(worktree);
    // And the worktree is whole: it is put back, and the git reads it.
    await rename(kept, worktree);
    expect(await gitIn(worktree, 'status', '--porcelain')).toBe('');
    expect(await readFile(path.join(worktree, 'src.txt'), 'utf-8')).toBe('one\n');
  });

  it('refuses to remove the checkout of the repository', async () => {
    // The checkout of the repository is not a worktree that may be removed:
    // it is the repository itself, and the removal of it would take the
    // files of the developer with it.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');

    await expect(nodeWorkflowWorktrees.remove(repo, repo)).rejects.toThrow(
      /is the checkout of the repository/,
    );

    // The checkout of the developer is still there.
    expect(await readFile(path.join(repo, 'src.txt'), 'utf-8')).toBe('one\n');
  });

  it('refuses to remove a path that is not a worktree of the repository', async () => {
    // A checkout of another repository is not a worktree of this one, and
    // the removal of it would take the files of another repository with it.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    const other = path.join(dir, 'other');
    await mkdir(repo, { recursive: true });
    await mkdir(other, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    await gitIn(other, 'init', '--initial-branch=main');
    await writeFile(path.join(other, 'notes.txt'), 'the notes\n', 'utf-8');
    await gitIn(other, 'add', '.');
    await gitIn(other, 'commit', '-m', 'first');

    await expect(nodeWorkflowWorktrees.remove(repo, other)).rejects.toThrow(
      /is not a worktree of the repository/,
    );

    // The checkout of the other repository is still there, with its file.
    expect(await readFile(path.join(other, 'notes.txt'), 'utf-8')).toBe('the notes\n');
  });

  it('refuses to remove a worktree whose path was replaced by a symbolic link', async () => {
    // A link is not the worktree: the git commands of the removal run in the
    // directory the link names, and the checkout of the developer is a
    // directory like any other. The refusal is the end of the removal —
    // nothing of the checkout of the developer is touched.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    // The worktree is gone and a link to the checkout of the developer takes
    // its place: the registration of the git still names the path.
    await rm(worktree, { recursive: true, force: true });
    await symlink(repo, worktree);

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /is a symbolic link/,
    );

    // The checkout of the developer is whole: the file is there and the git
    // of it still knows its own tracked files.
    expect(await readFile(path.join(repo, 'src.txt'), 'utf-8')).toBe('one\n');
    expect(await gitIn(repo, 'status', '--porcelain')).toBe('');
  });

  it('removes a worktree whose path is relative to the working directory', async () => {
    // The files of the disk are read against the working directory of the
    // process, and the git reads its arguments against the repository: a
    // relative path names two places, and the removal must name one.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    const before = process.cwd();
    try {
      process.chdir(dir);
      await nodeWorkflowWorktrees.remove(repo, 'the-worktree');
    } finally {
      process.chdir(before);
    }

    await expect(stat(worktree)).rejects.toThrow();
    // The git does not hold the worktree any more.
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).not.toContain(worktree);
  });

  it('leaves a locked worktree as it is even when the lock has a reason', async () => {
    // The reason of the lock is a part of the field of the listing: a worktree
    // that is locked with a reason is a worktree that is locked.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    await gitIn(repo, 'worktree', 'lock', '--reason', 'the work of the developer', worktree);

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /was not removed — the git refused it/,
    );

    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it('removes the registration of a worktree whose directory is gone', async () => {
    // The developer removed the directory of the worktree by hand: there is
    // nothing in it to take with it, and the removal only cleans the
    // registration of the git — it is not a doubt and not a refusal.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    await rm(worktree, { recursive: true, force: true });

    await nodeWorkflowWorktrees.remove(repo, worktree);

    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).not.toContain(worktree);
  });

  it('keeps the file that appeared between the check of the state and the removal', async () => {
    // The race the review names: the file appears after the state of the
    // worktree was read and before the worktree is removed. The git deletes
    // a worktree that holds a file it ignores — even without a force — so
    // the removal has to be done by the workflow, and it may not delete a
    // file the git does not know.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await writeFile(path.join(repo, '.gitignore'), 'build/\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    const restore = await gitThatCreatesAfterTheStatus(
      path.join('build', 'out.txt'),
      'the build of the developer\n',
    );
    let failure: unknown;
    try {
      await nodeWorkflowWorktrees.remove(repo, worktree);
    } catch (error: unknown) {
      failure = error;
    } finally {
      restore();
    }

    // The removal is refused, and the path of the files that are kept is
    // in the message.
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toMatch(/was not removed/);
    const quarantine = /moved aside to (.+?), and /.exec(message)?.[1] ?? '';
    expect(quarantine).not.toBe('');
    // The name of what is kept is in the message too.
    expect(message).toMatch(/what is in it \(.*build.*\) is kept there/);
    // The file of the developer is still there, with its content.
    expect(await readFile(path.join(quarantine, 'build', 'out.txt'), 'utf-8')).toBe(
      'the build of the developer\n',
    );
    // The worktree itself is gone from the disk, and the git does not hold
    // the branch of it any more: the workflow is not blocked by a directory
    // of its own.
    await expect(stat(worktree)).rejects.toThrow();
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).not.toContain(worktree);
  });

  it('keeps the file that appeared between the check of the state and the removal, tracked', async () => {
    // The same race, and the file is a tracked one: the git refuses to
    // remove a file that was changed, and the change is the work of the
    // developer — it is not thrown away.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    const restore = await gitThatCreatesAfterTheStatus('src.txt', 'the change of the developer\n');
    let failure: unknown;
    try {
      await nodeWorkflowWorktrees.remove(repo, worktree);
    } catch (error: unknown) {
      failure = error;
    } finally {
      restore();
    }

    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toMatch(/was not removed/);
    const quarantine = /moved aside to (.+?), and /.exec(message)?.[1] ?? '';
    expect(quarantine).not.toBe('');
    // The name of what is kept is in the message too.
    expect(message).toMatch(/what is in it \( ?M src\.txt\) is kept there/);
    // The change of the developer is still there: NOTHING is put back — a
    // restore would overwrite a file that appeared while the removal ran,
    // and the work of the developer is not worth that.
    expect(await readFile(path.join(quarantine, 'src.txt'), 'utf-8')).toBe(
      'the change of the developer\n',
    );
  });

  it('keeps the file that appeared after the tracked files were removed', async () => {
    // The last window of the removal: the tracked files are gone, and a file
    // appears at the path of one of them. A restore of the tracked files
    // would overwrite it — the git does that with `reset --hard` — and the
    // work of the developer is not worth that. Nothing is restored here.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    const restore = await gitThatCreatesAfterTheRm('src.txt', 'the new file of the developer\n');
    let failure: unknown;
    try {
      await nodeWorkflowWorktrees.remove(repo, worktree);
    } catch (error: unknown) {
      failure = error;
    } finally {
      restore();
    }

    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toMatch(/was not removed/);
    const quarantine = /moved aside to (.+?), and /.exec(message)?.[1] ?? '';
    expect(quarantine).not.toBe('');
    // The bytes of the file of the developer are untouched: nothing is put
    // back over them.
    expect(await readFile(path.join(quarantine, 'src.txt'), 'utf-8')).toBe(
      'the new file of the developer\n',
    );
  });

  it('keeps the pointer of the git when the git refuses to drop the registration', async () => {
    // The registration of the worktree and the pointer of the git are one
    // state: a git that keeps the registration keeps the pointer too, and
    // the state of it can be repaired by hand (`git worktree repair`).
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    const restore = await gitThatRefusesToRemoveAWorktree();
    let failure: unknown;
    try {
      await nodeWorkflowWorktrees.remove(repo, worktree);
    } catch (error: unknown) {
      failure = error;
    } finally {
      restore();
    }

    // The refusal names the place where the state of it is: the pointer of
    // the git and the files are kept there.
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toMatch(/was not dropped/);
    const quarantine = /are kept in (.+)$/.exec(message)?.[1] ?? '';
    expect(quarantine).not.toBe('');
    // The pointer of the git is there: it is a link to a record of the git,
    // and the git still holds the record.
    expect((await stat(path.join(quarantine, '.git'))).isFile()).toBe(true);
  });

  it('reads a path with a space at its end through the listing of lines', async () => {
    // A git of 2.35 and older names the paths in lines, and it does not
    // quote them: a space at the end of a path is a part of the path, and it
    // is not trimmed away.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-worktree-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    const worktree = path.join(dir, 'the-worktree ');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    const restore = await gitThatNamesThePathsInLines();
    let listed: { path: string; branch: string; head: string }[] = [];
    try {
      listed = await nodeWorkflowWorktrees.list(repo);
    } finally {
      restore();
    }

    expect(listed.map((entry) => entry.path)).toContain(worktree);
  });

  it('does not remove the worktree of a workflow that is not over', async () => {
    // The state of the workflow is not the proof that its agent is stopped: a
    // workflow that runs has an agent in its worktree for sure, and the tree
    // of the agent is clean between the commands of the model.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const record = interruptedRecord('issue-59-20260101000000-abcd1234');
    await saveWorkflow(record);
    const ctx = contextOf(agentOf(), git, worktrees, { scopes: stoppedScopes() });

    await expect(removeWorkflowWorktree(record, record.worktree?.path ?? '', ctx)).rejects.toThrow(
      /is not over/,
    );

    // The worktree of the workflow is where it is.
    expect(worktrees.removed).toEqual([]);
  });

  it('does not remove the worktree of a blocked workflow whose scope is not confirmed', async () => {
    // A blocked workflow is not a proof that its agent is stopped: the scope
    // of the run of the agent is asked, and a scope that the launcher cannot
    // say anything about is a refusal.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const record = interruptedRecord('issue-59-20260101000000-abcd1234');
    record.state = 'blocked';
    await saveWorkflow(record);
    const scopes: WorkflowScopes = {
      state: async () => 'unknown',
      stop: async () => 'unknown',
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    await expect(removeWorkflowWorktree(record, record.worktree?.path ?? '', ctx)).rejects.toThrow(
      /unknown state/,
    );

    expect(worktrees.removed).toEqual([]);
  });

  it('removes the worktree of a workflow that is over and stopped', async () => {
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const record = interruptedRecord('issue-59-20260101000000-abcd1234');
    record.state = 'completed';
    await saveWorkflow(record);
    const ctx = contextOf(agentOf(), git, worktrees, { scopes: stoppedScopes() });

    await removeWorkflowWorktree(record, record.worktree?.path ?? '', ctx);

    expect(worktrees.removed).toEqual([record.worktree?.path]);
  });

  it('does not remove the worktree of a workflow whose record is gone', async () => {
    // The record is read before the lock is taken and again under it. A
    // record that is gone in between is a refusal: the proof that whose
    // worktree it is — and the proof that the agent is stopped — is not
    // there any more.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const record = interruptedRecord('issue-59-20260101000000-abcd1234');
    record.state = 'completed';
    await saveWorkflow(record);
    await rm(getWorkflowDir(record.id), { recursive: true, force: true });
    const ctx = contextOf(agentOf(), git, worktrees, { scopes: stoppedScopes() });

    await expect(removeWorkflowWorktree(record, record.worktree?.path ?? '', ctx)).rejects.toThrow(
      /is not on the disk/,
    );

    expect(worktrees.removed).toEqual([]);
  });

  it('does not remove the worktree of a workflow whose record is broken', async () => {
    // A record that cannot be parsed is not a record: it may name another
    // worktree, and it may name no scope at all. The removal refuses it.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const record = interruptedRecord('issue-59-20260101000000-abcd1234');
    record.state = 'completed';
    await saveWorkflow(record);
    await writeFile(
      path.join(getWorkflowDir(record.id), 'workflow.json'),
      '{ this is not a record',
      'utf-8',
    );
    const ctx = contextOf(agentOf(), git, worktrees, { scopes: stoppedScopes() });

    await expect(removeWorkflowWorktree(record, record.worktree?.path ?? '', ctx)).rejects.toThrow(
      /cannot be read/,
    );

    expect(worktrees.removed).toEqual([]);
  });

  it('does not remove a worktree that the record on the disk does not name', async () => {
    // The record of the caller was read before the lock was taken. The
    // worktree that goes is the worktree of the record ON THE DISK — a
    // worktree that the record does not name is not removed.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const record = interruptedRecord('issue-59-20260101000000-abcd1234');
    record.state = 'completed';
    await saveWorkflow(record);
    const other = path.join(workspaceRoot(), 'the-worktree-of-another-workflow');
    const ctx = contextOf(agentOf(), git, worktrees, { scopes: stoppedScopes() });

    await expect(removeWorkflowWorktree(record, other, ctx)).rejects.toThrow(
      /is not the worktree of the workflow/,
    );

    expect(worktrees.removed).toEqual([]);
  });

  it('does not remove a worktree of another repository', async () => {
    // The worktree belongs to the repository of the record: a worktree of
    // another repository holds the files of another repository.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const record = interruptedRecord('issue-59-20260101000000-abcd1234');
    record.state = 'completed';
    await saveWorkflow(record);
    git.repositories[record.worktree?.path ?? ''] = 'gazon1/another-repository';
    const ctx = contextOf(agentOf(), git, worktrees, { scopes: stoppedScopes() });

    await expect(removeWorkflowWorktree(record, record.worktree?.path ?? '', ctx)).rejects.toThrow(
      /belongs to the repository/,
    );

    expect(worktrees.removed).toEqual([]);
  });

  it('keeps the proof of a stopped scope when another scope is in doubt', async () => {
    // The scopes are stopped one by one, and the proof of the one that is
    // confirmed goes to the disk before the next one is asked. A launcher
    // that does not know a session that ended long ago does not get to
    // unmake the proof of it.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const record = interruptedRecord('issue-59-20260101000000-abcd1234');
    record.state = 'completed';
    record.operations = [
      {
        id: `${record.id}:agent-turn:1:1`,
        kind: 'agent-turn',
        iteration: 1,
        sequence: 1,
        state: 'started',
        scopes: ['scope-a', 'scope-b'],
      },
    ];
    await saveWorkflow(record);
    const asked: string[] = [];
    const scopes: WorkflowScopes = {
      state: async (id) => {
        asked.push(id);
        return id === 'scope-b' ? 'unknown' : 'stopped';
      },
      stop: async () => 'stopped',
    };
    const ctx = contextOf(agentOf(), git, worktrees, { scopes });

    await expect(removeWorkflowWorktree(record, record.worktree?.path ?? '', ctx)).rejects.toThrow(
      /unknown state/,
    );

    // The proof of the scope that is stopped is on the disk, and the scope
    // that is in doubt is still in doubt.
    const stored = await loadWorkflow(record.id);
    expect(stored.operations?.[0]?.stoppedScopes).toEqual(['scope-a']);
    expect(worktrees.removed).toEqual([]);

    // The next attempt does not ask the launcher about the scope that the
    // workflow confirmed itself.
    asked.length = 0;
    await expect(removeWorkflowWorktree(record, record.worktree?.path ?? '', ctx)).rejects.toThrow(
      /unknown state/,
    );
    expect(asked).toEqual(['scope-b']);
  });

  it('does not remove the worktree when the proof of a stopped scope cannot be written down', async () => {
    // A proof that is not on the disk is not a proof: the worktree stays
    // until the proof is written down.
    const git = new FakeGit();
    const worktrees = new FakeWorktrees();
    const record = interruptedRecord('issue-59-20260101000000-abcd1234');
    record.state = 'completed';
    await saveWorkflow(record);
    const ctx = contextOf(agentOf(), git, worktrees, { scopes: stoppedScopes() });
    store.saveFails = true;
    try {
      await expect(
        removeWorkflowWorktree(record, record.worktree?.path ?? '', ctx),
      ).rejects.toThrow(/could not be written down/);
    } finally {
      store.saveFails = false;
    }

    expect(worktrees.removed).toEqual([]);
  });

  it('migrates a record of the format that named a dispatcher of the agent', async () => {
    // The first format of the record named the dispatcher of the agent and
    // held no ledger of the operations. Read as a record of the current
    // format, it would say that no operation ever ran — and a workflow whose
    // operations are unknown must not look like a workflow that never ran
    // one: the second agent would start in the worktree of the first one.
    //
    // The record is therefore migrated: the identity of the workflow, its
    // iterations and the names of Orca are preserved, and the turn of the
    // agent becomes an operation whose facts are unknown. The workflow is
    // blocked: the agent of it may still work in the worktree.
    const id = 'issue-59-old-format';
    const legacy = {
      ...aRecord(id, 'implementation-running'),
      version: 1,
      agent: 'codex',
      orca: { repoId: 'repo-1', runId: 'run-1', dispatchId: 'dispatch-1' },
      worktree: {
        id: 'worktree-1',
        path: worktreePathOf(id),
        branch: branchOf(id),
        baseRef: 'main',
        baseSha: 'base-sha',
      },
      iterations: [
        {
          index: 1,
          startedAt: '2026-01-01T00:00:00.000Z',
          baseSha: 'base-sha',
          dispatchId: 'dispatch-1',
          agentOutcome: 'succeeded',
        },
      ],
    };
    await mkdir(getWorkflowDir(id), { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(getWorkflowDir(id), 'workflow.json'),
      JSON.stringify(legacy),
      'utf-8',
    );

    const migrated = await loadWorkflow(id);

    // The identity of the workflow, its iterations and the names of Orca are
    // preserved.
    expect(migrated.id).toBe(id);
    expect(migrated.iterations).toHaveLength(1);
    expect(migrated.worktree?.path).toBe(worktreePathOf(id));
    expect(migrated.legacy?.orca).toEqual(legacy.orca);
    expect(migrated.legacy?.agent).toBe('codex');
    expect(migrated.legacy?.worktreeId).toBe('worktree-1');
    // The turn of the agent is an operation whose facts are unknown — the
    // absence of an operation is not the absence of a run.
    expect(migrated.operations).toHaveLength(1);
    expect(migrated.operations[0]?.state).toBe('unknown');
    expect(migrated.operations[0]?.submission).toBe('unknown');
    // The outcome of the iteration is unknown too: the record of the first
    // format held no proof of the turn of the agent, and an iteration that
    // kept its outcome would contradict the ledger beside it — the report
    // would tell a human that the agent succeeded while the record says
    // that nobody can say what it did.
    expect(migrated.iterations[0]?.agentOutcome).toBe('unknown');
    // The workflow is blocked: the agent of it may still work in the
    // worktree, and a second agent never starts there.
    expect(migrated.state).toBe('blocked');
    expect(migrated.blocked).toMatch(/first format/);
  });

  it('migrates a record of the first format whose agent never ran', async () => {
    // The workflow of the first format never asked its agent: nothing ran,
    // nothing is in doubt, and the workflow continues where it stopped.
    const id = 'issue-59-old-format-empty';
    const legacy = { ...aRecord(id, 'issue-loaded'), version: 1, agent: 'codex' };
    await mkdir(getWorkflowDir(id), { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(getWorkflowDir(id), 'workflow.json'),
      JSON.stringify(legacy),
      'utf-8',
    );

    const migrated = await loadWorkflow(id);

    expect(migrated.state).toBe('issue-loaded');
    expect(migrated.operations).toEqual([]);
    expect(migrated.blocked).toBeUndefined();
  });

  it('refuses a record of the first format that cannot be read', async () => {
    // A record that cannot be migrated is not migrated: it is refused with
    // the reason, and the file on the disk is left as it is.
    const id = 'issue-59-old-format-broken';
    await mkdir(getWorkflowDir(id), { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(getWorkflowDir(id), 'workflow.json'),
      JSON.stringify({ version: 1, id, state: 'implementation-running' }),
      'utf-8',
    );

    await expect(loadWorkflow(id)).rejects.toThrow(/cannot be migrated/);
  });

  it('refuses a record that lost its ledger of the operations', async () => {
    // A record of the current format without the ledger is a record that
    // lost its evidence — and a lost ledger is never an empty one.
    const id = 'issue-59-without-ledger';
    const { operations, ...withoutLedger } = aRecord(id, 'implementation-running');
    await mkdir(getWorkflowDir(id), { recursive: true, mode: 0o700 });
    await writeFile(
      path.join(getWorkflowDir(id), 'workflow.json'),
      JSON.stringify(withoutLedger),
      'utf-8',
    );

    await expect(loadWorkflow(id)).rejects.toThrow(/another format/);
    expect(operations).toEqual([]);
  });
});
