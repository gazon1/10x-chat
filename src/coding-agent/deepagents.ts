import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CreateDeepAgentParams } from 'deepagents';
import type { AgentAccountRunner } from '../backend/agent-account-runner.js';
import { ensurePrivateDirectory } from '../core/private-dir.js';
import type {
  CodingAgent,
  CodingAgentBinding,
  CodingAgentCancellation,
  CodingAgentEvent,
  CodingAgentOutcome,
  CodingAgentSession,
  CodingAgentTurn,
  CodingInvocationId,
  CodingThreadId,
} from './contract.js';
import { DEEPAGENTS_RUNTIME } from './runtime-version.js';
import { createAgentAccountSandbox } from './sandbox.js';

export { DEEPAGENTS_RUNTIME };

/**
 * The DeepAgents runtime of the coding agent.
 *
 * It is the production runtime behind the `CodingAgent` port: the official
 * `deepagents` package drives the loop of the agent, the sandbox of #161
 * carries every filesystem and shell operation, and the official checkpointer
 * of LangGraph keeps the thread of the workflow between the turns.
 *
 * The runtime knows nothing of the workflow: it is given a worktree and a
 * thread, and it answers with the events of a turn. The objects of the
 * runtime — the graph, the checkpointer, the sandbox — live in the
 * composition, and never in the record of a workflow.
 */

/** How long the close of the runtime waits for a turn that does not end. */
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

/**
 * Wait for a promise, but not for ever.
 *
 * The answer says whether the promise settled: a runtime whose graph
 * ignores the abort of a turn must not hold the command of the user for
 * ever, and a wait with a bound is the difference between a warning and a
 * hang. The promise itself is not cancelled — a generator that lets go of
 * the turn late is still released.
 */
async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(true);
      },
    );
  });
}

/**
 * The graph of the runtime.
 *
 * It is the narrow shape of the official `deepagents` graph that the adapter
 * uses: the stream of the values of the state and nothing else. The seam is
 * what the tests replace — the tests of the adapter need no model.
 */
export interface DeepAgentGraph {
  stream(
    input: { messages: { role: 'user'; content: string }[] },
    config: {
      configurable: { thread_id: string };
      streamMode: 'values';
      signal?: AbortSignal;
    },
  ): Promise<AsyncIterable<{ messages?: unknown[] }>>;
}

/** The options of the DeepAgents runtime. */
export interface DeepAgentsOptions {
  /** The model of the agent — a tool-calling chat model of LangChain. */
  model: NonNullable<CreateDeepAgentParams['model']>;
  /**
   * The runner of the agent-controlled programs.
   *
   * It is the runner of the account of the agent: every command of the model
   * runs behind the boundary of the account, and the sandbox refuses a runner
   * that does not declare the isolation of a project.
   */
  runner: AgentAccountRunner;
  /** The directory of the checkpointer — one database per thread. */
  checkpointDir: string;
  /** The system prompt of the agent. */
  systemPrompt?: string;
  /**
   * The factory of the checkpointer of a thread — the seam of the tests.
   *
   * The official checkpointer is over SQLite, and SQLite is a native module:
   * a runtime that cannot load it cannot keep a thread, and a test that
   * needs no thread says so here.
   */
  createSaver?: (threadId: CodingThreadId) => unknown;
  /**
   * The release of a checkpointer — the seam of the tests.
   *
   * The real release is `releaseSaver()`: it closes the connection of
   * SQLite in `db`. A test that needs to SEE the release of a checkpointer
   * names its own — the release is what the close of the runtime does at the
   * end, and a test of the close has to see it.
   *
   * A release that fails is NOT a release: the checkpointer stays in the map
   * of the runtime, and a close that comes later tries again.
   */
  releaseSaver?: (saver: unknown) => void | Promise<void>;
  /**
   * The factory of the sandbox of the turn — the seam of the tests.
   *
   * The sandbox is the boundary of the agent: every filesystem and shell
   * operation of the model goes through it. The seam is what lets the tests
   * of the lifecycle of the runtime need no launcher.
   */
  createSandbox?: (input: {
    runner: AgentAccountRunner;
    worktree: string;
    signal: AbortSignal;
    onScope: (scopeId: string) => void;
    onCommand: (command: string, phase: 'intent' | 'completed') => Promise<void>;
    onUnconfirmed: (reason: string) => void;
  }) => Promise<unknown>;
  /** The factory of the graph — the seam of the tests. */
  createGraph?: (input: {
    model: NonNullable<CreateDeepAgentParams['model']>;
    backend: unknown;
    checkpointer: unknown;
    systemPrompt?: string;
  }) => DeepAgentGraph;
  /**
   * How long the close of the runtime waits for a turn that does not end.
   *
   * The close of the runtime stops the turns that run and waits for them: a
   * runtime that ignores the abort of a turn must not hold the command of
   * the user for ever. Five seconds by default.
   */
  closeTimeoutMs?: number;
}

/** The runtime of DeepAgents — it is loaded on demand. */
async function loadDeepAgents(): Promise<typeof import('deepagents')> {
  try {
    return await import('deepagents');
  } catch (error) {
    throw new Error(
      'The runtime of the coding agent is not installed — the workflow runs the official ' +
        '`deepagents` package, and it is never reimplemented. ' +
        `The import failed: ${(error as Error).message}`,
    );
  }
}

/**
 * The official checkpointer of LangGraph — it is loaded on demand.
 *
 * The checkpointer keeps its database in `db`: the connection of SQLite is
 * closed through it, and a saver that is closed through another name leaves
 * the file of the thread open.
 */
async function loadSaver(): Promise<{
  SqliteSaver: {
    fromConnString(connection: string): { db: { close: () => void } };
  };
}> {
  try {
    // The import is dynamic and inside a try: the checkpointer is an optional
    // peer of the package, and the CLI that does not use it must not need it.
    // The name of the module is a literal — a name in a variable is a name
    // that the audit of the dependencies cannot see.
    return (await import('@langchain/langgraph-checkpoint-sqlite')) as never;
  } catch (error) {
    throw new Error(
      'The checkpointer of the coding agent is not installed — the threads of the workflows ' +
        'are kept by the official `@langchain/langgraph-checkpoint-sqlite`, and it is never ' +
        `reimplemented. The import failed: ${(error as Error).message}`,
    );
  }
}

/** The text of a message of the model. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && 'text' in part) {
        return String((part as { text: unknown }).text ?? '');
      }
      return '';
    })
    .filter((part) => part !== '')
    .join('\n');
}

/** The kind of a message of the model — the empty string when it names none. */
function kindOfMessage(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const candidate = message as { getType?: () => string; _getType?: () => string };
  if (typeof candidate.getType === 'function') return candidate.getType();
  if (typeof candidate._getType === 'function') return candidate._getType();
  return '';
}

/** The events of the messages that the model and its tools produced. */
function eventsOf(messages: unknown[]): CodingAgentEvent[] {
  const events: CodingAgentEvent[] = [];
  for (const message of messages) {
    const calls =
      message && typeof message === 'object'
        ? ((message as { tool_calls?: { name?: string }[] }).tool_calls ?? [])
        : [];
    for (const call of calls) {
      events.push({ kind: 'tool', name: call.name ?? 'tool' });
    }
    // The answer of the model is the text of its own messages: the text of a
    // tool result is the work of the tool, not the report of the agent.
    const kind = kindOfMessage(message);
    if (kind === 'tool' || kind === 'human') continue;
    const text = textOf(
      message && typeof message === 'object'
        ? (message as { content?: unknown }).content
        : undefined,
    );
    if (text !== '' && calls.length === 0) events.push({ kind: 'text', text });
  }
  return events;
}

/** One running turn of a thread. */
interface Running {
  /** The thread of the turn — the checkpointer of it belongs to the thread. */
  readonly threadId: CodingThreadId;
  /** The abort of the turn — it takes the graph and the command down with it. */
  readonly controller: AbortController;
  /** The end of the turn — it is resolved when the turn is really over. */
  readonly done: Promise<void>;
  /** The resolver of the end of the turn. */
  readonly finish: () => void;
  /** The outcome of the turn. */
  outcome?: CodingAgentOutcome;
  /**
   * The outcomes of the session of the turn — the map the outcome of it is
   * written in.
   *
   * The map belongs to the session and not to the runtime: a session answers
   * for its own turns only. The turn holds the map of its session, so that
   * the end of a turn writes the outcome where the session reads it.
   */
  readonly outcomes: Map<CodingInvocationId, CodingAgentOutcome>;
  /** Whether the turn really started — a turn nobody read never did. */
  started: boolean;
  /**
   * Whether the turn was cancelled before its body began.
   *
   * The body of a turn that nobody read never runs: its `finally` — the
   * place where a turn ends — is never reached. The flag is the mark of the
   * cancellation, and the body reads it before it does anything: a turn
   * that was cancelled must not start the work of the agent.
   */
  cancelled: boolean;
  /**
   * The generator of the turn — it is the way out of a turn that the consumer
   * stopped reading.
   */
  generator?: AsyncGenerator<CodingAgentEvent, CodingAgentOutcome>;
}

/**
 * What a cancellation of a turn answers.
 *
 * The answer is a PROOF that the work of the agent is over: a turn that
 * ended is over, and a turn that was cancelled is over when the runtime
 * confirmed the cleanup of its runs. A turn that failed, and a turn that
 * nobody can say anything about, are NOT a proof: the tree of the agent may
 * be there still, and a caller that reads `stopped` as a proof would stop
 * asking the launcher about it.
 */
function cancellationOf(outcome: CodingAgentOutcome): CodingAgentCancellation {
  if (outcome.kind === 'completed') return 'stopped';
  if (outcome.kind === 'cancelled') return 'stopped';
  return 'unknown';
}

/** The checkpointer of a thread and the way to release it. */
interface SaverEntry {
  /** The checkpointer itself. */
  readonly saver: unknown;
  /** The release of the checkpointer — it is released once. */
  close(): Promise<void>;
}

/**
 * The bindings of a thread, as they are kept on the disk.
 *
 * They are the identity of the run, and they are immutable: a thread that
 * was bound to one worktree stays bound to it. The checkpointer of LangGraph
 * keeps the HISTORY of the thread — it does not know the worktree the
 * thread works in — so the bindings are kept beside it, and a resume that
 * opens a thread of another worktree is refused.
 */
export interface StoredBinding {
  readonly workflowId: string;
  readonly repository: string;
  readonly worktree: string;
  readonly baseCommit: string;
  readonly runtimeVersion: string;
}

/** The bindings of a run, as they are written down. */
function storedOf(binding: CodingAgentBinding): StoredBinding {
  return {
    workflowId: binding.workflowId,
    repository: binding.repository,
    worktree: binding.worktree,
    baseCommit: binding.baseCommit,
    runtimeVersion: binding.runtimeVersion,
  };
}

/**
 * The reason why a binding may not be used for a thread — nothing when it may.
 *
 * Every field of the bindings is immutable: the workflow, the repository, the
 * worktree, the commit the work started at and the version of the runtime.
 * A thread that is opened with another one of them is a thread that moved.
 */
export function bindingRefusal(
  stored: StoredBinding,
  binding: CodingAgentBinding,
): string | undefined {
  const wanted = storedOf(binding);
  for (const key of Object.keys(wanted) as (keyof StoredBinding)[]) {
    if (stored[key] !== wanted[key]) {
      return `The thread of the workflow '${binding.workflowId}' is bound to ${key} '${String(stored[key])}' — it cannot be opened with '${String(wanted[key])}'.`;
    }
  }
  return undefined;
}

/**
 * Release the checkpointer of a thread.
 *
 * The official `SqliteSaver` keeps its connection in `db`: the release of
 * the checkpointer closes it there. A saver that is closed through another
 * name leaves the file of the thread open, and the file of a thread is the
 * history of the work of the agent.
 */
export function releaseSaver(saver: { db: { close: () => void } }): void {
  saver.db.close();
}

/** The path of the file that keeps the bindings of a thread. */
function bindingPath(threadId: CodingThreadId, dir: string): string {
  return path.join(dir, `${threadId}.binding.json`);
}

/** The path of the file that keeps the checkpoint of a thread. */
function checkpointPath(threadId: CodingThreadId, dir: string): string {
  return path.join(dir, `${threadId}.sqlite`);
}

/**
 * Whether the checkpoint of a thread is on the disk.
 *
 * The checkpoint is the history of the work of the agent: a thread whose
 * checkpoint is there was bound to a worktree, and nobody may bind it to
 * another one without a proof. A checkpoint that cannot be read is a state
 * that is unknown: it is a refusal, and never the absence of a checkpoint.
 */
async function checkpointExists(threadId: CodingThreadId, dir: string): Promise<boolean> {
  try {
    const info = await stat(checkpointPath(threadId, dir));
    return info.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new Error(
      `The checkpoint of the thread '${threadId}' cannot be read — ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The bindings of a thread — nothing when the thread was never bound. */
async function readBinding(
  threadId: CodingThreadId,
  dir: string,
): Promise<StoredBinding | undefined> {
  let raw: string;
  try {
    raw = await readFile(bindingPath(threadId, dir), 'utf8');
  } catch (error) {
    // Only a file that is not there means that the thread was never bound.
    // Every other error — the rights, the disk, a broken mount — is a state
    // that is unknown, and a binding that cannot be read is never replaced.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(
      `The bindings of the thread '${threadId}' cannot be read — ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      `The bindings of the thread '${threadId}' cannot be read — the file is broken.`,
    );
  }
  const binding = parsed as Partial<StoredBinding>;
  for (const key of [
    'workflowId',
    'repository',
    'worktree',
    'baseCommit',
    'runtimeVersion',
  ] as const) {
    if (typeof binding[key] !== 'string') {
      throw new Error(
        `The bindings of the thread '${threadId}' cannot be read — '${key}' is missing.`,
      );
    }
  }
  return binding as StoredBinding;
}

/** Write the bindings of a thread down — atomically, and only once. */
async function writeBinding(
  threadId: CodingThreadId,
  dir: string,
  binding: StoredBinding,
): Promise<void> {
  const target = bindingPath(threadId, dir);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(binding, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, target);
}

/**
 * The DeepAgents runtime of the coding agent.
 *
 * The thread of a workflow is the workflow: the id of the thread is the id of
 * the workflow, and the worktree of the thread is the worktree of the
 * workflow. A thread that is bound to another worktree is refused — the agent
 * may not move its own project root.
 */
export async function createDeepAgentsCodingAgent(
  options: DeepAgentsOptions,
): Promise<CodingAgent> {
  const { createDeepAgent } = await loadDeepAgents();
  // The checkpoints of the threads and the bindings of them are the history of
  // the work of the agent: the directory that holds them is private, and a
  // directory that cannot be brought back to it is not used.
  await ensurePrivateDirectory(options.checkpointDir, {
    label: 'directory of the checkpoints',
  });
  const createGraph =
    options.createGraph ??
    ((input: {
      model: NonNullable<CreateDeepAgentParams['model']>;
      backend: unknown;
      checkpointer: unknown;
      systemPrompt?: string;
    }): DeepAgentGraph =>
      createDeepAgent({
        model: input.model,
        backend: input.backend as never,
        checkpointer: input.checkpointer as never,
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      }) as unknown as DeepAgentGraph);

  /** The savers of the threads — one database per thread, closed with the runtime. */
  const savers = new Map<CodingThreadId, SaverEntry>();
  /**
   * The turns that run now — the runtime owns them.
   *
   * The map is the one of the RUNTIME and not the one of a session: a close
   * of the runtime releases the resources of every turn that runs, and a turn
   * that runs in a session that was closed is a turn that nobody watches.
   */
  const running = new Map<CodingInvocationId, Running>();
  /** Whether the runtime is closed — a closed runtime takes no new turn. */
  let closed = false;

  /**
   * End a turn that never started.
   *
   * The body of a turn that nobody read never runs: the `finally` of it —
   * the place where a turn ends — is never reached, and a turn that waits
   * for an end that never comes is a turn that hangs for ever. The turn is
   * ended here: the outcome is recorded, the invocation leaves the running
   * map, and the promise of the end is resolved — once.
   *
   * ONE way out of an unstarted turn: a cancel and a close of the runtime
   * end it the same way, and the outcome of it is the same one.
   */
  const endUnstarted = (invocationId: CodingInvocationId, outcome: CodingAgentOutcome): void => {
    const state = running.get(invocationId);
    if (!state) return;
    const ended = state.outcome ?? outcome;
    state.outcome = ended;
    state.outcomes.set(invocationId, ended);
    running.delete(invocationId);
    state.finish();
  };

  /** The checkpointer of a thread — the official one, over SQLite. */
  const saverOf = async (threadId: CodingThreadId): Promise<SaverEntry> => {
    const existing = savers.get(threadId);
    if (existing) return existing;
    if (options.createSaver) {
      const saver = options.createSaver(threadId);
      // The release of a checkpointer of the tests is the one the seam
      // names: the real release closes the connection of SQLite, and the
      // tests of the close of the runtime have to see the release.
      const release = options.releaseSaver ?? ((): void => {});
      let released = false;
      const entry: SaverEntry = {
        saver,
        close: async (): Promise<void> => {
          if (released) return;
          await release(saver);
          released = true;
        },
      };
      savers.set(threadId, entry);
      return entry;
    }
    const { SqliteSaver } = await loadSaver();
    const file = checkpointPath(threadId, options.checkpointDir);
    const saver = SqliteSaver.fromConnString(file);
    // The connection of SQLite is in `db`: the release of the checkpointer
    // closes it there. A close that is called twice is a close that is done
    // once — the second one is not an error.
    let released = false;
    const entry: SaverEntry = {
      saver,
      close: async (): Promise<void> => {
        if (released) return;
        releaseSaver(saver);
        // The flag is set AFTER the release: a release that failed is not a
        // release, and the checkpointer may be released again by a close
        // that comes later.
        released = true;
      },
    };
    savers.set(threadId, entry);
    return entry;
  };

  const sessionOf = (threadId: CodingThreadId, binding: CodingAgentBinding): CodingAgentSession => {
    const outcomes = new Map<CodingInvocationId, CodingAgentOutcome>();
    return {
      threadId,
      binding,

      run(turn: CodingAgentTurn): AsyncGenerator<CodingAgentEvent, CodingAgentOutcome> {
        let finish: () => void = () => {};
        const done = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const controller = new AbortController();
        const state: Running = {
          threadId,
          controller,
          done,
          finish,
          outcomes,
          started: false,
          cancelled: false,
        };
        running.set(turn.invocationId, state);
        // The generator of the turn is the way out of it: a close of the
        // runtime releases a turn that the consumer stopped reading.
        const generator = (async function* (): AsyncGenerator<
          CodingAgentEvent,
          CodingAgentOutcome
        > {
          state.started = true;
          // The turn may be over BEFORE its body runs: a cancel and a close
          // of the runtime end a turn that nobody read, and the outcome of
          // it is recorded then. The turn answers with that outcome — the
          // outcome of a turn is one outcome, and it is not read from two
          // places.
          if (state.outcome) return state.outcome;
          // The abort of the turn stops the graph and the command of the model.
          const onAbort = (): void => controller.abort();
          turn.signal?.addEventListener('abort', onAbort, { once: true });
          // A signal that is ALREADY aborted never fires its event again: the
          // turn would run against the wish of the caller. The check is made
          // after the listener is there, and the signal is read again before
          // anything is started.
          if (turn.signal?.aborted) controller.abort();
          /** The scopes of the runs of the agent — the units a stop reaches. */
          const scopes = new Set<string>();
          /** The scopes that were not reported to the workflow yet. */
          const unreported = new Set<string>();
          /** The handoffs of the scopes that are not written down yet. */
          const handoffs = new Set<Promise<void>>();
          /** The failure of a durable write — a scope that is nowhere. */
          let scopeFailure: string | undefined;
          /**
           * Hand a scope over to the workflow and wait for the proof that it
           * is on the disk.
           *
           * The scope is known long before the graph gives its next event:
           * a command of the model may run for minutes, and the workflow must
           * be able to stop the tree of the agent even then.
           *
           * The failure of the write is NOT swallowed: a scope that is not on
           * the disk is a tree of processes that nobody could stop, and the
           * turn goes on only when the scope is on the disk.
           */
          const handOver = async (id: string): Promise<void> => {
            const handover = turn.onScope?.(id);
            if (!handover) return;
            handoffs.add(handover);
            try {
              await handover;
            } catch (error) {
              scopeFailure = `the scope ${id} of the run of the agent could not be written down — ${error instanceof Error ? error.message : String(error)}`;
              // The scope is lost: the turn does not go on. The graph and the
              // command of the model are stopped.
              controller.abort();
              throw error;
            } finally {
              handoffs.delete(handover);
            }
          };
          /**
           * Wait for the handoffs that are on the way — the scopes that are
           * not written down yet.
           *
           * A handoff that failed is raised: the turn does not go on with a
           * scope that nobody holds.
           */
          const awaitHandoffs = async (): Promise<void> => {
            const waited = await Promise.allSettled([...handoffs]);
            const failed = waited.find((one) => one.status === 'rejected');
            if (!failed || failed.status !== 'rejected') return;
            const reason =
              failed.reason instanceof Error ? failed.reason.message : String(failed.reason);
            throw new Error(scopeFailure ?? reason);
          };
          /** The cleanup of a run that could not be confirmed. */
          let unconfirmed: string | undefined;
          let reached = false;
          let outcome: CodingAgentOutcome = {
            kind: 'unknown',
            invocationId: turn.invocationId,
            threadId,
            submission: 'unknown',
          };
          try {
            if (closed) {
              // A closed runtime takes no new turn: the turn is refused
              // instead of running against a checkpointer that was released.
              outcome = {
                kind: 'failed',
                invocationId: turn.invocationId,
                threadId,
                submission: 'not_submitted',
                message: 'the runtime of the coding agent is closed',
              };
              return outcome;
            }
            if (state.cancelled) {
              // The turn was cancelled before it began: nothing of it ran,
              // and the runs of the agent are none. The turn ends here — it
              // never reaches the model and never touches the worktree.
              outcome = {
                kind: 'cancelled',
                invocationId: turn.invocationId,
                threadId,
                submission: 'not_submitted',
                scopes: [],
              };
              return outcome;
            }
            const backend = await (options.createSandbox ?? createAgentAccountSandbox)({
              runner: options.runner,
              worktree: binding.worktree,
              signal: controller.signal,
              onScope: (id: string): Promise<void> => {
                scopes.add(id);
                unreported.add(id);
                // The handoff is DURABLE: the workflow writes the scope down
                // and the answer of it is the proof that the scope is on the
                // disk. The runtime does not go on with a scope that nobody
                // holds — a scope that is lost is a tree of processes that
                // nobody could stop.
                return handOver(id);
              },
              // The state of a command of the model is written down by the
              // workflow: a command can have an effect outside of the
              // worktree, and the recovery of an interrupted turn reads the
              // state of the last command before it asks the turn again.
              onCommand: async (command: string, phase: 'intent' | 'completed'): Promise<void> => {
                const note = turn.onCommand?.(command, phase);
                if (!note) return;
                await note;
              },
              onUnconfirmed: (reason: string): void => {
                unconfirmed ??= reason;
              },
            });
            // The signal may have been aborted while the sandbox was made: the
            // turn does not start a graph that nobody asked for any more.
            if (controller.signal.aborted) {
              outcome = {
                // A scope that could not be written down is `unknown`: nobody
                // can say whether the tree of the agent is still there.
                kind: scopeFailure !== undefined ? 'unknown' : 'cancelled',
                invocationId: turn.invocationId,
                threadId,
                submission: 'not_submitted',
                ...(scopeFailure !== undefined ? { message: scopeFailure } : {}),
                scopes: [...scopes],
              };
              return outcome;
            }
            const saver = await saverOf(threadId);
            const graph = createGraph({
              model: options.model,
              backend,
              checkpointer: saver.saver,
              ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
            });
            const stream = await graph.stream(
              { messages: [{ role: 'user', content: turn.prompt }] },
              {
                configurable: { thread_id: threadId },
                streamMode: 'values',
                signal: controller.signal,
              },
            );
            let seen = 0;
            for await (const state_ of stream) {
              const messages = state_?.messages ?? [];
              const fresh = messages.slice(seen);
              seen = messages.length;
              if (fresh.length > 0) reached = true;
              // Every scope that is known is on the disk before the workflow
              // hears about the turn again.
              await awaitHandoffs();
              for (const event of eventsOf(fresh)) yield event;
              // The scopes of the runs of the agent are reported as they
              // appear: a stop that happens after the death of the CLI needs
              // the scope to stop the tree of the agent.
              for (const id of unreported) yield { kind: 'scope', id };
              unreported.clear();
            }
            // The scopes that the graph did not report are reported here: a
            // scope that nobody knows cannot be stopped.
            for (const id of unreported) yield { kind: 'scope', id };
            unreported.clear();
            // The end of the stream is not the end of the work: a run of the
            // agent whose cleanup could not be confirmed may still be there.
            // The turn is `unknown` then — nobody may claim that the work of
            // the agent is over.
            if (unconfirmed !== undefined) {
              outcome = {
                kind: 'unknown',
                invocationId: turn.invocationId,
                threadId,
                submission: reached ? 'submitted' : 'not_submitted',
                message: unconfirmed,
                scopes: [...scopes],
              };
            } else {
              outcome = {
                kind: controller.signal.aborted ? 'cancelled' : 'completed',
                invocationId: turn.invocationId,
                threadId,
                submission: reached ? 'submitted' : 'not_submitted',
                scopes: [...scopes],
              };
            }
          } catch (error) {
            // A turn that failed did not throw at the model: the failure is the
            // outcome of the turn, and the work may have reached the model.
            outcome = {
              // A scope that could not be written down is `unknown`: nobody
              // can say whether the tree of the agent is still there, and the
              // workflow asks the launcher about the scope before it asks a
              // new turn.
              kind:
                scopeFailure !== undefined
                  ? 'unknown'
                  : controller.signal.aborted
                    ? 'cancelled'
                    : 'failed',
              invocationId: turn.invocationId,
              threadId,
              submission: reached ? 'submitted' : 'unknown',
              message: scopeFailure ?? (error instanceof Error ? error.message : String(error)),
              scopes: [...scopes],
            };
          } finally {
            // The scopes of the turn are on the disk before the turn ends:
            // an outcome that is read without them is an outcome that lost
            // the way back to the tree of the agent.
            await Promise.allSettled([...handoffs]);
            if (scopeFailure !== undefined && outcome.kind === 'completed') {
              outcome = {
                ...outcome,
                kind: 'unknown',
                submission: 'unknown',
                message: scopeFailure,
              };
            }
            turn.signal?.removeEventListener('abort', onAbort);
            state.outcome = outcome;
            outcomes.set(turn.invocationId, outcome);
            running.delete(turn.invocationId);
            finish();
          }
          return outcome;
        })();
        state.generator = generator;
        return generator;
      },

      outcome(invocationId: CodingInvocationId): CodingAgentOutcome | undefined {
        return outcomes.get(invocationId);
      },

      async cancel(invocationId: CodingInvocationId): Promise<CodingAgentCancellation> {
        const state = running.get(invocationId);
        if (!state) {
          // The turn is gone — or it was never there. The outcome of the turn
          // is the proof of what happened to it: a turn that ended is over, a
          // turn nobody knows about is unknown, and a turn that failed or
          // that nobody can say anything about is NOT a proof that the work
          // of the agent is over.
          const ended = outcomes.get(invocationId);
          if (!ended) return 'unknown';
          return cancellationOf(ended);
        }
        state.controller.abort();
        // The mark of the cancellation is set BEFORE the state of the turn is
        // read: a consumer that starts the turn in this very moment must not
        // run the work of the agent.
        state.cancelled = true;
        if (state.started) {
          // A turn whose consumer stopped reading is suspended at its event:
          // it would never end on its own. The generator is released, so the
          // turn really ends and the answer of the stop is honest.
          if (state.generator) {
            await state.generator
              .return(undefined as unknown as CodingAgentOutcome)
              .catch(() => undefined);
          }
        } else {
          // A turn that nobody read never started: the body of it will never
          // run, and its `finally` — the place where a turn ends — will never
          // be reached. The turn is ended HERE, and it ends exactly once:
          // the promise of the end is resolved, the outcome is recorded, and
          // the invocation leaves the running map.
          endUnstarted(invocationId, {
            kind: 'cancelled',
            invocationId,
            threadId,
            submission: 'not_submitted',
            scopes: [],
          });
        }
        await state.done;
        const outcome = state.outcome;
        if (!outcome) return 'unknown';
        return cancellationOf(outcome);
      },
    };
  };

  /**
   * Bind a thread to a worktree — the binding is written down once.
   *
   * A thread that is bound already is compared: a thread that was bound to
   * another worktree is refused before anything runs.
   */
  const bindThread = async (
    threadId: CodingThreadId,
    binding: CodingAgentBinding,
  ): Promise<void> => {
    const stored = await readBinding(threadId, options.checkpointDir);
    if (stored) {
      const refusal = bindingRefusal(stored, binding);
      if (refusal) throw new Error(refusal);
      return;
    }
    // No binding on the disk: the thread was never bound — or its binding
    // was lost. A thread whose CHECKPOINT is there holds the history of the
    // work of the agent, and the worktree it belongs to cannot be proven
    // any more: the thread is not rebound, and the resume is refused. A
    // thread with no checkpoint at all is a new thread, and it is bound.
    if (await checkpointExists(threadId, options.checkpointDir)) {
      throw new Error(
        `The bindings of the thread '${threadId}' are not on the disk and its checkpoint is — the worktree of the thread cannot be proven, and the thread is not rebound to another one.`,
      );
    }
    await writeBinding(threadId, options.checkpointDir, storedOf(binding));
  };

  return {
    async start(binding: CodingAgentBinding, task: string): Promise<CodingAgentSession> {
      // The thread of the workflow is the workflow: the id of the thread is
      // the id of the workflow, and the checkpointer of the threads keeps them
      // apart.
      const threadId = binding.workflowId;
      if (task.trim() === '') {
        throw new Error('The task of a coding agent is not empty — the thread has no brief.');
      }
      await bindThread(threadId, binding);
      return sessionOf(threadId, binding);
    },

    async resume(
      threadId: CodingThreadId,
      binding: CodingAgentBinding,
    ): Promise<CodingAgentSession> {
      // The bindings of a thread do not change: a resume of a thread that is
      // bound to another worktree is a mistake, not a new thread.
      if (threadId !== binding.workflowId) {
        throw new Error(
          `The thread '${threadId}' is not the thread of the workflow '${binding.workflowId}'.`,
        );
      }
      // The binding of the thread is read and compared BEFORE the graph is
      // made: a thread that moved to another worktree is refused before the
      // sandbox and the model are touched.
      await bindThread(threadId, binding);
      return sessionOf(threadId, binding);
    },

    async close(): Promise<void> {
      closed = true;
      // The turns that run are stopped and waited for: the checkpointer of a
      // thread is released after the work of the agent is over, never while
      // it still uses it.
      const turns = [...running.entries()];
      // The wait is BOUNDED: a runtime whose graph ignores the abort of the
      // turn must not hold the command of the user for ever. A turn that does
      // not end in time is named, and the checkpointer of its thread is NOT
      // released — the generator of the turn may still use it.
      const bound = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
      for (const [, turn] of turns) {
        turn.controller.abort();
        // The mark of the cancellation: a turn that starts in this very
        // moment must not run the work of the agent.
        turn.cancelled = true;
      }
      // A turn that the consumer stopped reading is released: the close of
      // the runtime is one of the ways out of a turn, and a turn that is not
      // released holds the checkpointer of its thread. A generator that does
      // not let go of the turn in time is a turn that did not end.
      const released = await Promise.all(
        turns.map(async ([, turn]) => {
          // A turn that nobody read never started: it holds nothing, and
          // the generator of it is NOT returned — a returned generator ends
          // the turn with an empty answer, and the consumer that reads the
          // turn afterwards gets nothing instead of the outcome of it. The
          // turn is ended by `endUnstarted` below: the outcome is recorded,
          // and the consumer of it gets that outcome.
          if (!turn.started) return true;
          if (!turn.generator) return true;
          return within(
            turn.generator
              .return(undefined as unknown as CodingAgentOutcome)
              .catch(() => undefined),
            bound,
          );
        }),
      );
      // A turn that nobody read never started: there is nothing to wait for,
      // and its end is the end of the runtime. The invocation leaves the
      // running map with it, and its outcome is recorded: a turn that never
      // started sent nothing, and a caller that asks about it afterwards
      // gets the proof of that — the same one a cancel of it gives.
      const stuck: string[] = [];
      turns.forEach(([invocationId, turn], index) => {
        if (!turn.started) {
          endUnstarted(invocationId, {
            kind: 'cancelled',
            invocationId,
            threadId: turn.threadId,
            submission: 'not_submitted',
            scopes: [],
          });
        }
        if (!released[index]) stuck.push(invocationId);
      });
      // The checkpointer of every thread is released, and a release that
      // fails is reported: a cleanup that is not confirmed is not a cleanup.
      const failures: string[] = [];
      const busy = new Set(
        turns
          .filter(([invocationId]) => stuck.includes(invocationId))
          .map(([, turn]) => turn.threadId),
      );
      for (const [threadId, entry] of savers.entries()) {
        if (busy.has(threadId)) {
          failures.push(
            `the turn of the thread '${threadId}' did not end — its checkpointer was not released`,
          );
          // The saver STAYS in the map: the turn may end later, and a close
          // that comes after it releases the checkpointer of that thread. A
          // saver that is dropped from the map is a checkpointer that nobody
          // may close any more — the protection of a running graph would
          // become the loss of the possibility of the cleanup.
          continue;
        }
        try {
          await entry.close();
          // The checkpointer is released: it leaves the map, and it is not
          // released twice.
          savers.delete(threadId);
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error));
          // A release that failed STAYS in the map too: the release may be
          // tried again, and a saver that is dropped from the map is a
          // checkpointer that nobody may close any more.
        }
      }
      if (failures.length > 0) {
        throw new Error(
          `The checkpointer of the coding agent was not released: ${failures.join('; ')}`,
        );
      }
    },
  };
}
