import type {
  CodingAgent,
  CodingAgentBinding,
  CodingAgentCancellation,
  CodingAgentEvent,
  CodingAgentOutcome,
  CodingAgentOutcomeKind,
  CodingAgentSession,
  CodingAgentTurn,
  CodingInvocationId,
  CodingSubmission,
  CodingThreadId,
} from './contract.js';

/**
 * The script of one turn of the fake.
 *
 * The fake answers what it is told to answer, and nothing else: the script
 * of the turn says which events it streams and how it ends.
 */
export interface FakeTurn {
  /** The events of the turn, in the order they are streamed. */
  readonly events?: readonly CodingAgentEvent[];
  /** How the turn ends — `completed` by default. */
  readonly outcome?: CodingAgentOutcomeKind;
  /** The message of a failure or a stop. */
  readonly message?: string;
  /** Whether the turn reached the model — `submitted` by default. */
  readonly submission?: CodingSubmission;
  /**
   * The turn waits for a stop: it never ends by itself.
   *
   * It is the turn that a cancellation can catch — the one that is still
   * running when the workflow asks for the stop.
   */
  readonly waits?: boolean;
  /**
   * The stop of the turn cannot be confirmed.
   *
   * The turn may have reached the model, and the work it did may be half
   * done: the answer of the stop is `unknown` and the outcome of the turn
   * is `unknown` too.
   */
  readonly ambiguous?: boolean;
}

/** The options of the fake. */
export interface FakeCodingAgentOptions {
  /**
   * The turns of the fake, in the order they are asked for.
   *
   * A turn that is asked for and not scripted fails — the fake never invents
   * an answer.
   */
  readonly turns?: readonly FakeTurn[];
}

/** A thread the fake was asked for. */
export interface FakeThread {
  /** The identity of the thread. */
  readonly threadId: CodingThreadId;
  /** The bindings of the thread. */
  readonly binding: CodingAgentBinding;
  /** The task the thread was started with. */
  readonly task: string;
}

/** The fake of a coding agent — deterministic, for the tests of the workflow. */
export interface FakeCodingAgent extends CodingAgent {
  /** The threads the fake was asked for, in the order they were started. */
  readonly threads: readonly FakeThread[];
  /** The prompts of the turns, in the order they were asked for. */
  readonly prompts: readonly string[];
  /** Whether the runtime was closed. */
  readonly closed: boolean;
}

/** The state of one running turn of the fake. */
interface Running {
  /** The script of the turn. */
  readonly turn: FakeTurn;
  /** The id of the invocation. */
  readonly invocationId: CodingInvocationId;
  /** The thread the turn belongs to. */
  readonly threadId: CodingThreadId;
  /** The stop was asked for. */
  stopped: boolean;
  /** The end of the turn — the stop that releases it. */
  readonly release: () => void;
  /** The promise the generator waits on. */
  readonly waiting: Promise<void>;
}

/**
 * The deterministic fake of a coding agent.
 *
 * It is the answer of the workflow tests: the same script always gives the
 * same events, the same outcome and the same answers about a stop. Nothing
 * of it is random and nothing of it waits for a clock.
 */
export function createFakeCodingAgent(options: FakeCodingAgentOptions = {}): FakeCodingAgent {
  /** The script of the turns — the queue of the turns that are asked for. */
  const script = [...(options.turns ?? [])];
  /** The threads of the fake. */
  const threads: FakeThread[] = [];
  /** The prompts of the turns. */
  const prompts: string[] = [];
  /** The turns that run — the ones a stop can catch. */
  const running = new Map<CodingInvocationId, Running>();
  /** The outcomes of the turns that ended. */
  const outcomes = new Map<CodingInvocationId, CodingAgentOutcome>();
  /** Whether the runtime was closed. */
  let closed = false;
  /** The number of the threads — the id of the next one. */
  let counter = 0;

  /** The session of one thread of the fake. */
  const sessionOf = (thread: FakeThread): CodingAgentSession => ({
    threadId: thread.threadId,
    binding: thread.binding,

    run(turn: CodingAgentTurn): AsyncGenerator<CodingAgentEvent, CodingAgentOutcome> {
      if (closed) throw new Error('the runtime of the fake is closed');
      // The identity of an invocation is unique: a turn that reuses the id
      // of a turn that is running or that ended is a mistake of the caller,
      // and the fake refuses it instead of overwriting the entry of the
      // other turn — the outcome of the first turn would be lost.
      if (running.has(turn.invocationId) || outcomes.has(turn.invocationId)) {
        throw new Error(`the invocation '${turn.invocationId}' is already known`);
      }
      prompts.push(turn.prompt);
      // The script of the turn: the next one of the queue. A turn that is
      // not scripted fails — the fake never invents an answer.
      const scripted = script.shift();
      const outcomeKind = scripted?.outcome ?? (scripted === undefined ? 'failed' : 'completed');
      const submission =
        scripted?.submission ?? (scripted === undefined ? 'not_submitted' : 'submitted');
      const message =
        scripted?.message ??
        (scripted === undefined ? 'the fake has no turn for this request' : undefined);

      // The turn is registered before the first event: a stop that arrives
      // before the first `next()` still finds it.
      let release = (): void => {};
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const state: Running = {
        turn: scripted ?? {},
        invocationId: turn.invocationId,
        threadId: thread.threadId,
        stopped: false,
        release,
        waiting,
      };
      running.set(turn.invocationId, state);

      const finish = (kind: CodingAgentOutcomeKind): CodingAgentOutcome => {
        const outcome: CodingAgentOutcome = {
          kind,
          invocationId: turn.invocationId,
          threadId: thread.threadId,
          submission,
          ...(message !== undefined ? { message } : {}),
        };
        outcomes.set(turn.invocationId, outcome);
        running.delete(turn.invocationId);
        return outcome;
      };

      return (async function* (): AsyncGenerator<CodingAgentEvent, CodingAgentOutcome> {
        for (const event of scripted?.events ?? []) {
          if (state.stopped) break;
          yield event;
        }
        if (state.stopped) {
          // The turn was stopped: the outcome is the one of the stop, and an
          // ambiguous turn is an unknown one — the work may have run.
          return finish(scripted?.ambiguous === true ? 'unknown' : 'cancelled');
        }
        if (scripted?.waits === true) {
          // The turn waits for a stop. The abort of the turn is a stop too.
          const aborted = new Promise<void>((resolve) => {
            if (turn.signal?.aborted === true) {
              resolve();
              return;
            }
            turn.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          await Promise.race([waiting, aborted]);
          state.stopped = true;
          return finish(scripted.ambiguous === true ? 'unknown' : 'cancelled');
        }
        return finish(outcomeKind);
      })();
    },

    outcome(invocationId: CodingInvocationId): CodingAgentOutcome | undefined {
      return outcomes.get(invocationId);
    },

    async cancel(invocationId: CodingInvocationId): Promise<CodingAgentCancellation> {
      const state = running.get(invocationId);
      if (state === undefined) {
        // The turn is gone — or it was never there. A turn that ended is
        // stopped; a turn nobody knows about is unknown.
        return outcomes.has(invocationId) ? 'stopped' : 'unknown';
      }
      state.stopped = true;
      state.release();
      // An ambiguous turn may have reached the model: nobody can confirm
      // that the stop got there.
      return state.turn.ambiguous === true ? 'unknown' : 'stopped';
    },
  });

  return {
    get threads(): readonly FakeThread[] {
      return threads;
    },
    get prompts(): readonly string[] {
      return prompts;
    },
    get closed(): boolean {
      return closed;
    },

    async start(binding: CodingAgentBinding, task: string): Promise<CodingAgentSession> {
      if (closed) throw new Error('the runtime of the fake is closed');
      counter += 1;
      const thread: FakeThread = { threadId: `thread-${counter}`, binding, task };
      threads.push(thread);
      return sessionOf(thread);
    },

    async resume(
      threadId: CodingThreadId,
      binding: CodingAgentBinding,
    ): Promise<CodingAgentSession> {
      if (closed) throw new Error('the runtime of the fake is closed');
      const thread = threads.find((candidate) => candidate.threadId === threadId);
      if (thread === undefined) throw new Error(`the fake has no thread '${threadId}'`);
      // The bindings of a thread do not change: a resume of a thread that is
      // bound to another worktree is a mistake, not a new thread.
      if (JSON.stringify(thread.binding) !== JSON.stringify(binding)) {
        throw new Error(`the bindings of the thread '${threadId}' do not change`);
      }
      return sessionOf(thread);
    },

    async close(): Promise<void> {
      closed = true;
    },
  };
}
