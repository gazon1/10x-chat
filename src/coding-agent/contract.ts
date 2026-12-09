/**
 * The seam between the workflow and the coding agent.
 *
 * The workflow needs a coding agent to do three things: start a task, follow
 * the events of a turn and stop it. This file names them — and nothing
 * else. It knows no runtime: no DeepAgents, no LangGraph, no Orca, no ACP.
 * The adapter behind the seam (the DeepAgents one) translates these words
 * into the ones of its runtime, and the workflow never sees them.
 *
 * The contract is small on purpose: it is the list of the operations the
 * workflow actually performs. A capability that no workflow uses is not in
 * here — a speculative API is an API nobody tests.
 */

/**
 * The bindings of a run of a coding agent.
 *
 * They are immutable: the identity of the workflow, the repository, the
 * worktree, the commit the work started at and the version of the runtime do not change
 * while the run lasts. A thread that was bound to one worktree stays bound
 * to it — the agent may not move its own project root.
 *
 * They are the START of the run: the commit the work started at. The
 * commit the work ended at is not here — an immutable object cannot hold
 * the end of a work it does not know yet — it is the outcome of the turn
 * that ended it (`headCommit` of `CodingAgentOutcome`).
 */
export interface CodingAgentBinding {
  /** The id of the workflow that owns the run. */
  readonly workflowId: string;
  /** The repository — `owner/name`. */
  readonly repository: string;
  /** The worktree — the only tree the agent may work in. */
  readonly worktree: string;
  /** The commit the work started at. */
  readonly baseCommit: string;
  /** The version of the runtime that runs the agent. */
  readonly runtimeVersion: string;
}

/**
 * The identity of a thread of a coding agent.
 *
 * A thread is durable: it survives the host, and a resume finds the same
 * one. It is NOT the identity of a turn — see `CodingInvocationId`.
 */
export type CodingThreadId = string;

/**
 * The identity of one turn of a thread.
 *
 * A turn is one invocation: it is asked for once, it ends once, and a host
 * that died in the middle of it does not bring it back — the thread it
 * belonged to may continue, the turn itself is over.
 */
export type CodingInvocationId = string;

/**
 * Whether a turn reached the model.
 *
 * The three states are not interchangeable: a turn that was never submitted
 * may be asked again, a submitted one must not, and an unknown one may have
 * run — the work may be half done, and a blind retry would do it twice.
 */
export type CodingSubmission = 'not_submitted' | 'submitted' | 'unknown';

/**
 * One event of a turn — the same words for every runtime.
 *
 * The events are what the workflow shows and what it records. They carry no
 * type of a runtime: a LangGraph message and a DeepAgents event become the
 * same event here.
 */
export type CodingAgentEvent =
  /** The agent said something. */
  | { readonly kind: 'text'; readonly text: string }
  /** The agent called a tool. */
  | { readonly kind: 'tool'; readonly name: string }
  /** Something happened that is neither of the two. */
  | { readonly kind: 'notice'; readonly text: string }
  /**
   * A run of the agent reached a scope of the launcher.
   *
   * The scope is the unit of the cleanup: it holds the whole tree of the
   * run, and a descendant that left the group of the processes is still in
   * it. The workflow writes the id down while the turn runs — a stop that
   * happens after the death of the CLI needs the scope to stop the tree of
   * the agent, and a scope that is not known cannot be stopped.
   */
  | { readonly kind: 'scope'; readonly id: string };

/**
 * How a turn ended.
 *
 * - `completed` — the turn did its work;
 * - `failed` — the turn could not do its work;
 * - `cancelled` — the turn was stopped on purpose;
 * - `interrupted` — the turn was cut off (the host died, the runtime was
 *   restarted) and nobody knows how far it got;
 * - `unknown` — the runtime cannot say what happened — the turn may have
 *   reached the model and may have changed something.
 */
export type CodingAgentOutcomeKind =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'unknown';

/** The outcome of a turn. */
export interface CodingAgentOutcome {
  /** How the turn ended. */
  readonly kind: CodingAgentOutcomeKind;
  /** The turn this outcome belongs to. */
  readonly invocationId: CodingInvocationId;
  /** The thread the turn belongs to. */
  readonly threadId: CodingThreadId;
  /** Whether the turn reached the model. */
  readonly submission: CodingSubmission;
  /**
   * The commit the work ended at.
   *
   * It is NOT in the bindings: a binding is the start of the run and it is
   * immutable, and the end of the work is only known when the work is over.
   * A runtime that does not commit says nothing here.
   */
  readonly headCommit?: string;
  /** Why the turn ended that way — for a failure or a stop. */
  readonly message?: string;
  /**
   * The scopes of the runs of the agent under the account.
   *
   * They are the units a stop of the workflow reaches: the work of the agent
   * is done when the scopes of it are stopped, and a scope that could not be
   * stopped leaves the workflow in doubt.
   */
  readonly scopes?: readonly string[];
}

/**
 * The answer to a request for a stop.
 *
 * The three answers are told apart, because they are three different
 * guarantees:
 *
 * - `requested` — the stop was asked for, nobody confirmed it yet;
 * - `stopped` — the turn is gone, the stop is confirmed;
 * - `unknown` — nobody can say whether the turn is still running: a
 *   descendant of it may have outlived the stop.
 */
export type CodingAgentCancellation = 'requested' | 'stopped' | 'unknown';

/** One turn of a thread — the unit the workflow asks for. */
export interface CodingAgentTurn {
  /** The id of the turn — the workflow names it. */
  readonly invocationId: CodingInvocationId;
  /** What the agent is asked to do. */
  readonly prompt: string;
  /** The abort of the turn — a cancelled turn takes its work down with it. */
  readonly signal?: AbortSignal;
  /**
   * A run of the agent reached a scope of the launcher.
   *
   * The runtime calls it the moment it knows the scope and waits for its
   * answer: a scope that is not written down cannot be stopped, and a stop
   * that happens after the death of the CLI reaches the tree of the agent
   * through the scope.
   *
   * The answer is the PROOF that the scope is on the disk: a caller that
   * cannot write it down refuses the turn, and the runtime does not go on
   * with a scope that nobody holds.
   */
  readonly onScope?: (scopeId: string) => Promise<void>;
  /**
   * A command of the agent is about to run — or it has run.
   *
   * A command of the agent can have an effect OUTSIDE of the worktree: a
   * push, a call of an API, a message to a service. The worktree does not
   * hold the trace of such an effect, and a recovery that asks the turn
   * again repeats it.
   *
   * The runtime calls it before the command starts and waits for its answer:
   * the answer is the proof that the command is on the disk. The end of the
   * command is written down the same way — a command whose end is not on the
   * disk is a command whose effect is unknown, and nobody may repeat it.
   *
   * The command itself is not written down by the caller: a command may
   * carry a secret of the developer in its arguments.
   */
  readonly onCommand?: (command: string, phase: 'intent' | 'completed') => Promise<void>;
}

/**
 * A thread of a coding agent — a durable task of the workflow.
 *
 * One session belongs to one worktree: the bindings do not change while it
 * lasts, and the agent may not move its project root.
 */
export interface CodingAgentSession {
  /** The identity of the thread. */
  readonly threadId: CodingThreadId;
  /** The bindings of the run. */
  readonly binding: CodingAgentBinding;
  /**
   * Run one turn of the thread.
   *
   * The events come as they happen; the outcome ends the iteration. A turn
   * that fails does not throw: its outcome says how it ended.
   *
   * THE CONSUMER MAY STOP READING. The stream is a stream: a consumer
   * that breaks out of the loop or that calls `return()` ends the READ of
   * the turn — and the turn itself must not stay behind. A runtime that is
   * asked for a turn and that is left with a half-read invocation is a
   * runtime that leaks it: the invocation is stopped, its outcome is
   * recorded, and it leaves the running map. The outcome of such a turn is
   * `cancelled` — or `unknown` when the turn may have reached the model.
   *
   * A consumer that SIMPLY STOPS ASKING is not a case the runtime can see:
   * the generator is suspended at an event and nothing happens until it is
   * advanced or closed. A consumer that ends its interest in a turn it
   * does not read to the end therefore OWES the runtime a `return()` (or a
   * `cancel()` of the invocation, or a `close()` of the runtime) — one of
   * the three, and the runtime does not guess which: there is no timer of
   * inactivity here, because a turn that is quiet is a turn that works.
   *
   * The abort of the turn (`turn.signal`) is the fourth way out: a turn
   * that waits for a stop ends when the signal is aborted, and it ends
   * like a turn that was cancelled.
   *
   * The stop of the consumer is not a stop of the work of the agent: a
   * runtime that cannot end the work itself says so through the outcome,
   * and the workflow reads the outcome, not the end of the stream.
   */
  run(turn: CodingAgentTurn): AsyncGenerator<CodingAgentEvent, CodingAgentOutcome>;
  /** The outcome of a turn that ended — absent while the turn runs. */
  outcome(invocationId: CodingInvocationId): CodingAgentOutcome | undefined;
  /** Ask for the stop of a running turn. */
  cancel(invocationId: CodingInvocationId): Promise<CodingAgentCancellation>;
}

/**
 * The runtime of a coding agent.
 *
 * A start opens a thread, a resume opens one that exists, and a close
 * releases the resources of the runtime (the checkpointer, the store, the
 * files it holds).
 */
export interface CodingAgent {
  /** Start a task — a new thread, bound to the worktree of the run. */
  start(binding: CodingAgentBinding, task: string): Promise<CodingAgentSession>;
  /** Continue a thread that exists — the same one, with the same bindings. */
  resume(threadId: CodingThreadId, binding: CodingAgentBinding): Promise<CodingAgentSession>;
  /** Release the resources of the runtime. */
  close(): Promise<void>;
}
