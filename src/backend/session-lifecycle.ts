import {
  killSession,
  sessionIdIn,
  stateOfSession,
  stopSession,
  waitForStoppedSession,
} from './launcher-client.js';
import type { ProcessRunner, SessionState } from './process-runner.js';

/**
 * The state of the launch of a run.
 *
 * The launch and the scope of a session are two different things, and the
 * stop of a run depends on which one it is:
 *
 * - `starting` — the launcher has not published the id of its scope yet:
 *   the launch has not reached a scope, and there is no scope to name.
 *   The launcher itself is stopped — it is a host-side program of the
 *   developer — and the scope, if there is one, is not confirmed.
 * - `running` — the scope exists: the id of the session is known, and the
 *   stop of the run goes through the scope of the session.
 * - `failed` — the launch is over and it never reached a scope: the
 *   launcher ended without publishing the id, and the scope of such a
 *   launch — if the launcher created one and never named it — is not
 *   confirmed. The state is not final in one case: a launcher that
 *   publishes the id **while it is on its way out** reaches its scope
 *   after all, and the state is `running` again — the scope is the truth,
 *   and a scope that is named can be stopped.
 *
 * It is ONE state, and it is read through a function: the state is written
 * by the handshake and by the stops, and a read that the compiler could
 * narrow would believe a state that the run has already moved on from.
 */
export type LaunchState =
  | { kind: 'starting' }
  | { kind: 'running'; sessionId: string }
  | { kind: 'failed'; error: string };

/**
 * The state of the scope of the session — the lifecycle of a run.
 *
 * It is a state machine, and the transitions are the lifecycle of a run:
 *
 * - `starting` — the launcher has not published the id of the scope yet,
 *   and there is no scope to name.
 * - `running` — the scope is alive and holds the tree of the run, and
 *   no stop was asked for it.
 * - `stopping` — a stop was asked for and the scope is still there: the
 *   state after the stop is not known yet.
 * - `stopped` — the scope is stopped, and the state AFTER the stop says
 *   so. The state is final: a scope that was stopped stays stopped.
 * - `unknown` — the scope could not be asked, and nothing is confirmed.
 *
 * The rule the states exist for: the scope is the unit of the cleanup and
 * the group of the processes is not. A descendant that left the group is
 * still in the scope, so the death of the group moves this machine not at
 * all.
 */
export type ScopeState = 'starting' | 'running' | 'stopping' | 'stopped' | 'unknown';

/**
 * The lifecycle of the session of a run.
 *
 * It owns the **handshake** (the id of the scope is published by the
 * launcher on the stderr of the run, before the program of the agent
 * starts), the **state of the launch**, the **state of the scope** and the
 * **stops** of that scope. Nothing else in the runner of the account reads
 * the id of the session or the state of the scope: one owner, one state.
 */
export interface SessionLifecycle {
  /**
   * The handshake: the stderr of the run is watched for the id of the
   * scope. The FIRST line of that shape is the one of the launcher — the
   * launcher publishes it before the program of the agent starts — and a
   * line that the program writes later is never taken.
   */
  observe(chunk: string): void;
  /** The state of the launch, as it is NOW. */
  launch(): LaunchState;
  /**
   * The state of the launch, waited for a bounded moment.
   *
   * The wait is bounded: a launcher that never publishes the id does not
   * hold the stop of the run for ever.
   */
  waitForLaunch(ms: number): Promise<LaunchState>;
  /**
   * The launch is over and it never reached a scope.
   *
   * The message is the one the run reports: the scope of a launch that
   * failed is not confirmed, and nobody outside the launcher knows its id.
   */
  failed(error: string): void;
  /** The id of the session, when the launch reached a scope. */
  sessionId(): string | undefined;
  /** The graceful stop of the scope — the state AFTER it is the evidence. */
  stopScope(): Promise<void>;
  /** The hard stop of the scope — the launcher kills the tree of the run. */
  killScope(): Promise<void>;
  /**
   * The cleanup of a run that ended on its own.
   *
   * It stops the scope, and it asks for the hard stop of it when the
   * launcher offers that verb. It returns the message of a cleanup that
   * could not be confirmed, and nothing when the scope is stopped.
   */
  settle(hardStop: boolean): Promise<string | undefined>;
  /** The state of the scope, for the report of the run. */
  scope(): SessionState;
}

/** How often the id of the scope of a launch is polled while it is waited for. */
const LAUNCH_POLL_MS = 50;

/**
 * The lifecycle of the session of a run.
 *
 * The launcher of the account is the program that answers the session API,
 * and the host runner is the one that starts it: the launcher is a
 * host-side program of the developer, and the scope it created holds the
 * tree of the run.
 */
export function createSessionLifecycle(options: {
  /** The launcher of the account — the program that answers the session API. */
  program: string;
  /** The runner of the host-side programs. */
  host: ProcessRunner;
}): SessionLifecycle {
  const { program, host } = options;
  /** The state of the launch — the handshake writes it. */
  let launch: LaunchState = { kind: 'starting' };
  /** The state of the scope — the stops write it. */
  let scopeState: ScopeState = 'starting';
  /** The lines of the stderr that are not a whole line yet. */
  let pending = '';

  /**
   * Record the state the launcher answered with.
   *
   * The scope is the evidence of the cleanup: `stopped` is a cleanup, and
   * `running` and `unknown` are not. The transition is one way — a scope
   * that was stopped stays stopped, and a stop that is late cannot un-stop
   * a scope that another stop already stopped.
   */
  const scopeIs = (state: SessionState): void => {
    if (scopeState === 'stopped') return;
    if (state === 'stopped') {
      scopeState = 'stopped';
      return;
    }
    if (state === 'unknown') {
      scopeState = 'unknown';
      return;
    }
    // A scope that is being stopped and is still there is still being
    // stopped: the stop is on its way, and the state of the scope is the
    // only evidence of the cleanup.
    if (scopeState !== 'stopping') scopeState = 'running';
  };

  /**
   * A stop of the scope was asked for.
   *
   * The state after it is not known yet: a scope that is being stopped is
   * not a scope that is stopped. A scope that was stopped stays stopped.
   */
  const scopeStopping = (): void => {
    if (scopeState === 'stopped') return;
    scopeState = 'stopping';
  };

  /**
   * The state of the scope, as it is NOW.
   *
   * The read goes through a function: the state is written by the stops,
   * and a read that the compiler could narrow would believe a state that
   * the stops have already moved on from.
   */
  const scopeOf = (): ScopeState => scopeState;

  /**
   * The state the report of the run carries.
   *
   * A scope that is being stopped is not a scope that is stopped: only the
   * state AFTER a stop is the evidence of the cleanup.
   */
  const publicState = (): SessionState =>
    scopeState === 'stopped' ? 'stopped' : scopeState === 'unknown' ? 'unknown' : 'running';

  /** The id of the scope, when the launch reached one. */
  const id = (): string | undefined => (launch.kind === 'running' ? launch.sessionId : undefined);

  return {
    observe(chunk: string): void {
      // The observer stays alive while the launch is `failed`: the
      // launcher publishes the id of its scope while it is on its way out,
      // and a scope that can be named is a scope that can be stopped. The
      // launch was given up on, but the scope it created is still there —
      // and the cleanup of it is still possible.
      if (launch.kind === 'running') return;
      pending += chunk;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const published = sessionIdIn(line);
        if (published === undefined) continue;
        // The scope exists: the lifecycle of the run is bound to it.
        // The launch that was given up on reaches its scope after all,
        // and the state says so: the scope is the truth, and a scope
        // that is named can be stopped.
        launch = { kind: 'running', sessionId: published };
        if (scopeState !== 'stopped' && scopeState !== 'stopping') scopeState = 'running';
        return;
      }
    },
    launch(): LaunchState {
      return launch;
    },
    async waitForLaunch(ms: number): Promise<LaunchState> {
      const deadline = Date.now() + ms;
      while (launch.kind === 'starting' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_MS));
      }
      return launch;
    },
    failed(error: string): void {
      if (launch.kind !== 'starting') return;
      launch = { kind: 'failed', error };
      // The scope of a launch that failed is not confirmed: the launcher
      // may have created one and never named it.
      scopeIs('unknown');
    },
    sessionId(): string | undefined {
      return id();
    },
    async stopScope(): Promise<void> {
      const session = id();
      if (session === undefined) return;
      scopeStopping();
      scopeIs(await stopSession(host, program, session));
    },
    async killScope(): Promise<void> {
      const session = id();
      if (session === undefined) return;
      scopeStopping();
      scopeIs(await killSession(host, program, session));
    },
    async settle(hardStop: boolean): Promise<string | undefined> {
      const session = id();
      if (session === undefined) {
        // The launch never reached a scope: the launcher published no id,
        // and the scope of the run — if there is one — cannot be named.
        if (launch.kind === 'failed') return launch.error;
        scopeIs('unknown');
        return 'the launcher published no session id — the launch never reached a scope of the launcher, so the cleanup of the invocation is not confirmed';
      }
      if (scopeOf() !== 'stopped') {
        // A scope that was stopped is deactivating for a moment: it is
        // waited for, because a scope that is reported as running right
        // after the stop is a scope that has not finished stopping — not
        // one that never stops.
        //
        // The state of the scope says what is owed: a scope that is being
        // stopped has a stop on its way, and a scope that is running was
        // never stopped at all.
        const stopping = scopeOf() === 'stopping';
        const state = stopping
          ? await waitForStoppedSession(host, program, session)
          : await stateOfSession(host, program, session);
        scopeIs(state);
        if (scopeOf() !== 'stopped' && !stopping) {
          // The scope was never stopped: it is stopped now, and the state
          // after the stop is the evidence.
          scopeStopping();
          scopeIs(await stopSession(host, program, session));
        }
      }
      if (scopeOf() !== 'stopped' && hardStop) {
        // The hard stop of a scope: the launcher kills the tree of the run
        // itself, so a descendant that left the group of the processes and
        // ignores the SIGTERM goes with it. The state AFTER the kill is the
        // evidence — an unknown state is never a cleanup.
        scopeStopping();
        scopeIs(await killSession(host, program, session));
      }
      if (scopeOf() !== 'stopped') {
        return `the session ${session} is ${publicState()} — the cleanup of the invocation is not confirmed`;
      }
      return undefined;
    },
    scope(): SessionState {
      return publicState();
    },
  };
}
