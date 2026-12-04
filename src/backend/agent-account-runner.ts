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

/** How long the account may take to stop an invocation. */
const STOP_TIMEOUT_MS = 10_000;

/** How long the probe of the launcher may take. */
const PROBE_TIMEOUT_MS = 15_000;

/** The signal of `/bin/kill` for a signal of Node.js. */
const KILL_SIGNAL: Record<string, string> = { SIGTERM: 'TERM', SIGKILL: 'KILL' };

/**
 * The line of the launcher that names the unit of a launch.
 *
 * The launcher owns the lifecycle of a run: it names the systemd scope that
 * holds the tree of the launch, and that scope is what is stopped when the
 * run is cancelled. The name is in the diagnostics of the launcher, because
 * the launcher is the one that knows it.
 */
const SCOPE_LINE = /systemd scope:\s*(\S+)/;

/** The line of the launcher that names the filesystem isolation it used. */
const ISOLATION_LINE = /filesystem isolation:\s*(\S+)/;

/**
 * The command the launcher names to stop its own scope.
 *
 * The scope of a launch lives in the user manager of the AGENT, and a
 * manager answers one user and nobody else: the scope cannot be stopped from
 * the outside. The launcher knows the command that stops it — the transition
 * the launch itself uses — and it names it in its diagnostics. The runner of
 * the account runs THAT command, so the lifecycle of a run stays the contract
 * of the launcher.
 */
const STOP_HINT_LINE = /stop it with `([^`]+)`/;

/**
 * The argv of the command that stops a scope.
 *
 * The hint of the launcher is a command line, and it is checked before it is
 * run: it must stop the scope it was named for, and it must do it through the
 * transition of the account. A hint that says anything else is refused — a
 * diagnostic of a program is not a command the program may run.
 */
function stopCommandOf(hint: string, scope: string): string[] | undefined {
  const argv = hint
    .trim()
    .split(/\s+/)
    .filter((word) => word !== '');
  if (argv.length < 4) return undefined;
  const sudo = argv[0];
  if (sudo !== 'sudo' && !sudo.endsWith('/sudo')) return undefined;
  // The transition of the account: the scope is the unit of the account.
  if (!argv.some((word) => word.startsWith('--user='))) return undefined;
  const stop = argv.indexOf('stop');
  if (stop < 1) return undefined;
  if (!argv.includes('systemctl') || !argv.includes('--user')) return undefined;
  // The scope that is stopped is the scope of the launch.
  if (argv[argv.length - 1] !== scope) return undefined;
  return argv;
}

/**
 * What the launcher of the account can do.
 *
 * The launcher publishes no version, so its contract is pinned by what it
 * does — the doctor measures it and names the level of the isolation the
 * machine has.
 */
export interface AgentAccountCapabilities {
  /** The launcher is there. */
  present: boolean;
  /**
   * The launcher names a systemd scope — the unit of the lifecycle of a run.
   *
   * With a scope the tree of the launch is stopped as a unit; without one
   * the cleanup falls back to the process group of the invocation.
   */
  scope: boolean;
  /**
   * The launcher reads the manifest of a project — the project isolation.
   *
   * The manifest and the root-owned host policy decide what the agent may
   * run and what it may see; the launcher of this repository asks for the
   * project of the run when the machine has one.
   */
  project: boolean;
  /** The filesystem isolation the launcher reports (bubblewrap, …). */
  isolation?: string;
}

/** The options of the probe of the launcher. */
export interface AgentAccountProbeOptions {
  /** The launcher of the account — `agent-account` on the PATH by default. */
  command?: string;
  /** The runner that starts the launcher — the native one by default. */
  runner?: ProcessRunner;
}

/**
 * Measure the launcher of the account.
 *
 * The probe starts the launcher once with a trivial program: it asks no
 * model, it changes nothing, and it says what the launcher can do — the
 * scope of a launch, the manifest of a project and the filesystem isolation
 * it used.
 */
export async function probeAgentAccount(
  options: AgentAccountProbeOptions = {},
): Promise<AgentAccountCapabilities> {
  const command = options.command ?? AGENT_ACCOUNT_COMMAND;
  const runner = options.runner ?? nodeProcessRunner;
  let present = false;
  let scope = false;
  let project = false;
  let isolation: string | undefined;
  try {
    let helpLive = '';
    const help = await runner.run(command, ['run', '--help'], {
      timeoutMs: PROBE_TIMEOUT_MS,
      onStderr: (chunk) => {
        helpLive += chunk;
      },
    });
    present = true;
    project = /(?:^|[\s[])--project(?:[=\s]|$)/m.test(
      `${help.stdout}\n${help.stderr}\n${helpLive}`,
    );
    // The launcher names the scope and the isolation of the launch while
    // it runs, so the probe watches the live stderr too.
    let live = '';
    const probe = await runner.run(command, ['run', '--', '/bin/true'], {
      timeoutMs: PROBE_TIMEOUT_MS,
      onStderr: (chunk) => {
        live += chunk;
      },
    });
    const diagnostics = `${probe.stdout}\n${probe.stderr}\n${live}`;
    scope = SCOPE_LINE.test(diagnostics);
    isolation = ISOLATION_LINE.exec(diagnostics)?.[1];
  } catch {
    // A launcher that is not there is a launcher that is not there: the
    // probe reports that, and the doctor names it.
  }
  return { present, scope, project, ...(isolation ? { isolation } : {}) };
}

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
 * - the lifecycle of the run belongs to the launcher: the scope it names is
 *   the unit that is stopped, in ONE operation, through the account;
 * - a launcher without a scope leaves the group of the invocation as the
 *   unit — the signal goes through the account too, because the developer
 *   may not signal the processes of the account;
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
   * Stop an invocation through the account.
   *
   * THE UNIT OF THE LIFECYCLE IS THE SCOPE of the launcher, when it names
   * one: the scope holds the tree of the launch, and stopping it terminates
   * that tree as a unit — one operation, and the runner AWAITS it.
   *
   * The scope lives in the user manager of the AGENT, and a manager answers
   * one user and nobody else: the stop is the command the LAUNCHER names for
   * it — the transition the launch itself uses. The lifecycle of a run is
   * therefore the contract of the launcher and nothing else.
   *
   * A launcher without a scope (an older one) leaves the process group as
   * the unit: the signal goes through the account, because the developer may
   * not signal the processes of the account.
   *
   * A stop that does not go through is a failure the caller must hear: the
   * operation throws, and the runner of the host puts the message into the
   * report of the run.
   */
  const stopThroughAccount = async (
    plan: string[] | undefined,
    scope: string | undefined,
    invocation: { pgid: number; signal: NodeJS.Signals; cwd?: string },
  ): Promise<void> => {
    if (plan !== undefined) {
      // The command the launcher names for its own scope: the transition of
      // the account, run by the developer, so the scope of the account is
      // stopped by the account.
      const [executable, ...args] = plan;
      const stopped = await host.run(executable as string, args, {
        timeoutMs: STOP_TIMEOUT_MS,
        ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
      });
      if (stopped.code !== 0) {
        throw new Error(
          `the scope '${scope}' of the launch did not stop (the launcher answered ${stopped.code})`,
        );
      }
      return;
    }
    const name = KILL_SIGNAL[invocation.signal];
    if (name === undefined) {
      throw new Error(`the signal ${invocation.signal} is not one the account can send.`);
    }
    const program = await resolveLauncher();
    const killed = await host.run(
      program,
      ['run', '--', '/bin/kill', `-${name}`, `-${invocation.pgid}`],
      {
        timeoutMs: STOP_TIMEOUT_MS,
        ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
      },
    );
    if (killed.code !== 0) {
      throw new Error(
        `the group of the invocation did not take the signal (the launcher answered ${killed.code})`,
      );
    }
  };

  return {
    // The descriptor of the program does not survive the handover: the
    // program is started by its path under the account.
    descriptorExecution: false,
    run(command, args, runOptions = {}) {
      return (async () => {
        const program = await resolveLauncher();
        // The scope of THIS launch: the launcher names it in its own
        // diagnostics, and it is the unit that is stopped when the run is
        // cancelled or it runs out of time.
        let scope: string | undefined;
        let hint: string | undefined;
        let diagnostics = '';
        const onStderr = (chunk: string): void => {
          diagnostics += chunk;
          scope ??= SCOPE_LINE.exec(diagnostics)?.[1];
          hint ??= STOP_HINT_LINE.exec(diagnostics)?.[1];
        };
        // The stop of the invocation happens once: the escalation of the
        // runner of the host may ask again, and a launch that is already
        // stopped is not stopped twice.
        let stopped = false;
        const stopInvocation = async (invocation: {
          pgid: number;
          signal: NodeJS.Signals;
          cwd?: string;
        }): Promise<void> => {
          if (stopped) return;
          // The stop happens once: the escalation of the runner of the host
          // asks again, and a launch that is stopped is not stopped twice.
          stopped = true;
          // The command the launcher names for its own scope, when it names
          // one that may be run: the scope is the unit of the lifecycle, and
          // the stop of it is ONE operation through the account.
          const plan =
            scope !== undefined && hint !== undefined ? stopCommandOf(hint, scope) : undefined;
          await stopThroughAccount(plan, scope, invocation);
        };
        // The argv of the agent program is handed over as it is: the
        // launcher runs it without a shell, so a prompt or a path is never
        // interpolated into a command line.
        return host.run(program, ['run', '--', command, ...args], {
          ...(runOptions.timeoutMs !== undefined ? { timeoutMs: runOptions.timeoutMs } : {}),
          ...(runOptions.input !== undefined ? { input: runOptions.input } : {}),
          ...(runOptions.signal ? { signal: runOptions.signal } : {}),
          ...(runOptions.cwd ? { cwd: runOptions.cwd } : {}),
          onStderr,
          stopInvocation,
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
