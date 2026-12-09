import type { Stats } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  nodeProcessRunner,
  type ProcessResult,
  type ProcessRunner,
  type SessionState,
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
 *
 * This module is the CLIENT of that launcher: it resolves it, it checks
 * that it may be run, and it reads the answers of it. The policy of a
 * project lives in `project-context.ts`, and the run itself lives in
 * `agent-account-runner.ts`.
 */
export const AGENT_ACCOUNT_COMMAND = 'agent-account';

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

/** How long the account may take to stop an invocation. */
export const STOP_TIMEOUT_MS = 10_000;

/** How long the probe of the launcher may take. */
export const PROBE_TIMEOUT_MS = 15_000;

/** The signal of `/bin/kill` for a signal of Node.js. */
export const KILL_SIGNAL: Record<string, string> = { SIGTERM: 'TERM', SIGKILL: 'KILL' };

/** The message of an error. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The last line of a text — the part of a diagnostic that says why. */
export function lastLine(text: string): string {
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
 * The verdict of the trust check of a program of the host.
 *
 * The launcher of the account and the CLI of the shared toolchain are the
 * programs of the host that the account of the agent runs, so both are
 * checked before they are run: each must be a file that neither the account
 * of the agent nor anybody else may replace.
 */
export interface TrustedProgram {
  /** The path that is used — absolute. */
  path: string;
  /** The file the path points at. */
  realPath: string;
  /** A file is there at that path. */
  present: boolean;
  /** The program may be run. */
  trusted: boolean;
  /** Why it may not — every problem is named. */
  problems: string[];
}

/**
 * Check a program of the host that the account of the agent runs.
 *
 * The file must be a regular file that is owned by root or by the developer,
 * and neither it nor any directory of its path may be writable by group or
 * by others: the account of the agent is a third party, and a file that a
 * third party may write is not a boundary.
 *
 * The check is a **detection**, not a guarantee: the window between the
 * check and the start of the program stays open.
 */
export async function inspectTrustedProgram(command: string): Promise<TrustedProgram> {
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
export async function resolveLauncher(command: string | undefined): Promise<TrustedProgram> {
  const candidates = launcherCandidates(command);
  const problems: string[] = [];
  let present: TrustedProgram | undefined;
  for (const candidate of candidates) {
    const trust = await inspectTrustedProgram(candidate);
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
export function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    // EPERM: the group is there, but this process may not signal it.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The line the launcher publishes the session of a run with.
 *
 * The id of the session is minted by the launcher and published from
 * inside the scope it created, on a line of its own:
 * `agent-account: session: <id>`. The launcher writes it BEFORE the
 * program of the agent starts, so the first line of that shape in the
 * stderr of the run is the launcher's own — a program that an agent
 * controls may write anything later, and a line that comes later is
 * never taken.
 *
 * The line is a TEXT protocol, and a text protocol of a boundary is a
 * defect of the launcher: the id belongs on a channel of its own, and
 * 10x-chat does not build a protocol on top of a human-readable one.
 * See docs/external-clis.md.
 */
const SESSION_LINE = /^agent-account: session: ([0-9a-f]{32})$/;

/** The id of a session in a line of text — the one of the launcher. */
export function sessionIdIn(line: string): string | undefined {
  const match = SESSION_LINE.exec(line.trim());
  return match?.[1];
}

/**
 * Did a check of the launcher end the way a check ends?
 *
 * The exit code alone does not prove it: a launcher that hangs, that is
 * cancelled, that leaves a process behind or whose answer was cut off did
 * not finish the check — whatever it answered.
 */
export function checkEnded(result: ProcessResult): boolean {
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
export function whyNotEnded(result: ProcessResult): string {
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
   * The launcher answers the session API.
   *
   * The session API is the lifecycle of the scope that owns a run: the
   * scope holds the whole tree of the invocation, so the stop of a run
   * reaches a descendant that left the group of the processes. A
   * launcher without it has no scope to stop, and the group is the
   * only handle there is — the limit is measured, never hidden.
   */
  sessionApi: boolean;
  /**
   * The launcher offers the HARD stop of a scope.
   *
   * The session API stops a scope gracefully: the stop waits for the own
   * timeout of the unit of the launcher before the kernel kills what is
   * left. The hard stop is a flag of the verb of the session
   * (`agent-account session <id> --kill`), and it is the only way to end a
   * scope that holds a descendant that left the group of the processes and
   * ignores the SIGTERM. A launcher that has the API but not that verb
   * cannot guarantee the cleanup of a run, and the agent-controlled runs
   * of such a machine are refused.
   */
  hardStop: boolean;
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
    return { problem: `a trivial run did not answer: ${errorMessage(error)}` };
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
 * - does it answer the session API (the lifecycle of a scope)?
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
    sessionApi: false,
    hardStop: false,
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
    probe.problems.push(`the launcher did not answer its help: ${errorMessage(error)}`);
  }
  // The session API: the lifecycle of the scope that owns a run.
  const capability = await launcherSessionCapability(runner, trust.path);
  probe.sessionApi = capability.api;
  // The hard stop of a scope is a flag of the verb of the session: the help
  // of it is the contract the launcher offers, and a launcher that does not
  // advertise it has none.
  probe.hardStop = capability.api && capability.hardStop;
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
    probe.problems.push(`the launcher did not answer its verdict: ${errorMessage(error)}`);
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
 * answers whether the account may reach it. The verdict is the state of
 * the approval, and the launcher owns it — 10x-chat never grants it and never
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
    return { approved: false, unknown: true, failures: [errorMessage(error)] };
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
 * The state of a session of the launcher: running, stopped or unknown.
 *
 * The launcher answers with one word, and `unknown` is never `stopped`: a
 * manager that could not be asked has confirmed nothing.
 */
export async function stateOfSession(
  runner: ProcessRunner,
  program: string,
  id: string,
): Promise<SessionState> {
  try {
    const state = await runner.run(program, ['session', id], {
      timeoutMs: STOP_TIMEOUT_MS,
      cwd: path.dirname(program),
    });
    // The word of the launcher is an answer only when the answer ENDED:
    // a launcher that hung, that was cancelled, that left a process
    // behind, whose answer was cut off or that failed did not report the
    // state of the scope — whatever it wrote before it died. A word that
    // arrives in such an answer is not a state, and a state that is not
    // confirmed is 'unknown'.
    if (!checkEnded(state) || state.code !== 0) return 'unknown';
    const word = state.stdout.trim();
    return word === 'running' || word === 'stopped' ? word : 'unknown';
  } catch {
    // The manager of the account could not be asked: nothing is confirmed.
    return 'unknown';
  }
}

/** How often the state of a scope is polled while it is waited for. */
const STATE_POLL_MS = 100;

/** How long the state of a scope is waited for after a stop. */
const STATE_POLL_TIMEOUT_MS = 3_000;

/**
 * The state of a scope, waited for a moment.
 *
 * A scope that was just stopped is still deactivating for a moment, and a
 * scope that is reported as running right after the stop is a scope that
 * has not finished stopping — not one that never stopped. The wait is
 * bounded: a scope that is still there after it is reported as it is.
 */
export async function waitForStoppedSession(
  runner: ProcessRunner,
  program: string,
  id: string,
  timeoutMs: number = STATE_POLL_TIMEOUT_MS,
): Promise<SessionState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await stateOfSession(runner, program, id);
    // A scope that is deactivating becomes 'stopped'; a manager that
    // cannot be asked stays 'unknown' — waiting does not make it answer,
    // and `unknown` is never a cleanup either way.
    if (state !== 'running' || Date.now() >= deadline) return state;
    await new Promise((resolve) => setTimeout(resolve, STATE_POLL_MS));
  }
}

/**
 * Stop a session of the launcher and report the state AFTER the stop.
 *
 * The launcher stops the scope and answers with the state after the
 * stop — but the exit code of the stop is not the evidence, and the
 * state before it is not either: the state is asked again, and only
 * the state after the stop counts. `unknown` is never `stopped`.
 *
 * The stop of a scope is GRACEFUL: the launcher waits for the unit's own
 * timeout before the kernel kills what is left. A program that ignores
 * the SIGTERM therefore keeps the scope alive for that whole timeout, and
 * the stop of it does not end in time — the hard stop of a scope is the
 * business of the launcher, not of the adapter.
 */
export async function stopSession(
  runner: ProcessRunner,
  program: string,
  id: string,
): Promise<SessionState> {
  try {
    const stopped = await runner.run(program, ['session', id, '--stop'], {
      timeoutMs: STOP_TIMEOUT_MS,
      cwd: path.dirname(program),
    });
    // A stop that did not END is a stop that is not known to have
    // happened: the launcher may still be stopping the scope, and the
    // state asked now would be the state of a stop in flight.
    if (!checkEnded(stopped)) return 'unknown';
  } catch {
    return 'unknown';
  }
  // The state AFTER the stop is the evidence — the exit code of the stop
  // is not: the launcher exits 3 when the scope is not stopped, and that
  // is a verdict, not an answer.
  return waitForStoppedSession(runner, program, id);
}

/**
 * Whether the launcher advertises the HARD stop of a scope.
 *
 * The graceful stop of a scope waits for the unit's own timeout before the
 * kernel kills what is left, so a program that ignores the SIGTERM keeps
 * the scope alive for that whole timeout — and a descendant that left the
 * group of the processes outlives the stop of the group. The hard stop of
 * a scope is the business of the launcher: 10x-chat asks for it and never
 * names a unit of systemd of its own.
 *
 * The capability is MEASURED, never declared: the help of the verb is the
 * contract the launcher offers.
 */
export function hardStopIn(help: string): boolean {
  return /(^|[^\w-])--kill([^\w-]|$)/.test(help);
}

/**
 * What the launcher of the account can do with its scopes.
 *
 * The session API is the lifecycle of the scope that owns a run, and the
 * hard stop is the verb that ends a scope that a graceful stop does not.
 * Both are MEASURED, never declared: the help of the verb is the contract
 * the launcher offers.
 */
export interface LauncherSessionCapability {
  /** The launcher answers the verb of the session. */
  api: boolean;
  /** The launcher offers the hard stop of a scope. */
  hardStop: boolean;
}

/**
 * The capabilities of the launcher of the account — measured once.
 *
 * There is ONE answer to the question of what the launcher can do, and
 * every caller of the launcher reads it here: the run of an agent and the
 * recovery of a scope must not understand the launcher in two ways. The
 * capability is a property of the PROGRAM, so it is asked once per
 * launcher and not once per run.
 */
export async function launcherSessionCapability(
  runner: ProcessRunner,
  program: string,
): Promise<LauncherSessionCapability> {
  try {
    const help = await runner.run(program, ['session', '--help'], {
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    // A help that did not END is not a contract: whatever it wrote before
    // it died, the launcher never offered it.
    if (!checkEnded(help) || help.code !== 0) return { api: false, hardStop: false };
    return { api: true, hardStop: hardStopIn(`${help.stdout}\n${help.stderr}`) };
  } catch {
    return { api: false, hardStop: false };
  }
}

/**
 * Force the stop of a session of the launcher and report the state AFTER it.
 *
 * The launcher kills the scope itself — the whole tree of the run, the
 * descendants that left the group of the processes included — and the state
 * after the kill is the evidence: the exit code of the kill is a verdict,
 * not an answer. `unknown` is never `stopped`.
 */
export async function killSession(
  runner: ProcessRunner,
  program: string,
  id: string,
): Promise<SessionState> {
  try {
    const killed = await runner.run(program, ['session', id, '--kill'], {
      timeoutMs: STOP_TIMEOUT_MS,
      cwd: path.dirname(program),
    });
    // A kill that did not END is not known to have happened: the launcher
    // may still be killing the scope, and the state asked now would be the
    // state of a kill in flight.
    if (!checkEnded(killed)) return 'unknown';
  } catch {
    return 'unknown';
  }
  return waitForStoppedSession(runner, program, id);
}
