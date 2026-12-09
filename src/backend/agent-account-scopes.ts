import {
  killSession,
  launcherSessionCapability,
  resolveLauncher,
  stateOfSession,
  stopSession,
} from './launcher-client.js';
import { nodeProcessRunner } from './process-runner.js';

/**
 * The scopes of the launcher — the units of the cleanup of the runs of the
 * agent.
 *
 * A scope holds the whole tree of a run: a descendant that left the group of
 * the processes is still in it, and the group is not a substitute for it.
 * The scope is therefore the unit of the cleanup, and the state AFTER a stop
 * is the evidence of it — `unknown` is never `stopped`.
 */
export interface AgentAccountScopes {
  /** The state of a scope — `unknown` when the launcher cannot say. */
  state(id: string): Promise<'running' | 'stopped' | 'unknown'>;
  /**
   * Stop a scope — the state AFTER the stop is the evidence.
   *
   * The hard stop is asked for when the launcher offers it: the graceful
   * stop waits for the own timeout of the unit of the launcher, and a
   * program that ignores the SIGTERM keeps the scope alive for that whole
   * timeout.
   */
  stop(id: string): Promise<'running' | 'stopped' | 'unknown'>;
}

/** The options of the scopes of the launcher. */
export interface AgentAccountScopesOptions {
  /** The launcher of the account — the one of the PATH by default. */
  command?: string;
}

/**
 * The scopes of the launcher of the account of the agent.
 *
 * The launcher is a host-side program of the developer: the scopes are asked
 * for and stopped as the developer, and never under the account of the agent —
 * the account may not signal the processes of the developer.
 */
export function createAgentAccountScopes(
  options: AgentAccountScopesOptions = {},
): AgentAccountScopes {
  /** The launcher that was resolved and checked — it is resolved once. */
  let launcher: Promise<string> | undefined;
  /** Whether the launcher offers the hard stop of a scope. */
  let hardStop: Promise<boolean> | undefined;

  const program = (): Promise<string> => {
    launcher ??= resolveLauncher(options.command).then((trust) => {
      if (!trust.trusted) {
        throw new Error(
          `The launcher of the agent account is not usable — ${trust.problems.join('; ')}. ` +
            'The scopes of the runs of the agent cannot be asked.',
        );
      }
      return trust.path;
    });
    return launcher;
  };

  const offersHardStop = (): Promise<boolean> => {
    // The capabilities of the launcher are read by the client of the
    // launcher — one answer for every caller of it, and the run of an agent
    // and the recovery of a scope cannot understand it in two ways.
    hardStop ??= program().then(
      async (path) => (await launcherSessionCapability(nodeProcessRunner, path)).hardStop,
    );
    return hardStop;
  };

  return {
    async state(id: string): Promise<'running' | 'stopped' | 'unknown'> {
      try {
        const path = await program();
        return await stateOfSession(nodeProcessRunner, path, id);
      } catch {
        // Nobody can say: the scope is unknown, and an unknown scope is never
        // a stopped one.
        return 'unknown';
      }
    },

    async stop(id: string): Promise<'running' | 'stopped' | 'unknown'> {
      try {
        const path = await program();
        const stopped = await stopSession(nodeProcessRunner, path, id);
        if (stopped === 'stopped') return 'stopped';
        // The graceful stop did not end the scope: the hard stop of it is
        // asked for when the launcher offers that verb.
        if (await offersHardStop()) {
          return await killSession(nodeProcessRunner, path, id);
        }
        return stopped;
      } catch {
        return 'unknown';
      }
    },
  };
}
