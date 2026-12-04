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
 * project has one and the launcher can apply one.
 */
const PROJECT_MANIFEST = '.agent-isolation.yaml';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The last line of a text — the part of a diagnostic that says why. */
function lastLine(text: string): string {
  return text.trim().split('\n').at(-1)?.trim() ?? '';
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
 * Did a check of the launcher end the way a check ends?
 *
 * The exit code alone does not prove it: a launcher that hangs, that is
 * cancelled, that leaves a process behind or whose answer was cut off did
 * not finish the check — whatever it answered.
 */
function checkEnded(result: ProcessResult): boolean {
  return (
    result.code !== null &&
    !result.timedOut &&
    result.cancelled !== true &&
    result.orphaned !== true &&
    result.cleanupError === undefined &&
    result.truncated !== true
  );
}

/** Why a check did not end the way a check ends — every reason is named. */
function whyNotEnded(result: ProcessResult): string {
  const reasons: string[] = [];
  if (result.timedOut) reasons.push('it did not answer in time');
  if (result.cancelled) reasons.push('it was cancelled');
  if (result.orphaned) reasons.push('it left a process behind');
  if (result.cleanupError) reasons.push(`the cleanup failed (${result.cleanupError})`);
  if (result.truncated) reasons.push('its answer was cut off');
  if (reasons.length === 0) reasons.push(`it answered with the exit code ${result.code}`);
  return reasons.join('; ');
}

/**
 * The identity the launcher names in its own verdict.
 *
 * The verdict of the launcher is the answer of the boundary itself: it
 * names the account and the uid it runs the programs as. A launcher that
 * does not name it cannot be compared with the account of a run.
 */
const EXPECTED_IDENTITY = /(\S+)\s+is a distinct unprivileged uid \((\d+)\)/;

/** The identity the launcher names, when it names one. */
function expectedIdentityOf(verdict: string): { user: string; uid: number } | undefined {
  const match = EXPECTED_IDENTITY.exec(verdict);
  if (!match?.[1] || !match[2]) return undefined;
  const uid = Number.parseInt(match[2], 10);
  if (!Number.isInteger(uid)) return undefined;
  return { user: match[1], uid };
}

/**
 * The account of a run: the uid and the gid it really had.
 *
 * The program that runs under the account is asked for its own identity —
 * not the launcher, not the output of a program of the agent.
 */
export interface AccountIdentity {
  /** The uid of the account. */
  uid: number;
  /** The gid of the account. */
  gid: number;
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
   * The identity of the account of a run: the uid and the gid it had.
   */
  account?: AccountIdentity;
  /**
   * The identity the launcher names — the one that is expected.
   */
  expected?: { user: string; uid: number };
  /**
   * The account is really enforced.
   *
   * The uid of a run is the uid the launcher names, it is not the uid of
   * the developer, and it is not root: a different uid is not enough — a
   * run as root is a run with more rights, not with fewer.
   */
  accountEnforced: boolean;
  /**
   * The verdict of the launcher on its own invariants.
   *
   * `true` — every invariant holds; `false` — at least one does not;
   * undefined — the launcher could not say (it does not know the command,
   * or a boundary could not be verified).
   */
  invariants?: boolean;
  /**
   * The exit code the launcher answered its verdict with.
   *
   * It is the exit code of a check that ENDED: a check that did not end
   * normally has none, and a caller tells the two apart — a verdict outside
   * the contract of the launcher is a broken contract, a verdict that could
   * not be made is a machine that could not answer.
   */
  verdict?: number;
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
 * The identity of a program that runs under the account.
 *
 * The program is asked for its own uid and gid, and the answer is only
 * taken when the call ended the way a call ends.
 */
async function accountOf(
  runner: ProcessRunner,
  program: string,
): Promise<{ identity?: AccountIdentity; problem?: string }> {
  let uid: ProcessResult;
  let gid: ProcessResult;
  try {
    uid = await runner.run(program, ['run', '--', '/usr/bin/id', '-u'], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    gid = await runner.run(program, ['run', '--', '/usr/bin/id', '-g'], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  } catch (error) {
    return { problem: `a trivial run did not answer: ${message(error)}` };
  }
  if (!checkEnded(uid) || !checkEnded(gid) || uid.code !== 0 || gid.code !== 0) {
    return {
      problem: `a trivial run did not end normally: ${whyNotEnded(uid.code !== 0 ? uid : gid)}`,
    };
  }
  const parsedUid = Number.parseInt(uid.stdout.trim(), 10);
  const parsedGid = Number.parseInt(gid.stdout.trim(), 10);
  if (!Number.isInteger(parsedUid) || !Number.isInteger(parsedGid)) {
    return { problem: 'a trivial run did not answer with a uid and a gid' };
  }
  return { identity: { uid: parsedUid, gid: parsedGid } };
}

/**
 * Measure the launcher of the account.
 *
 * The probe asks the launcher what it can do:
 *
 * - is it there, and may it be run (the trust check)?
 * - does it answer `run --help`?
 * - does it say that every invariant of the isolation holds (`check`), and
 *   which account it names?
 * - does a trivial run really answer with the uid and the gid of that
 *   account?
 *
 * A launcher that is not there is `installed: false`; a launcher that is
 * there but does not work is named with the reason — the probe never calls
 * a broken launcher working, and a check that did not end normally is not a
 * check that passed.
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
    if (checkEnded(help) && help.code === 0) {
      probe.runnable = true;
    } else {
      probe.problems.push(`'run --help' did not answer normally: ${whyNotEnded(help)}`);
    }
  } catch (error) {
    probe.problems.push(`the launcher did not answer its help: ${message(error)}`);
  }
  // The verdict of the launcher on the invariants of the isolation, and the
  // identity of the account it names.
  try {
    const verdict = await runner.run(trust.path, ['check'], { timeoutMs: PROBE_TIMEOUT_MS });
    const expected = expectedIdentityOf(`${verdict.stdout}\n${verdict.stderr}`);
    if (expected) probe.expected = expected;
    if (!checkEnded(verdict)) {
      probe.problems.push(
        `the verdict of the launcher did not end normally: ${whyNotEnded(verdict)}`,
      );
    } else {
      // The check ended: the launcher answered with an exit code, and the
      // code is what says whether it is a verdict or an unknown answer.
      probe.verdict = verdict.code ?? undefined;
      if (verdict.code === 0) {
        probe.invariants = true;
      } else if (verdict.code === 1) {
        probe.invariants = false;
        probe.problems.push('the launcher says that an invariant of the isolation does not hold');
      } else if (verdict.code === 3) {
        probe.problems.push('a boundary of the isolation could not be verified by the launcher');
      } else {
        probe.problems.push(`'check' answered with the exit code ${verdict.code}`);
      }
    }
  } catch (error) {
    probe.problems.push(`the launcher did not answer its verdict: ${message(error)}`);
  }
  // The account is really enforced: the uid and the gid of a run.
  const account = await accountOf(runner, trust.path);
  if (account.identity) {
    probe.account = account.identity;
    const expected = probe.expected;
    if (account.identity.uid === 0 || account.identity.gid === 0) {
      probe.problems.push('a program of the account ran as root');
    } else if (account.identity.uid === developerUid()) {
      probe.problems.push('a program of the account ran as the developer');
    } else if (!expected) {
      probe.problems.push('the launcher does not name the identity of the account it runs as');
    } else if (expected.uid !== account.identity.uid) {
      probe.problems.push(
        `a program of the account ran with the uid ${account.identity.uid}, and the launcher names the uid ${expected.uid}`,
      );
    } else {
      probe.accountEnforced = true;
    }
  } else if (account.problem) {
    probe.problems.push(account.problem);
  }
  return probe;
}

/**
 * The verdict of the launcher on a worktree — a DIAGNOSTIC, not a check.
 *
 * The launcher is asked about the worktree itself (`check <worktree>`): it
 * answers whether the account may reach it. The verdict is the state of the
 * approval, and the launcher owns it — 10x-chat never grants it and never
 * enforces it. The name says so: this is what the launcher thinks of the
 * tree, not a guarantee that 10x-chat gave.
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
 * Ask the launcher about a worktree — a diagnostic.
 *
 * The exit codes of the launcher are its own: 0 — every invariant holds, 1 —
 * at least one does not, 2 — the path is not one the launcher can judge, 3 —
 * a boundary could not be verified. Every answer but the first is a verdict
 * that 10x-chat reports, never a guarantee that it gives.
 */
export async function diagnoseWorktree(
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
  if (!checkEnded(verdict)) {
    return {
      approved: false,
      unknown: true,
      failures: [...failures, `the verdict did not end normally: ${whyNotEnded(verdict)}`],
    };
  }
  if (verdict.code === 0) return { approved: true, unknown: false, failures: [] };
  if (verdict.code === 1) return { approved: false, unknown: false, failures };
  return {
    approved: false,
    unknown: true,
    failures: [...failures, `the launcher answered with the exit code ${verdict.code}`],
  };
}

/**
 * The state of the project isolation of a run.
 *
 * The three states are told apart, because they are three different
 * guarantees:
 *
 * - `none` — the project has no manifest: there is no policy of a project,
 *   and the run is under the account alone;
 * - `unavailable` — the policy of the project is NOT in force: the
 *   manifest could not be read, or the launcher could not apply it. It is
 *   never the same as "there is no project";
 * - `active` — the launcher applies the manifest of the project, and the
 *   agent is limited to what it allows.
 */
export type ProjectIsolationState = 'none' | 'unavailable' | 'active';

/** The state of the project isolation of a run. */
export interface ProjectIsolation {
  /** The state of the isolation of the project. */
  state: ProjectIsolationState;
  /** The project the launcher was told about — the root of the manifest. */
  project?: string;
  /** Why the state is what it is — the reason is always there. */
  reason: string;
}

/**
 * The project of a run: the nearest directory at or above the working
 * directory that holds a manifest.
 *
 * A manifest that is there but cannot be read is a problem, not the absence
 * of a project: the two are told apart, because only the second one means
 * that there is no policy to apply.
 */
async function projectManifestOf(
  cwd: string,
): Promise<{ root?: string; problem?: string; reason: string }> {
  let current: string;
  try {
    current = await realpath(cwd);
  } catch (error) {
    const problem = `the working directory could not be resolved: ${message(error)}`;
    return { problem, reason: problem };
  }
  for (;;) {
    const manifest = path.join(current, PROJECT_MANIFEST);
    try {
      const info = await stat(manifest);
      if (!info.isFile()) {
        const problem = `${manifest} is not a regular file`;
        return { root: current, problem, reason: problem };
      }
      return { root: current, reason: `the project holds a manifest (${PROJECT_MANIFEST})` };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        const problem = `the manifest of the project could not be read: ${message(error)}`;
        return { root: current, problem, reason: problem };
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { reason: `the project holds no manifest (${PROJECT_MANIFEST})` };
}

/**
 * The state of the project isolation of a run.
 *
 * The capability of the launcher is confirmed by a REAL RUN of it, never by
 * the help of it: a help text names a flag, and only a run shows that the
 * policy of the project is in force behind it.
 */
async function projectIsolationOf(
  program: string,
  cwd: string | undefined,
  runner: ProcessRunner,
): Promise<ProjectIsolation> {
  if (cwd === undefined) {
    return { state: 'none', reason: 'the run has no directory' };
  }
  const manifest = await projectManifestOf(cwd);
  if (manifest.problem) {
    return { state: 'unavailable', reason: manifest.problem };
  }
  if (manifest.root === undefined) {
    return { state: 'none', reason: manifest.reason };
  }
  let confirmation: ProcessResult;
  try {
    confirmation = await runner.run(
      program,
      ['run', '--project', manifest.root, '--', '/usr/bin/id', '-u'],
      { timeoutMs: PROBE_TIMEOUT_MS, cwd: manifest.root },
    );
  } catch (error) {
    return {
      state: 'unavailable',
      project: manifest.root,
      reason: `the launcher could not be asked about the project: ${message(error)}`,
    };
  }
  if (checkEnded(confirmation) && confirmation.code === 0) {
    return {
      state: 'active',
      project: manifest.root,
      reason: 'the launcher applies the manifest of the project',
    };
  }
  return {
    state: 'unavailable',
    project: manifest.root,
    reason: `the launcher does not apply the manifest of the project: ${
      lastLine(confirmation.stderr) || lastLine(confirmation.stdout) || whyNotEnded(confirmation)
    }`,
  };
}

/**
 * The state of the project isolation of a run — for the doctor and for the
 * callers that want to know before they ask.
 */
export async function resolveProjectIsolation(
  options: { command?: string; runner?: ProcessRunner; cwd?: string } = {},
): Promise<ProjectIsolation> {
  const runner = options.runner ?? nodeProcessRunner;
  const trust = await resolveLauncher(options.command);
  if (!trust.trusted) {
    return {
      state: 'unavailable',
      reason: `the launcher of the agent account is not usable — ${trust.problems.join('; ')}`,
    };
  }
  return projectIsolationOf(trust.path, options.cwd, runner);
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
  /**
   * Whether the policy of the project is required.
   *
   * It is by default: a project that holds a manifest is run under that
   * manifest, and a run that cannot have it is refused — a program of an
   * agent that runs without the policy of its project is a program that
   * runs everywhere the account may reach. A project without a manifest is
   * run under the account alone, and the result of the run says so.
   */
  requireProjectIsolation?: boolean;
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
  /** The state of the project isolation, per directory of a run. */
  const projects = new Map<string, ProjectIsolation>();
  /** The worktrees whose verdict the runner already knows. */
  const verdicts = new Map<string, WorktreeVerdict>();
  /** The projects whose warning was already printed. */
  const warned = new Set<string>();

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

  /** The state of the project isolation of a run — asked once per directory. */
  const projectOf = async (program: string, cwd: string | undefined): Promise<ProjectIsolation> => {
    if (cwd === undefined) return { state: 'none', reason: 'the run has no directory' };
    const known = projects.get(cwd);
    if (known) return known;
    const isolation = await projectIsolationOf(program, cwd, host);
    projects.set(cwd, isolation);
    return isolation;
  };

  /**
   * Say it out loud: the run is under the account alone.
   *
   * The policy of the project is not in force, and the agent is not limited
   * to the tree of the project. A run that says nothing about it would
   * promise a boundary that is not there.
   */
  const warnAboutProject = (project: ProjectIsolation): void => {
    const key = project.project ?? 'the run';
    if (warned.has(key)) return;
    warned.add(key);
    console.error(
      `WARNING: the run is UID-only — ${project.reason} The agent is not limited to the tree of the project.`,
    );
  };

  /**
   * Say it out loud: the worktree of the run is not approved.
   *
   * The verdict is a diagnostic of the launcher, not a check of 10x-chat:
   * the approval is the state of the launcher — the operator grants it with
   * `agent-account apply`. The run itself is not refused: the account
   * still holds, the agent simply cannot reach the tree.
   */
  const warnAboutWorktree = (worktree: string, verdict: WorktreeVerdict): void => {
    if (verdict.approved) return;
    if (verdict.unknown) {
      console.error(
        `WARNING: the launcher could not judge the worktree ${worktree} — ${verdict.failures.join('; ')}.`,
      );
      return;
    }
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
        const project = await projectOf(program, runOptions.cwd);
        if (project.state === 'unavailable') {
          if (options.requireProjectIsolation !== false) {
            throw new Error(
              `The policy of the project is not in force — ${project.reason}. ` +
                `The run is refused: a program of an agent does not run without the policy of its project.`,
            );
          }
          warnAboutProject(project);
        }
        const launchArgs = ['run'];
        if (project.state === 'active' && project.project !== undefined) {
          launchArgs.push('--project', project.project);
        }
        // The argv of the agent program is handed over as it is: the
        // launcher runs it without a shell, so a prompt or a path is never
        // interpolated into a command line.
        launchArgs.push('--', command, ...args);
        // The verdict of the worktree of the run, asked once: it is the
        // diagnostic of the launcher about the tree, never a check of
        // 10x-chat that could refuse the run.
        if (runOptions.cwd !== undefined && !verdicts.has(runOptions.cwd)) {
          const verdict = await diagnoseWorktree(runOptions.cwd, {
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
            //
            // The stop does not depend on the directory of the invocation:
            // the tree may be gone by the time the cleanup runs, and a
            // cleanup that needs it fails exactly when it is needed.
            const killed = await host.run(
              program,
              ['run', '--', '/bin/kill', `-${name}`, `-${invocation.pgid}`],
              {
                timeoutMs: STOP_TIMEOUT_MS,
                cwd: path.dirname(program),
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
        const result = await host.run(program, launchArgs, {
          ...(runOptions.timeoutMs !== undefined ? { timeoutMs: runOptions.timeoutMs } : {}),
          ...(runOptions.input !== undefined ? { input: runOptions.input } : {}),
          ...(runOptions.signal ? { signal: runOptions.signal } : {}),
          ...(runOptions.cwd ? { cwd: runOptions.cwd } : {}),
          lifecycle,
        });
        return {
          ...result,
          // The level of the isolation the run really had — never a promise
          // that the policy of the project is in force when it is not.
          isolationLevel: project.state === 'active' ? ('project' as const) : ('uid-only' as const),
        };
      })();
    },
  };
}

/** Whether the agent account is turned off — the explicit opt-out. */
export function agentAccountDisabled(): boolean {
  return (process.env[AGENT_ACCOUNT_ENV] ?? '').trim().toLowerCase() === OFF;
}

/** Whether the warning about the disabled account was already printed. */
let accountWarningPrinted = false;

/**
 * Say it out loud: the agent-controlled programs run as the developer.
 *
 * The opt-out changes the boundary of the whole process, and it is
 * inherited by every child of the shell that exports it — a warning that
 * nobody reads is not a warning.
 */
export function warnAboutDisabledAccount(): void {
  if (accountWarningPrinted) return;
  accountWarningPrinted = true;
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
