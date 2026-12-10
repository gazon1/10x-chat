import type { ReviewVerdict, StepStatus } from '../pipeline/types.js';

/**
 * The model of a development workflow.
 *
 * A workflow is the state of one Issue on its way from an empty worktree to a
 * reviewed change: the worktree, the coding agent, the review and the fix
 * loop. The state is persisted after every transition, so that an
 * interrupted workflow can be inspected and resumed.
 */

/** The states of a workflow. */
export type WorkflowState =
  /** The workflow is recorded, nothing was read yet. */
  | 'created'
  /** The Issue and its requirements are read and persisted. */
  | 'issue-loaded'
  /** The worktree of the Issue exists. */
  | 'worktree-created'
  /** The coding agent works in the worktree. */
  | 'implementation-running'
  /** The agent is done — the change waits for its review. */
  | 'awaiting-review'
  /** The review of the change runs. */
  | 'review-running'
  /** The review asked for changes — the findings go back to the agent. */
  | 'fixes-requested'
  /** The workflow is being stopped — the workers are stopped first. */
  | 'stopping'
  /** Every gate passed. */
  | 'completed'
  /** The workflow cannot go on without a human. */
  | 'blocked'
  /** The workflow was stopped. */
  | 'cancelled';

/** The Issue of a workflow and the version of its requirements. */
export interface WorkflowIssue {
  number: number;
  url: string;
  title: string;
  body: string;
  /** The SHA-256 of the title and the body — the version of the requirements. */
  hash: string;
  /** When this version was observed. */
  observedAt: string;
}

/** The worktree of a workflow. */
export interface WorkflowWorktree {
  /** The path of the checkout — the only place the agent may work. */
  path: string;
  /** The branch of the worktree. */
  branch: string;
  /** The ref the worktree was created from. */
  baseRef: string;
  /** The commit the worktree started at. */
  baseSha: string;
}

/** A finding of the review of an iteration. */
export interface WorkflowFinding {
  id: string;
  severity: string;
  title: string;
  file?: string;
  line?: number;
  problem: string;
  impact: string;
  evidence: string[];
  fix?: string;
  /** Whether an independent pass confirmed, rejected or left the finding. */
  verification?: 'unverified' | 'confirmed' | 'rejected';
  /** Why the finding was confirmed or rejected. */
  verificationNote?: string;
}

/** The review of one iteration. */
export interface WorkflowReview {
  /** The id of the review run. */
  runId: string;
  verdict: ReviewVerdict;
  verdictReason: string;
  /** The commit the change starts at. */
  baseSha: string;
  /** The commit the change ends at. */
  headSha: string;
  /** The version of the requirements the review judged. */
  requirementsHash: string;
  /** The outcome of every step of the review. */
  steps: { id: string; status: StepStatus }[];
  /** The findings of the review. */
  findings: WorkflowFinding[];
  /** Where the report of the review is written. */
  reportPath?: string;
}

/** One round of implementation and review. */
export interface WorkflowIteration {
  /** The number of the iteration — it starts at 1. */
  index: number;
  startedAt: string;
  finishedAt?: string;
  /**
   * What the agent reported — `succeeded`, `failed`, `stopped` or `unknown`.
   *
   * A worker that was stopped is not a worker that failed: the outcome of a
   * stop belongs to the process that stopped the workflow.
   */
  agentOutcome?: 'succeeded' | 'failed' | 'stopped' | 'unknown';
  /** The report of the agent. */
  agentReport?: string;
  /** The commit the iteration started at. */
  baseSha: string;
  /** The commit the iteration ended at. */
  headSha?: string;
  /**
   * The invocation of the agent of the iteration.
   *
   * It is the identity of the turn: an iteration that was started twice is
   * one iteration with one invocation, and the invocation of the previous
   * iterations is not the invocation of the next one. The identity belongs
   * to the application — the runtime names the turn, the workflow names the
   * operation of it.
   */
  invocationId?: string;
  /** The review of the iteration. */
  review?: WorkflowReview;
}

/**
 * The state of an external operation of the workflow.
 *
 * - `intent` — the operation was named and its side effect did not start;
 * - `started` — the side effect may be running;
 * - `completed` — the side effect is over and its result is known;
 * - `unknown` — the side effect may have happened and nobody can say.
 */
export type WorkflowOperationState = 'intent' | 'started' | 'completed' | 'unknown';

/** One external operation of the workflow. */
export interface WorkflowOperation {
  /**
   * The identity of the operation.
   *
   * It is derived from the workflow, the thread, the iteration, the kind of
   * the operation and the sequence of the invocation — so the same operation
   * has the same identity after a restart, and a different operation never
   * has it.
   */
  id: string;
  /** What the operation does. */
  kind: 'agent-turn' | 'review';
  /** The iteration the operation belongs to. */
  iteration: number;
  /**
   * The sequence of the invocation — the first attempt is 1.
   *
   * A retry is a new operation with the next sequence: the identity of the
   * operation of the first attempt stays on the disk, and the retry never
   * borrows the identity of a side effect that may have happened.
   */
  sequence: number;
  /** The state of the operation. */
  state: WorkflowOperationState;
  /**
   * The commands of the agent that run — and nothing else.
   *
   * A command of the agent can have an effect OUTSIDE of the worktree: a
   * push, a call of an API. The worktree does not hold the trace of such an
   * effect, and a recovery that asks the turn again repeats it. The ledger
   * holds how many commands started and how many of them ended: the agent
   * may run SEVERAL commands at once, and the difference between the two
   * numbers is the number of the commands that may still be running.
   *
   * The command itself is NOT written down: a command may carry a secret of
   * the developer in its arguments.
   */
  command?: {
    /** The commands that the agent started. */
    readonly started: number;
    /** The commands whose end was written down. */
    readonly ended: number;
  };
  /**
   * Whether the turn of the agent is proven over.
   *
   * The state of the operation says what MAY have happened; this says what
   * is known to be OVER. The runtime confirms the end of a turn when it ends
   * the turn itself: a turn that completed, and a turn that was stopped
   * whose cleanup it confirmed. A turn that the workflow gave back, or one
   * whose cleanup could not be confirmed, is not over: nobody can say that
   * the agent of the workflow is stopped, and the absence of a scope proves
   * nothing.
   *
   * The proof is written down with the operation: a resume reads it from the
   * disk, and the recovery of an interrupted turn knows then that the
   * absence of a scope is the absence of a command of the account.
   */
  turnEnded?: boolean;
  /** Whether the operation reached its side effect. */
  submission?: 'not_submitted' | 'submitted' | 'unknown';
  /** Why the operation ended, when it did not end well. */
  detail?: string;
  /**
   * The scopes of the runs of the agent — the units of the cleanup.
   *
   * A scope holds the whole tree of a run of the agent, and a descendant that
   * left the group of the processes is still in it. The ids are written down
   * WHILE the turn runs: a stop that happens after the death of the CLI
   * needs them to stop the tree of the agent, and a scope that was never
   * written down cannot be stopped.
   */
  scopes?: string[];
  /**
   * The scopes of the operation that were confirmed stopped, one by one.
   *
   * One operation can hold many scopes — every run of the agent has its own
   * — and the proof of the end of the work of the agent is the proof of EVERY
   * one of them: a scope that is not in this list is not stopped, and a scope
   * that could not be asked is never in it. A scope that is missing here is
   * asked again, never skipped.
   */
  stoppedScopes?: string[];
}

/** The record of a workflow — the file on the disk. */
export interface WorkflowRecord {
  /**
   * The version of the format of the record.
   *
   * The second version of the format is the one of the ledger of the
   * operations: the first version named a dispatcher of the agent and held
   * no proof of the side effects of a run. A record of the first version is
   * NOT read as a record of the second one: it holds no evidence of the
   * operations of the workflow, and a workflow without that evidence must
   * not look like a workflow that never ran one.
   */
  version: 2;
  /** The id of the workflow — the name of its directory. */
  id: string;
  /** The state of the workflow. */
  state: WorkflowState;
  /** The repository — `owner/name`. */
  repository: string;
  /** The Issue and the version of its requirements. */
  issue: WorkflowIssue;
  /** The worktree of the workflow. */
  worktree?: WorkflowWorktree;
  /**
   * The thread of the coding agent — the identity of the run of the agent.
   *
   * It belongs to the application: the runtime keeps the thread, the record
   * of the workflow names it, and a resume opens the same one.
   */
  threadId?: string;
  /**
   * The external operations of the workflow — their identity and their state.
   *
   * The ledger is what makes a resume safe: an operation that is known to be
   * finished is reused, an operation that never reached its side effect may
   * be asked again with the same identity, and an operation that may have
   * reached it is never asked again — it needs a human.
   */
  operations: WorkflowOperation[];
  /** The agent that implements the change. */
  agent: string;
  /** The ref the worktree is created from — the default branch of origin. */
  baseRef?: string;
  /** The backend that reviews the change. */
  backend: string;
  /**
   * The name of the backend — the way it is named on the command line.
   *
   * The label of the backend is for the report; the name is what a resume
   * needs: a workflow that was reviewed by one backend is resumed with the
   * same one, and never with another one behind the back of the user.
   */
  backendName?: string;
  /** The model the reviewers use. */
  model?: string;
  /** The ChatGPT Project that receives newly created ChatGPT conversations. */
  chatgptProject?: string;
  /** The maximum number of iterations — more of them block the workflow. */
  maxIterations: number;
  /** The iterations of the workflow. */
  iterations: WorkflowIteration[];
  /**
   * The number of the write of the record — the compare-and-swap of the state.
   *
   * Two processes that hold the same state are still two processes: the
   * revision tells whether the record on the disk is the one the process
   * holds, or whether somebody wrote it in the meantime.
   */
  revision?: number;
  /** Why the workflow is blocked, when it is. */
  blocked?: string;
  /**
   * The step that blocked the workflow, when it is one that a human may
   * allow the workflow to try again.
   *
   * A blocked workflow is over — but a workflow that was blocked because a
   * review that may have reached the backend was never answered may be
   * continued by the user: `resume --new-review` is the wish, and this field
   * is the proof that the workflow was blocked at the review of the change.
   * The same holds for a turn that may have run without a thread on the
   * record: `resume --new-thread` is the wish, and `'thread'` is the proof
   * that the workflow was blocked for the missing thread of the agent.
   */
  blockedStep?: 'review' | 'thread';
  /**
   * The data of the first format of the record — kept, never read.
   *
   * A record of the first format is read as a record of the second one: the
   * iterations, the history and the identity of the workflow are preserved,
   * and the facts that the first format did not hold are `unknown` — a doubt
   * is never a proof. The names of the objects of Orca are kept here: they
   * are of no use to the workflow, and they are the only trace of them that
   * is left.
   */
  legacy?: {
    /** The format the record was written in. */
    format: 1;
    /** The agent of the first format — a dispatcher of Orca. */
    agent: string;
    /** The identifiers of the objects of Orca. */
    orca?: unknown;
    /** The id of the worktree in Orca. */
    worktreeId?: string;
  };
  createdAt: string;
  updatedAt: string;
}

/**
 * The default agent — the runtime that implements the change.
 *
 * It is the only one there is: the workflow asks the DeepAgents runtime for
 * the turn of the agent, and the name of the agent is what the record and
 * the report call it.
 */
export const DEFAULT_AGENT = 'deepagents';

/** An event of the history of a workflow. */
export interface WorkflowEvent {
  /** When it happened. */
  at: string;
  /** The state the workflow was in. */
  state: WorkflowState;
  /** What happened. */
  detail: string;
}
