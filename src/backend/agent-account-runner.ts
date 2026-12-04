import { stat } from 'node:fs/promises';
import path from 'node:path';
import { nodeProcessRunner, type ProcessRunner } from './process-runner.js';

/**
 * The launcher of the agent account.
 *
 * The launcher is a trusted host-side program: it drops the process it
 * starts to the account of the agent and hands back its exit status. The
 * program that runs under the account is the agent-controlled one — it is
 * never started as the developer.
 */
export const AGENT_ACCOUNT_COMMAND = 'agent-account';

/**
 * The environment variable that turns the agent account off.
 *
 * It is the explicit opt-out of a developer who runs the CLI outside the
 * isolation. There is no silent fallback: a launcher that is missing is a
 * failure of the run, not a run of the program as the developer.
 */
export const AGENT_ACCOUNT_ENV = 'TEN_X_CHAT_AGENT_ACCOUNT';

/** The value of the variable that turns the agent account off. */
const OFF = 'off';

/** How long the account may take to signal its own group. */
const KILL_TIMEOUT_MS = 10_000;

/** The signal of `/bin/kill` for a signal of Node.js. */
const KILL_SIGNAL: Record<string, string> = { SIGTERM: 'TERM', SIGKILL: 'KILL' };

/** The options of the runner of the agent account. */
export interface AgentAccountRunnerOptions {
  /** The launcher of the account — `agent-account` on the PATH by default. */
  command?: string;
  /**
   * The runner that starts the launcher — the native one by default.
   *
   * The launcher is the boundary itself and runs as the developer: it is
   * trusted host-side. The program it starts runs as the agent.
   */
  hostRunner?: ProcessRunner;
}

/**
 * The runner of the agent-controlled processes.
 *
 * Every program runs under the account of the agent:
 *
 * - the launcher leads a process group of its own, so the invocation has a
 *   group of its own and the cleanup of it has exactly one target;
 * - the group is signalled **through the account**: the developer may not
 *   signal the processes of the account (the group is led by a `sudo` of
 *   the host), and the account owns the processes in it;
 * - a launcher that is not there is a failure — the program is never
 *   started as the developer.
 *
 * The descriptor of a program does not survive the handover to the account,
 * so a program is started by its path there: the guarantee of the file that
 * answers is the one of the shared toolchain, and the caller checks the
 * contents of the file around the run.
 */
export function createAgentAccountRunner(options: AgentAccountRunnerOptions = {}): ProcessRunner {
  const command = options.command ?? AGENT_ACCOUNT_COMMAND;
  const host = options.hostRunner ?? nodeProcessRunner;
  /** The launcher that was resolved — the program that opens the account. */
  let launcher: string | undefined;

  /**
   * The launcher of the account, resolved once.
   *
   * A launcher that is not there is a failure of the run: the process is not
   * started at all, so nothing runs as the developer by accident.
   */
  const resolveLauncher = async (): Promise<string> => {
    if (launcher !== undefined) return launcher;
    // A launcher that is named by its path is that path; a launcher that is
    // named by its name is looked up in the PATH of the developer.
    const candidates = command.includes(path.sep)
      ? [path.resolve(command)]
      : (process.env.PATH ?? '')
          .split(path.delimiter)
          .filter((dir) => dir !== '')
          .map((dir) => path.join(dir, command));
    for (const candidate of candidates) {
      try {
        const info = await stat(candidate);
        if (info.isFile()) {
          launcher = candidate;
          return launcher;
        }
      } catch {
        // The next candidate may hold the launcher.
      }
    }
    throw new Error(
      `The agent account launcher '${command}' is not there — the agent-controlled processes cannot run. ` +
        `Install the launcher of the agent isolation, or set ${AGENT_ACCOUNT_ENV}=${OFF} to run them as the developer.`,
    );
  };

  /**
   * Signal the group of the invocation through the account.
   *
   * The signal is best-effort: a group that outlives it is reported as an
   * orphan, and the report says that the cleanup is not confirmed.
   */
  const killGroup = (pgid: number, signal: NodeJS.Signals): void => {
    const name = KILL_SIGNAL[signal];
    if (name === undefined) return;
    void (async () => {
      const program = await resolveLauncher();
      await host.run(program, ['run', '--', '/bin/kill', `-${name}`, `-${pgid}`], {
        timeoutMs: KILL_TIMEOUT_MS,
      });
    })().catch(() => undefined);
  };

  return {
    // The descriptor of the program does not survive the handover: the
    // program is started by its path under the account.
    descriptorExecution: false,
    run(command, args, runOptions = {}) {
      return (async () => {
        const program = await resolveLauncher();
        // The argv of the agent program is handed over as it is: the
        // launcher runs it without a shell, so a prompt or a path is never
        // interpolated into a command line.
        return host.run(program, ['run', '--', command, ...args], {
          ...(runOptions.timeoutMs !== undefined ? { timeoutMs: runOptions.timeoutMs } : {}),
          ...(runOptions.input !== undefined ? { input: runOptions.input } : {}),
          ...(runOptions.signal ? { signal: runOptions.signal } : {}),
          ...(runOptions.cwd ? { cwd: runOptions.cwd } : {}),
          killGroup,
        });
      })();
    },
  };
}

/** Whether the agent account is turned off — the explicit opt-out. */
export function agentAccountDisabled(): boolean {
  return (process.env[AGENT_ACCOUNT_ENV] ?? '').trim().toLowerCase() === OFF;
}

/**
 * The runner of the agent-controlled processes.
 *
 * The agent account is the default: a program that an agent controls runs as
 * the account, never as the developer. `TEN_X_CHAT_AGENT_ACCOUNT=off` is the
 * explicit opt-out of a developer — a launcher that is missing is a failure
 * of the run, not a silent fallback to the host runner.
 */
export function defaultProcessRunner(): ProcessRunner {
  return agentAccountDisabled() ? nodeProcessRunner : createAgentAccountRunner();
}
