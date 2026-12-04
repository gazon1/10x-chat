import type { Stats } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  nodeProcessRunner,
  type ProcessLifecycle,
  type ProcessResult,
  type ProcessRunner,
} from './process-runner.js';

/**
 * The launcher of the agent account.
 *
 * The launcher is a trusted host-side program: it drops the process it
 * starts to the account of the agent and hands back its exit status. The
 * program that runs under the account is the agent-controlled one — it is
 * never started as the developer.
 *
 * The launcher is the BOUNDARY, so it is named by an absolute path that is
 * checked before it is run: a launcher that a project of the PATH may
 * replace is not a boundary.
 */
export const AGENT_ACCOUNT_COMMAND = 'agent-account';

/**
 * The environment variable that turns the agent account off.
 *
 * It is the explicit opt-out of a developer who runs the CLI outside of the
 * isolation. There is no silent fallback: a launcher that is missing is a
 * failure of the run, not a run of the program as the developer.
 *
 * It is inherited by the children of the shell that exports it — never set
 * it in a service environment.
 */
export const AGENT_ACCOUNT_ENV = 'TEN_X_CHAT_AGENT_ACCOUNT';

/**
 * The environment variable that names the launcher of the account.
 *
 * It holds an absolute path: the installation of the launcher decides where
 * it lives, and 10x-chat does not look for it in the PATH of the project.
 */
export const AGENT_ACCOUNT_BIN_ENV = 'TEN_X_CHAT_AGENT_ACCOUNT_BIN';

/**
 * Where the launcher of the account is installed, when nothing names it.
 *
 * These are the paths of a system-wide installation. The PATH of the
 * developer is deliberately not one of them: a repository of the workspace
 * may hold a program of the same name, and the boundary may not be a file
 * of the workspace.
 */
export const DEFAULT_LAUNCHER_PATHS: readonly string[] = [
  '/usr/local/bin/agent-account',
  '/usr/bin/agent-account',
];

/** The value of the variable that turns the agent account off. */
const OFF = 'off';

/** How long the account may take to stop an invocation. */
const STOP_TIMEOUT_MS = 10_000;

/** How long the probe of the launcher may take. */
const PROBE_TIMEOUT_MS = 15_000;

/** The signal of `/bin/kill` for a signal of Node.js. */
const KILL_SIGNAL: Record<string, string> = { SIGTERM: 'TERM', SIGKILL: 'KILL' };

/**
 * The manifest of a project.
 *
 * The manifest is the configuration of the project: it names what the agent
 * may run, and the launcher of the machine resolves it against its
 * root-owned policy. 10x-chat never writes it and never resolves it — it
 * only tells the launcher which project the run belongs to, when the
 * project has one and the launcher can read one.
 */
const PROJECT_MANIFEST = '.agent-isolation.yaml';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The uid of the developer — the owner of the worktrees. */
function developerUid(): number {
  return process.getuid?.() ?? -1;
}

/**
 * The directories of a path, from its own directory up to the root.
 *
 * A launcher is only as trusted as the directory that holds it: a directory
 * that anybody may write is a directory that may hold another launcher.
 */
function directoryChain(start: string): string[] {
  const directories: string[] = [];
  let current = path.resolve(start);
  for (;;) {
    directories.push(current);
    const parent = path.dirname(current);
    if (parent === current) return directories;
    current = parent;
  }
}

/**
 * The verdict of the trust check of the launcher.
 *
 * The launcher is the boundary of every agent-controlled program of the
 * machine, so it is checked before it is run: it must be a file that
 * neither the account of the agent nor anybody else may replace.
 */
export interface LauncherTrust {
  /** The path that is used — absolute. */
  path: string;
  /** The file the path points at. */
  realPath: string;
  /** A file is there at that path. */
  present: boolean;
  /** The launcher may be run. */
  trusted: boolean;
  /** Why it may not — every problem is named. */
  problems: string[];
}

/**
 * Check the launcher of the account.
 *
 * The file must be a regular file that is owned by root or by the developer,
 * and neither it nor any directory of its path may be writable by group or
 * by others: the account of the agent is a third party, and a file that a
 * third party may write is not a boundary.
 *
 * The check is a **detection**, not a guarantee: the window between the
 * check and the start of the program stays open.
 */
export async function inspectLauncher(command: string): Promise<LauncherTrust> {
  if (!path.isAbsolute(command)) {
    return {
      path: command,
      realPath: command,
      present: false,
      trusted: false,
      problems: ['the launcher is named by an absolute path'],
    };
  }
  let realPath: string;
  try {
    realPath = await realpath(command);
  } catch {
    return {
      path: command,
      realPath: command,
      present: false,
      trusted: false,
      problems: ['there is no file at that path'],
    };
  }
  const problems: string[] = [];
  let info: Stats;
  try {
    info = await stat(realPath);
  } catch {
    return {
      path: command,
      realPath,
      present: false,
      trusted: false,
      problems: ['the file cannot be read'],
    };
  }
  if (!info.isFile()) problems.push(`${realPath} is not a regular file`);
  if ((info.mode & 0o022) !== 0) {
    problems.push(`${realPath} is writable by group or by others`);
  }
  if (info.uid !== 0 && info.uid !== developerUid()) {
    problems.push(`${realPath} is not owned by root or by the developer`);
  }
  // The directories of the path that is used AND of the file it points at:
  // the link itself may be replaced in a directory that may be written.
  const directories = new Set([
    ...directoryChain(path.dirname(command)),
    ...directoryChain(path.dirname(realPath)),
  ]);
  for (const directory of directories) {
    let dir: Stats;
    try {
      dir = await stat(directory);
    } catch {
      problems.push(`${directory} cannot be read`);
      continue;
    }
    if (!dir.isDirectory()) {
      problems.push(`${directory} is not a directory`);
      continue;
    }
    if ((dir.mode & 0o022) !== 0) {
      problems.push(`${directory} is writable by group or by others`);
    }
    if (dir.uid !== 0 && dir.uid !== developerUid()) {
      problems.push(`${directory} is not owned by root or by the developer`);
    }
  }
  return {
    path: command,
    realPath,
    present: true,
    trusted: problems.length === 0,
    problems,
  };
}

/** The candidates of the launcher — the first one that is there is the launcher. */
function launcherCandidates(command: string | undefined): string[] {
  if (command !== undefined) return [command];
  const named = (process.env[AGENT_ACCOUNT_BIN_ENV] ?? '').trim();
  if (named !== '') return [named];
  return [...DEFAULT_LAUNCHER_PATHS];
}

/**
 * The launcher that the candidates name.
 *
 * The first candidate that is there AND passes the check is the launcher; a
 * candidate that is named explicitly (by the caller or by the environment)
 * is the only candidate — a named launcher that is not trusted is a failure,
 * never a search for another one.
 */
async function resolveLauncher(command: string | undefined): Promise<LauncherTrust> {
  const candidates = launcherCandidates(command);
  const problems: string[] = [];
  let present: LauncherTrust | undefined;
  for (const candidate of candidates) {
    const trust = await inspectLauncher(candidate);
    if (!trust.present) {
      problems.push(`${candidate}: there is no file at that path`);
      continue;
    }
    if (trust.trusted) return trust;
    present ??= trust;
    problems.push(`${candidate}: ${trust.problems.join('; ')}`);
  }
  if (present !== undefined) return present;
  return {
    path: candidates[0] ?? AGENT_ACCOUNT_COMMAND,
    realPath: candidates[0] ?? AGENT_ACCOUNT_COMMAND,
    present: false,
    trusted: false,
    problems,
  };
}

/** Whether the group of an invocation is still there. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    // EPERM: the group is there, but this process may not signal it.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * What the launcher of the account can do — measured, never declared.
 *
 * The launcher publishes no version, so its contract is what it does. Every
 * step of the probe is a call of the launcher ALONE: no program that an
 * agent controls takes part in it, so nothing that runs under the account
 * can answer for the launcher.
 */
export interface AgentAccountProbe {
  /** The absolute path of the launcher that is used. */
  path?: string;
  /** A file is there at the path of the launcher. */
  installed: boolean;
  /** The launcher passed the trust check — the owner and the mode of it. */
  trusted: boolean;
  /** The launcher answers `run --help` with the exit code 0. */
  runnable: boolean;
  /**
   * A trivial run answered with the uid of the account — not the one of the
   * developer. The account is really enforced.
   */
  accountEnforced: boolean;
  /** The uid of the account, when the probe saw it. */
  agentUid?: number;
  /**
   * The verdict of the launcher on its own invariants.
   *
   * `true` — every invariant holds; `false` — at least one does not;
   * undefined — the launcher could not say (it does not know the command).
   */
  invariants?: boolean;
  /**
   * The launcher reads the manifest of a project.
   *
   * The project isolation of the host is the manifest of the project
   * resolved against the root-owned policy of the launcher: 10x-chat names
   * the project of the run and lets the launcher resolve it.
   */
  projectIsolation: boolean;
  /**
   * The launcher exposes a lifecycle of its own — a scope that it stops by
   * itself.
   *
   * No version of the launcher does: the unit of a cleanup is the group of
   * the invocation, and the stop of it goes through the account.
   */
  scopeLifecycle: boolean;
  /** Why the probe found what it found — every problem is named. */
  problems: string[];
}

/** The options of the probe of the launcher. */
export interface AgentAccountProbeOptions {
  /** The absolute path of the launcher — the candidates by default. */
  command?: string;
  /** The runner that starts the launcher — the native one by default. */
  runner?: ProcessRunner;
}

/**
 * Measure the launcher of the account.
 *
 * The probe asks the launcher what it can do:
 *
 * - is it there, and may it be run (the trust check)?
 * - does it answer `run --help`?
 * - does a trivial run really answer with another uid?
 * - does it say that every invariant of the isolation holds (`check`)?
 * - does it read the manifest of a project (`--project` in its help)?
 *
 * A launcher that is not there is `installed: false`; a launcher that is
 * there but does not work is named with the reason — the probe never calls
 * a broken launcher working.
 */
export async function probeAgentAccount(
  options: AgentAccountProbeOptions = {},
): Promise<AgentAccountProbe> {
  const runner = options.runner ?? nodeProcessRunner;
  const trust = await resolveLauncher(options.command);
  const probe: AgentAccountProbe = {
    ...(trust.path ? { path: trust.path } : {}),
    installed: trust.present,
    trusted: trust.trusted,
    runnable: false,
    accountEnforced: false,
    projectIsolation: false,
    scopeLifecycle: false,
    problems: [],
  };
  if (!trust.present) {
    probe.problems.push(...trust.problems);
    return probe;
  }
  if (!trust.trusted) {
    // An untrusted launcher is never run — not even to find out what it can do.
    probe.problems.push(...trust.problems);
    return probe;
  }
  // The help of the launcher: the contract it offers.
  try {
    const help = await runner.run(trust.path, ['run', '--help'], { timeoutMs: PROBE_TIMEOUT_MS });
    probe.runnable = help.code === 0;
    probe.projectIsolation =
      help.code === 0 && /(?:^|[\s[])--project(?:[=\s]|$)/m.test(`${help.stdout}\n${help.stderr}`);
    if (!probe.runnable) {
      probe.problems.push(`'run --help' answered with the exit code ${help.code}`);
    }
  } catch (error) {
    probe.problems.push(`the launcher did not answer its help: ${message(error)}`);
  }
  // The verdict of the launcher on the invariants of the isolation.
  try {
    const verdict = await runner.run(trust.path, ['check'], { timeoutMs: PROBE_TIMEOUT_MS });
    if (verdict.code === 0) probe.invariants = true;
    else if (verdict.code === 1) {
      probe.invariants = false;
      probe.problems.push('the launcher says that an invariant of the isolation does not hold');
    } else {
      probe.problems.push(`'check' answered with the exit code ${verdict.code}`);
    }
  } catch (error) {
    probe.problems.push(`the launcher did not answer its verdict: ${message(error)}`);
  }
  // The account is really enforced: a trivial run answers with another uid.
  try {
    const trivial = await runner.run(trust.path, ['run', '--', '/usr/bin/id', '-u'], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    const uid = Number.parseInt(trivial.stdout.trim(), 10);
    if (trivial.code === 0 && Number.isInteger(uid)) {
      probe.agentUid = uid;
      probe.accountEnforced = uid !== developerUid();
      if (!probe.accountEnforced) {
        probe.problems.push('a program of the account ran as the developer');
      }
    } else {
      probe.problems.push(`a trivial run answered with the exit code ${trivial.code}`);
    }
  } catch (error) {
    probe.problems.push(`a trivial run did not answer: ${message(error)}`);
  }
  return probe;
}

/**
 * The verdict of the launcher on a worktree — the approval of the operator.
 *
 * The launcher is asked about the worktree itself (`check <worktree>`): it
 * answers whether the account may reach it. The verdict is the state of the
 * approval, and the launcher owns it — 10x-chat never grants it.
 */
export interface WorktreeVerdict {
  /** The launcher says that the worktree is approved: every invariant of it holds. */
  approved: boolean;
  /** The launcher could not judge the path. */
  unknown: boolean;
  /** The invariants that do not hold — the reason, in the words of the launcher. */
  failures: string[];
}

/**
 * Ask the launcher about a worktree.
 *
 * The exit codes of the launcher are its own: 0 — every invariant holds, 1 —
 * at least one does not, 2 — the path is not one the launcher can judge.
 */
export async function checkWorktree(
  worktree: string,
  options: { command?: string; runner?: ProcessRunner } = {},
): Promise<WorktreeVerdict> {
  const runner = options.runner ?? nodeProcessRunner;
  const trust = await resolveLauncher(options.command);
  if (!trust.trusted) {
    return { approved: false, unknown: true, failures: trust.problems };
  }
  let verdict: ProcessResult;
  try {
    verdict = await runner.run(trust.path, ['check', path.resolve(worktree)], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    return { approved: false, unknown: true, failures: [message(error)] };
  }
  const failures = verdict.stdout
    .split('\n')
    .filter((line) => line.startsWith('FAIL'))
    .map((line) => line.slice('FAIL'.length).trim());
  if (verdict.code === 0) return { approved: true, unknown: false, failures: [] };
  if (verdict.code === 1) return { approved: false, unknown: false, failures };
  return { approved: false, unknown: true, failures };
}

/** The options of the runner of the agent account. */
export interface AgentAccountRunnerOptions {
  /**
   * The absolute path of the launcher of the account.
   *
   * A name is refused: the launcher is the boundary, and the boundary is
   * not looked up in the PATH of the project.
   */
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
 * - the launcher is named by an absolute path and is checked before it is
 *   run — a launcher of the PATH of a project may be a program of a
 *   repository, and the boundary may not be that;
 * - the lifecycle of the run belongs to the launcher: the stop of the
 *   invocation goes through the account, because the developer may not
 *   signal the processes of the account;
 * - a launcher that is not there is a failure — the program is never
 *   started as the developer.
 *
 * Nothing of the stop is taken from the output of the program that runs
 * under the account: a program that an agent controls may write anything to
 * its stderr, and a command that 10x-chat would run on the word of such a
 * program is a command of that program.
 *
 * The descriptor of a program does not survive the handover to the account,
 * so a program is started by its path there: the guarantee of the file that
 * answers is the one of the shared toolchain, and the caller checks the
 * contents of the file around the run.
 */
export function createAgentAccountRunner(options: AgentAccountRunnerOptions = {}): ProcessRunner {
  const host = options.hostRunner ?? nodeProcessRunner;
  /** The launcher that was resolved and checked — the program that opens the account. */
  let launcher: string | undefined;
  /** Whether the launcher of this machine can read a manifest of a project. */
  let manifestSupport: boolean | undefined;
  /** The worktrees whose verdict the runner already knows. */
  const verdicts = new Map<string, WorktreeVerdict>();

  /**
   * The launcher of the account, resolved and checked once.
   *
   * A launcher that is not there — or that may not be run — is a failure of
   * the run: the process is not started at all, so nothing runs as the
   * developer by accident.
   */
  const resolveLauncherPath = async (): Promise<string> => {
    if (launcher !== undefined) return launcher;
    const trust = await resolveLauncher(options.command);
    if (!trust.trusted) {
      throw new Error(
        `The launcher of the agent account is not usable — ${trust.problems.join('; ')}. ` +
          `Install it (or point ${AGENT_ACCOUNT_BIN_ENV} at it), or set ${AGENT_ACCOUNT_ENV}=${OFF} to run the agent-controlled programs as the developer.`,
      );
    }
    launcher = trust.path;
    return launcher;
  };

  /** Whether the launcher of this machine can read a manifest of a project. */
  const supportsManifest = async (program: string): Promise<boolean> => {
    if (manifestSupport !== undefined) return manifestSupport;
    try {
      const help = await host.run(program, ['run', '--help'], { timeoutMs: PROBE_TIMEOUT_MS });
      manifestSupport =
        help.code === 0 &&
        /(?:^|[\s[])--project(?:[=\s]|$)/m.test(`${help.stdout}\n${help.stderr}`);
    } catch {
      manifestSupport = false;
    }
    return manifestSupport;
  };

  /**
   * The project the launcher is asked for.
   *
   * The project is named only when the run has a directory, the project has
   * a manifest and the launcher can read one: the manifest and the
   * root-owned policy of the host are the configuration of the operator, and
   * 10x-chat only points the launcher at the project of the run.
   *
   * The path is the resolved one: the launcher reads the manifest of the
   * tree it names, and a link in the middle of it is not the tree.
   */
  const projectOf = async (
    program: string,
    cwd: string | undefined,
  ): Promise<string | undefined> => {
    if (cwd === undefined) return undefined;
    let root: string;
    try {
      root = await realpath(cwd);
    } catch {
      return undefined;
    }
    try {
      await stat(path.join(root, PROJECT_MANIFEST));
    } catch {
      // The project has no manifest: the account alone is asked for.
      return undefined;
    }
    if (!(await supportsManifest(program))) return undefined;
    return root;
  };

  /**
   * Say it out loud: the worktree of the run is not approved.
   *
   * The approval is the state of the launcher — the operator grants it with
   * `agent-account apply`. The run itself is not refused: the isolation
   * still holds, the agent simply cannot reach the tree.
   */
  const warnAboutWorktree = (worktree: string, verdict: WorktreeVerdict): void => {
    if (verdict.approved || verdict.unknown) return;
    console.error(
      `WARNING: the worktree ${worktree} is not approved — the agent cannot reach it: ` +
        `${verdict.failures.join('; ')}. The operator approves it with 'agent-account apply ${worktree}'.`,
    );
  };

  return {
    // The descriptor of the program does not survive the handover: the
    // program is started by its path under the account.
    descriptorExecution: false,
    run(command, args, runOptions = {}) {
      return (async () => {
        const program = await resolveLauncherPath();
        const launchArgs = ['run'];
        const project = await projectOf(program, runOptions.cwd);
        if (project !== undefined) launchArgs.push('--project', project);
        // The argv of the agent program is handed over as it is: the
        // launcher runs it without a shell, so a prompt or a path is never
        // interpolated into a command line.
        launchArgs.push('--', command, ...args);
        // The verdict of the worktree of the run, asked once: the approval of
        // the operator is the state of the launcher.
        if (runOptions.cwd !== undefined && !verdicts.has(runOptions.cwd)) {
          const verdict = await checkWorktree(runOptions.cwd, {
            ...(options.command ? { command: options.command } : {}),
            runner: host,
          });
          verdicts.set(runOptions.cwd, verdict);
          warnAboutWorktree(runOptions.cwd, verdict);
        }
        // The signals that were sent to the invocation: a signal is sent
        // once, and a different signal is a different transition of the
        // lifecycle — the SIGKILL that follows the SIGTERM is a stop of its
        // own, not a repetition of the first one.
        const sent = new Set<string>();
        const lifecycle: ProcessLifecycle = {
          stop: async (invocation): Promise<void> => {
            const name = KILL_SIGNAL[invocation.signal];
            if (name === undefined) {
              throw new Error(`the signal ${invocation.signal} is not one the account can send.`);
            }
            if (sent.has(name)) return;
            sent.add(name);
            // The stop of the invocation goes through the account: the
            // developer may not signal the processes of the account. The
            // argv is built here — the program under the account never names
            // a command that 10x-chat runs.
            const killed = await host.run(
              program,
              ['run', '--', '/bin/kill', `-${name}`, `-${invocation.pgid}`],
              {
                timeoutMs: STOP_TIMEOUT_MS,
                ...(invocation.cwd ? { cwd: invocation.cwd } : {}),
              },
            );
            if (killed.code === 0) return;
            // A group that is gone is not a failure of the cleanup: the stop
            // of a group that is not there any more is a stop that is done.
            if (!groupAlive(invocation.pgid)) return;
            throw new Error(
              `the group of the invocation did not take the signal ${name} (the launcher answered ${killed.code})`,
            );
          },
        };
        return host.run(program, launchArgs, {
          ...(runOptions.timeoutMs !== undefined ? { timeoutMs: runOptions.timeoutMs } : {}),
          ...(runOptions.input !== undefined ? { input: runOptions.input } : {}),
          ...(runOptions.signal ? { signal: runOptions.signal } : {}),
          ...(runOptions.cwd ? { cwd: runOptions.cwd } : {}),
          lifecycle,
        });
      })();
    },
  };
}

/** Whether the agent account is turned off — the explicit opt-out. */
export function agentAccountDisabled(): boolean {
  return (process.env[AGENT_ACCOUNT_ENV] ?? '').trim().toLowerCase() === OFF;
}

/** Whether the warning about the disabled account was already printed. */
let warned = false;

/**
 * Say it out loud: the agent-controlled programs run as the developer.
 *
 * The opt-out changes the boundary of the whole process, and it is
 * inherited by every child of the shell that exports it — a warning that
 * nobody reads is not a warning.
 */
export function warnAboutDisabledAccount(): void {
  if (warned) return;
  warned = true;
  console.error(
    `WARNING: the account of the agent is off (${AGENT_ACCOUNT_ENV}=${OFF}) — the agent-controlled programs run as the developer.`,
  );
}

/**
 * The runner of the agent-controlled programs.
 *
 * The agent account is the default: a program that an agent controls runs as
 * the account, never as the developer. `${AGENT_ACCOUNT_ENV}=${OFF}` is the
 * explicit opt-out of a developer — a launcher that is missing is a failure
 * of the run, not a silent fallback to the host runner.
 */
export function defaultProcessRunner(): ProcessRunner {
  if (agentAccountDisabled()) {
    warnAboutDisabledAccount();
    return nodeProcessRunner;
  }
  return createAgentAccountRunner();
}
