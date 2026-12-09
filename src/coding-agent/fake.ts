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
   * The commit the work ended at.
   *
   * It is the outcome of the turn and NOT a binding: a binding is the
   * start of the run, and the end of the work is only known when the work
   * is over.
   */
  readonly headCommit?: string;
  /**
   * The scope of the run of the agent.
   *
   * The fake hands it over the way the runtime does: the caller writes it
   * down and the answer of it is awaited — a scope that is not written down
   * cannot be stopped.
   */
  readonly scope?: string;
  /**
   * The commands of the turn — the state of each of them, in the order the
   * agent hands it over.
   *
   * The fake hands the state of a command over the way the runtime does:
   * the caller writes it down and the answer of it is awaited. The agent may
   * run SEVERAL commands at once, and the script says which of them run
   * together.
   */
  readonly commands?: readonly {
    readonly command: string;
    readonly phase: 'intent' | 'completed';
  }[];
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

/** The state of one invocation of the fake. */
interface Invocation {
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
  /**
   * The completion of the turn.
   *
   * It is resolved when the turn is really over — the generator ran its
   * end, the outcome was recorded and the invocation left the running map.
   * It is the one truth about the end of a turn: a stop is confirmed only
   * when it is resolved.
   */
  readonly completion: Promise<void>;
  /** The events the consumer did not take yet. */
  readonly queue: CodingAgentEvent[];
  /** The outcome of the turn — it is there when the turn is over. */
  outcome: CodingAgentOutcome | undefined;
  /**
   * The turn is driven to its end.
   *
   * The source of the turn is advanced until it is done: the events it
   * produced on the way are kept for the consumer. A stop and a close use
   * it — the turn has to end before its end can be confirmed.
   */
  drive: () => Promise<void>;
}

/**
 * A snapshot of the bindings of a thread.
 *
 * The bindings of a thread do not change while it lasts. The object the
 * caller holds is copied and the copy is frozen, so a caller that mutates
 * its own object after the start does not change the bindings of a thread
 * that exists: `readonly` is a promise of the types, and the snapshot is
 * the promise of the runtime.
 */
function snapshotBinding(binding: CodingAgentBinding): CodingAgentBinding {
  return Object.freeze({ ...binding });
}

/**
 * Whether two bindings are the same.
 *
 * One comparison, in one place: the fields of a binding, in one order. A
 * resume of a thread that is bound to another worktree is a mistake, not a
 * new thread.
 */
function sameBinding(one: CodingAgentBinding, other: CodingAgentBinding): boolean {
  return (
    one.workflowId === other.workflowId &&
    one.repository === other.repository &&
    one.worktree === other.worktree &&
    one.baseCommit === other.baseCommit &&
    one.runtimeVersion === other.runtimeVersion
  );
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
  const running = new Map<CodingInvocationId, Invocation>();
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
      const headCommit = scripted?.headCommit;

      // The turn is registered before the first event: a stop that arrives
      // before the first `next()` still finds it.
      let release = (): void => {};
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      let complete = (): void => {};
      const completion = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const state: Invocation = {
        turn: scripted ?? {},
        invocationId: turn.invocationId,
        threadId: thread.threadId,
        stopped: false,
        release,
        waiting,
        completion,
        queue: [],
        outcome: undefined,
        drive: async () => undefined,
      };
      running.set(turn.invocationId, state);

      const finish = (kind: CodingAgentOutcomeKind): CodingAgentOutcome => {
        const outcome: CodingAgentOutcome = {
          kind,
          invocationId: turn.invocationId,
          threadId: thread.threadId,
          submission,
          ...(headCommit !== undefined ? { headCommit } : {}),
          ...(message !== undefined ? { message } : {}),
        };
        outcomes.set(turn.invocationId, outcome);
        running.delete(turn.invocationId);
        state.outcome = outcome;
        // The completion is confirmed here and not before: the outcome is
        // recorded and the invocation left the running map.
        complete();
        return outcome;
      };

      const source = (async function* (): AsyncGenerator<CodingAgentEvent, CodingAgentOutcome> {
        // The scope of the run is handed over before anything else: the
        // caller writes it down, and the answer of it is awaited.
        if (scripted?.scope !== undefined && turn.onScope !== undefined) {
          await turn.onScope(scripted.scope);
        }
        // The commands of the turn are handed over the way the runtime hands
        // them over: the state of each of them is written down and the
        // answer of the write is awaited.
        for (const one of scripted?.commands ?? []) {
          if (turn.onCommand !== undefined) {
            await turn.onCommand(one.command, one.phase);
          }
        }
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
          let onAbort: (() => void) | undefined;
          const aborted = new Promise<void>((resolve) => {
            if (turn.signal?.aborted === true) {
              resolve();
              return;
            }
            onAbort = () => resolve();
            turn.signal?.addEventListener('abort', onAbort, { once: true });
          });
          try {
            await Promise.race([waiting, aborted]);
          } finally {
            // The listener is removed when the turn ends: a signal that
            // lives long must not collect the listeners of the turns that
            // ended.
            if (onAbort !== undefined) turn.signal?.removeEventListener('abort', onAbort);
          }
          state.stopped = true;
          return finish(scripted.ambiguous === true ? 'unknown' : 'cancelled');
        }
        return finish(outcomeKind);
      })();

      // The pull of the source: one at a time, and the events go into the
      // queue of the invocation. The consumer takes the events from there,
      // and a stop takes them too — a generator that only its consumer can
      // advance cannot be confirmed stopped by anyone else.
      let pulling: Promise<void> | undefined;
      const pull = async (): Promise<void> => {
        pulling ??= source.next().then((result) => {
          pulling = undefined;
          if (result.done) {
            state.outcome = result.value;
          } else {
            state.queue.push(result.value);
          }
        });
        await pulling;
      };

      // The turn is driven to its end: the source runs until it is done,
      // and the events it produced on the way are kept for the consumer.
      const drive = async (): Promise<void> => {
        while (state.outcome === undefined) {
          await pull();
        }
      };
      state.drive = drive;

      // The stream of the consumer. The consumer may stop reading it at any
      // moment — a `break` or a `return()` — and the turn must not stay in
      // the running map: the read of a turn is over, and the turn is
      // stopped with it.
      //
      // The `finally` is the way out of every early end: the turn is
      // stopped, driven to its end and waited for, so the outcome is
      // recorded and the invocation leaves the running map. A turn that
      // cannot be driven to its end keeps the outcome `unknown` — the work
      // may have reached the model.
      //
      // A consumer that SIMPLY STOPS ASKING does not reach this `finally`:
      // the generator is suspended at the event it yielded. Nothing here
      // can see that, and nothing here may guess it — a turn that is quiet
      // is a turn that works, and a timer of inactivity would stop turns
      // that are only slow. Such a consumer owes the runtime a `return()`,
      // a `cancel()` or a `close()`: the ways out that the runtime can
      // confirm.
      return (async function* (): AsyncGenerator<CodingAgentEvent, CodingAgentOutcome> {
        try {
          for (;;) {
            const event = state.queue.shift();
            if (event !== undefined) {
              yield event;
              continue;
            }
            if (state.outcome !== undefined) {
              return state.outcome;
            }
            await pull();
          }
        } finally {
          if (state.outcome === undefined) {
            state.stopped = true;
            state.release();
            await state.drive();
            await state.completion;
          }
        }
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
      // The turn is driven to its end: a generator that waits for its
      // consumer cannot be confirmed stopped by anyone else, and the stop
      // of a turn that is suspended at an event has to reach the script.
      await state.drive();
      // The stop is confirmed only when the turn is really over: the
      // generator ran its end, the outcome was recorded and the invocation
      // left the running map. A turn that cannot be driven to its end is
      // not a confirmed stop.
      await state.completion;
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
      // The bindings are copied and frozen at the boundary: the thread that
      // exists is bound to them, not to the object the caller holds.
      const thread: FakeThread = {
        threadId: `thread-${counter}`,
        binding: snapshotBinding(binding),
        task,
      };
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
      if (!sameBinding(thread.binding, binding)) {
        throw new Error(`the bindings of the thread '${threadId}' do not change`);
      }
      return sessionOf(thread);
    },

    async close(): Promise<void> {
      // Closing the runtime stops the turns that run: a runtime that is
      // closed while a turn of it runs is a runtime that leaked it. The
      // outcome of a turn that cannot be confirmed stopped stays unknown —
      // the work may have reached the model.
      //
      // The runtime is closed FIRST: a turn that is asked for while the
      // close is at work belongs to a runtime that is on its way out, and
      // a close that comes twice is safe — the second one finds nothing
      // to stop.
      closed = true;
      const active = [...running.values()];
      for (const state of active) {
        state.stopped = true;
        state.release();
      }
      // Every active turn is driven to its end and waited for: a runtime
      // that is closed while a turn of it runs is a runtime that leaked it.
      await Promise.all(
        active.map(async (state) => {
          await state.drive();
          await state.completion;
        }),
      );
    },
  };
}
