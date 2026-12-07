import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import {
  AGENT_ACCOUNT_ENV,
  AGENT_ACCOUNT_ISOLATION_ENV,
  AGENT_ACCOUNT_LIFECYCLE_ENV,
  agentAccountDisabled,
  isolationFromEnv,
  lifecycleFromEnv,
  maintenanceProcessRunner,
} from '../backend/agent-account-runner.js';
import { resolveTrustedToolchainProgram, toolchainDirsFromEnv } from '../backend/chatgpt-use.js';
import {
  AGENT_ACCOUNT_BIN_ENV,
  diagnoseWorktree,
  probeAgentAccount,
  type TrustedProgram,
} from '../backend/launcher-client.js';
import {
  hostProcessRunner,
  type ProcessResult,
  type ProcessRunner,
} from '../backend/process-runner.js';
import { resolveProjectIsolation } from '../backend/project-context.js';
import { inspectProjectSkills } from '../skills.js';

/**
 * The diagnostics of the external CLIs.
 *
 * `doctor` answers one question: can 10x-chat talk to its integrations right
 * now? It looks at the executables, at their versions, at the flags 10x-chat
 * uses and at the state of the login — and it does nothing else. It never
 * sends a prompt to a model and it never changes a notebook.
 *
 * The states it tells apart:
 *
 * - `missing`: the executable is not installed
 * - `unsupported`: the version or a flag is outside what 10x-chat supports
 * - `unauthenticated`: the account of the user is not logged in
 * - `unreachable`: the CLI or the browser did not answer
 * - `malformed`: the answer of the CLI could not be read
 */

/** The state of one check. */
export type DoctorStatus =
  | 'ok'
  | 'missing'
  | 'unsupported'
  | 'unauthenticated'
  | 'unreachable'
  | 'malformed';

/** One check of the doctor. */
export interface DoctorCheck {
  /** The id of the check — the integration it belongs to. */
  id: string;
  /** What was checked, in the words of the user. */
  title: string;
  /** The state of the check. */
  status: DoctorStatus;
  /** What the check found. */
  detail: string;
  /** The version that was detected. */
  version?: string;
  /** What the user can do about it. */
  hint?: string;
}

/** The report of the doctor. */
export interface DoctorReport {
  /** Every check, in the order they were made. */
  checks: DoctorCheck[];
  /** Whether every check passed. */
  ok: boolean;
}

/** The options of the doctor. */
export interface DoctorOptions {
  /** The runner of the host-side processes — the real one by default. */
  runner?: ProcessRunner;
  /**
   * The runner of the agent-controlled programs.
   *
   * The CLIs that the backend runs — `chatgpt-use` and `notebooklm` —
   * belong to the account of the agent: they are the CLIs of the
   * environment the backend really uses, and a check of them in the
   * environment of the developer answers a question nobody asked.
   *
   * It falls back to the host runner when one is given (a caller that
   * fakes the processes fakes both sides) and to the runner of the
   * account of the agent otherwise.
   */
  agentRunner?: ProcessRunner;
  /** How long one call of a CLI may take. */
  timeoutMs?: number;
  /**
   * Skip the check of the Chrome connection.
   *
   * The check attaches to the running Chrome — it opens no page and asks no
   * model, but a machine without Chrome is not broken by that.
   */
  skipChrome?: boolean;
  /**
   * The directories of the shared toolchain the CLIs of the account are
   * looked for in.
   *
   * The CLIs of the backend run under the account of the agent, and the
   * PATH of the developer is not the PATH of that account: the executable
   * is the one of the shared toolchain of the host. A test points the
   * directories at a directory of its own.
   */
  toolchainDirs?: string[];
  /**
   * The home of the application — where the review definitions of the user
   * live.
   *
   * It defaults to the home of the application, which honors
   * `TEN_X_CHAT_HOME`.
   */
  home?: string;
  /**
   * The working directory the repository is looked for in.
   *
   * The project assets of a repository live under its `.agents` directory, and
   * the lookup walks up from here.
   */
  cwd?: string;
}

/** The versions that were tested, and the range that is supported. */
export interface TestedVersion {
  /** The version that was tested by hand. */
  tested: string;
  /** The range of the versions that are supported. */
  range: string;
}

/**
 * The external CLIs and the versions that were tested.
 *
 * The range is the minor line of the tested version: a new minor line may
 * change the contract of the CLI, so it is checked by hand before it is
 * supported. See `docs/external-clis.md`.
 */
export const TESTED_VERSIONS: Record<string, TestedVersion> = {
  'chatgpt-use': { tested: '0.1.0', range: '>=0.1.0 <0.2.0' },
  'chrome-use': { tested: '1.5.296', range: '>=1.5.0 <1.6.0' },
  notebooklm: { tested: '0.8.6', range: '>=0.8.0 <0.9.0' },
};

/**
 * The runtime of the coding agent and the version of it that was tested.
 *
 * It is a package and not a CLI: nothing of it is on the command line, and
 * the doctor reads the version out of its manifest instead of running it —
 * the runtime of the agent is heavy, and the doctor does not load it.
 */
export const CODING_AGENT_RUNTIME: TestedVersion = {
  tested: '1.17.1',
  range: '>=1.17.0 <1.18.0',
};

/** The flags of `chatgpt-use` that 10x-chat uses. */
const CHATGPT_USE_FLAGS: Record<string, string[]> = {
  ask: [
    '--json',
    '--request-id',
    '--busy',
    '--session',
    '--output-schema',
    '--project',
    '--model',
    '--timeout',
    '--stdin',
    '--no-stdin',
    '--file',
    '--image',
  ],
  // The resume carries the session, the schema, the busy policy, the model
  // and the bound of the turn of the request — every flag it is given.
  resume: ['--session', '--output-schema', '--busy', '--model', '--timeout'],
  // The cancel waits for the window of ChatGPT instead of refusing it, so it
  // needs the flag that says so.
  cancel: ['--session', '--busy'],
};

/**
 * True when the help names the flag itself.
 *
 * A flag is a whole option name: `--busy-timeout` does not promise `--busy`,
 * and a substring search would say that it does.
 */
function hasFlag(help: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w-])${escaped}(?![\\w-])`).test(help);
}

/** The flags of `notebooklm` that 10x-chat uses. */
const NOTEBOOKLM_FLAGS: Record<string, string[]> = {
  'auth check': ['--test', '--passive', '--json'],
  list: ['--json'],
  create: ['--json'],
  'source add': ['--json'],
  'source list': ['--json'],
};

/** How long one call of a CLI may take by default. */
const DEFAULT_TIMEOUT_MS = 15_000;

/** The call of a CLI. */
interface CliCall {
  /** The CLI answered. */
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  /** The CLI is not installed. */
  missing: boolean;
  /** The CLI did not finish in time. */
  timedOut: boolean;
}

/** Did the process fail before it started? */
function isSpawnFailure(error: unknown): boolean {
  const details = error as { code?: unknown; syscall?: unknown } | null;
  if (typeof details?.syscall === 'string' && details.syscall.startsWith('spawn')) return true;
  if (details?.code === 'ENOENT') return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('ENOENT');
}

/** The version in a text — the first one it holds. */
function versionIn(text: string): string | undefined {
  const match = /\d+\.\d+\.\d+/.exec(text);
  return match?.[0];
}

/** A version as its parts. */
function parts(version: string): number[] {
  return version.split('.').map((part) => Number.parseInt(part, 10) || 0);
}

/** Compare two versions: a negative number when `a` is older than `b`. */
function compareVersions(a: string, b: string): number {
  const left = parts(a);
  const right = parts(b);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Is a version inside a range?
 *
 * The range is a pair of bounds: `>=0.1.0 <0.2.0` — the lower bound is
 * inclusive, the upper one is not (the next minor line is a new contract).
 */
export function isVersionSupported(version: string, range: string): boolean {
  const match = />=\s*([\d.]+)\s*<\s*([\d.]+)/.exec(range);
  if (!match?.[1] || !match[2]) return true;
  return compareVersions(version, match[1]) >= 0 && compareVersions(version, match[2]) < 0;
}

/** The last line of a text — the part of a diagnostic that says why. */
function lastLine(text: string): string {
  const lines = text.trim().split('\n');
  return lines.at(-1)?.trim() ?? '';
}

/**
 * The probe of the token of `chatgpt-use` under the account of the agent.
 *
 * The token lives in the HOME of the account: it is the file that
 * `chatgpt-use init` writes when it runs as the agent. The probe asks the
 * account whether that file holds a token, and the answer is an exit code —
 * the token itself never leaves the account, and the doctor never reads it.
 *
 * The answer is about the STRUCTURE of the file, not about a word in it: a
 * file that holds `{"token": ""}` holds no token, and a probe that looks
 * for the name of the field would call it a login. The helper parses the
 * JSON and asks for a non-empty string, and it prints nothing at all —
 * not the token, not a part of it.
 *
 * The exit codes are the answer:
 *
 * - 0 — the file holds a token;
 * - 1 — the file is there and holds no usable token;
 * - 2 — the launcher refused the run;
 * - 3 — the account has no interpreter to parse the file with, so the
 *   check could not be carried out.
 */
const AGENT_TOKEN_PROBE =
  'f="$HOME/.chatgpt-use/auth.json"; ' +
  'test -s "$f" || exit 1; ' +
  'p=/usr/bin/python3; ' +
  '[ -x "$p" ] || p="$(command -v python3)" || exit 3; ' +
  '"$p" -c \'' +
  'import json,sys; d=json.loads(open(sys.argv[1]).read()); ' +
  't=d.get("token") if isinstance(d,dict) else None; ' +
  'sys.exit(0 if isinstance(t,str) and t.strip() else 1)' +
  '\' "$f" 2>/dev/null';

/**
 * The check that the CLI of the backend may not be replaced.
 *
 * The program that the account of the agent runs is a file of the host, and
 * the account of the agent is a third party: a file that a third party may
 * write is not the file the doctor checked, and the check of a replaced
 * program proves nothing about the program that answers. The rule is the one
 * of the launcher — a regular file, owned by root or by the developer, and
 * no directory of its path writable by the group or by the others.
 */
function toolchainTrustCheck(program: TrustedProgram): DoctorCheck {
  const title = 'chatgpt-use may not be replaced';
  if (program.trusted) {
    return {
      id: 'chatgpt-use:toolchain',
      title,
      status: 'ok',
      detail: `The program at ${program.realPath} is owned by root or by the developer, and no directory of its path may be written by anybody else.`,
    };
  }
  return {
    id: 'chatgpt-use:toolchain',
    title,
    status: 'unsupported',
    detail: `The program at ${program.path} may be replaced — ${program.problems.join('; ')}.`,
    hint:
      'Install chatgpt-use into the shared toolchain of the host (see docs/external-clis.md) — ' +
      'the account of the agent may not run a program that another user may replace.',
  };
}

/**
 * The check of the token of `chatgpt-use` — in the environment of the agent.
 *
 * The CLI owns the token: `chatgpt-use init` writes it to
 * `~/.chatgpt-use/auth.json`, in the home of whoever runs the CLI. The
 * backend runs the CLI as the agent, so the token that matters is the one of
 * the account: a token of the developer is a token the backend never reads,
 * and a check of it would report a login that does not exist for the program
 * that answers.
 *
 * Without that token every request of the backend fails with a login error,
 * so the doctor has to see it — a CLI that is installed and a Chrome that is
 * connected are not enough.
 */
async function checkChatgptToken(runner: ProcessRunner): Promise<DoctorCheck> {
  const title = 'chatgpt-use is set up';
  let result: ProcessResult;
  try {
    result = await runner.run('/bin/sh', ['-c', AGENT_TOKEN_PROBE], {
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  } catch (error) {
    return {
      id: 'chatgpt-use:auth',
      title,
      status: 'unreachable',
      detail: `The token of chatgpt-use could not be asked for: ${
        error instanceof Error ? error.message : String(error)
      }`,
      hint: 'Run `10x-chat login` to set the token of chatgpt-use up.',
    };
  }
  if (result.timedOut) {
    return {
      id: 'chatgpt-use:auth',
      title,
      status: 'unreachable',
      detail: 'The probe of the token of chatgpt-use did not answer in time.',
      hint: 'Run `10x-chat login` to set the token of chatgpt-use up.',
    };
  }
  if (result.code === 0) {
    return {
      id: 'chatgpt-use:auth',
      title,
      status: 'ok',
      detail: 'The token of chatgpt-use is there — in the home of the account of the agent.',
    };
  }
  if (result.code === 1) {
    return {
      id: 'chatgpt-use:auth',
      title,
      status: 'unauthenticated',
      detail: 'The account of the agent holds no token of chatgpt-use.',
      hint: 'Run `10x-chat login` to set the token of chatgpt-use up.',
    };
  }
  if (result.code === 3) {
    return {
      id: 'chatgpt-use:auth',
      title,
      status: 'unreachable',
      detail:
        'The token of chatgpt-use could not be read: the account of the agent has no interpreter to parse the file with.',
      hint: 'Run `10x-chat login` to set the token of chatgpt-use up.',
    };
  }
  if (result.code === 2) {
    return {
      id: 'chatgpt-use:auth',
      title,
      status: 'unreachable',
      detail: 'The launcher of the agent account refused the probe of the token.',
      hint: 'Run `10x-chat login` to set the token of chatgpt-use up.',
    };
  }
  return {
    id: 'chatgpt-use:auth',
    title,
    status: 'malformed',
    detail: `The probe of the token of chatgpt-use answered with the exit code ${result.code}.`,
    hint: 'Run `10x-chat login` to set the token of chatgpt-use up.',
  };
}

/**
 * Run the diagnostics of the external CLIs.
 *
 * The runner is the only boundary: the doctor starts the CLIs the way the
 * application does — without a shell.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  // TWO environments, told apart: the host side — the browser of the
  // developer and the launcher of the account — and the side of the agent,
  // where the CLIs of the backend really run. A check of a CLI of the
  // backend in the environment of the developer answers a question about a
  // program that never answers.
  const host = options.runner ?? hostProcessRunner;
  // The checks of the side of the agent are the fixed commands of the
  // doctor: the version of a CLI, the help of a flag, the token of the
  // provider. No model composes them, so they run in the mode of the
  // maintenance commands — under the account of the agent, without the
  // policy of a project.
  const agent = options.agentRunner ?? options.runner ?? maintenanceProcessRunner();
  const toolchainDirs = options.toolchainDirs ?? [...toolchainDirsFromEnv()];
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const checks: DoctorCheck[] = [];

  const call = async (runner: ProcessRunner, command: string, args: string[]): Promise<CliCall> => {
    try {
      const result = await runner.run(command, args, { timeoutMs });
      return {
        ok: true,
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.code,
        missing: false,
        timedOut: result.timedOut,
      };
    } catch (error) {
      return {
        ok: false,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        code: null,
        missing: isSpawnFailure(error),
        timedOut: false,
      };
    }
  };

  /**
   * The check of the executable and of the version of one CLI.
   *
   * The version is the whole line the CLI prints — a name and a number.
   */
  const checkVersion = async (
    id: string,
    command: string,
    runner: ProcessRunner,
  ): Promise<string | undefined> => {
    const result = await call(runner, command, ['--version']);
    if (result.missing) {
      checks.push({
        id,
        title: `${id} is installed`,
        status: 'missing',
        detail: `The command '${command}' is not installed where it is looked for.`,
        hint: `Install '${command}' and try again.`,
      });
      return undefined;
    }
    if (!result.ok) {
      // The CLI could not be run at all: the account of the agent may
      // refuse the run, and the reason is the answer of the doctor.
      checks.push({
        id,
        title: `${id} is installed`,
        status: 'unreachable',
        detail: `'${command} --version' could not be run: ${lastLine(result.stderr) || '(nothing)'}`,
        hint: `Run '${command} --version' by hand and see why it fails.`,
      });
      return undefined;
    }
    if (result.timedOut) {
      checks.push({
        id,
        title: `${id} is installed`,
        status: 'unreachable',
        detail: `The command '${command}' did not answer within ${timeoutMs} ms.`,
        hint: `Run '${command} --version' by hand and see where it hangs.`,
      });
      return undefined;
    }
    const version = versionIn(result.stdout) ?? versionIn(result.stderr);
    if (!version) {
      checks.push({
        id,
        title: `${id} is installed`,
        status: 'malformed',
        detail: `'${command} --version' did not print a version: ${lastLine(result.stderr) || '(nothing)'}`,
        hint: 'The CLI answered something 10x-chat does not understand.',
      });
      return undefined;
    }
    // A CLI that prints its version and then fails is a broken installation:
    // the banner is not the health of the executable.
    if (result.code !== 0) {
      checks.push({
        id,
        title: `${id} is installed`,
        status: 'malformed',
        detail: `'${command} --version' printed ${version} but failed with the exit code ${result.code}.`,
        hint: `Run '${command} --version' by hand and see why it fails.`,
      });
      return undefined;
    }
    const tested = TESTED_VERSIONS[id];
    const supported = tested ? isVersionSupported(version, tested.range) : true;
    checks.push({
      id,
      title: `${id} is installed`,
      status: supported ? 'ok' : 'unsupported',
      detail: supported
        ? `${id} ${version} is installed.`
        : `${id} ${version} is outside the supported range ${tested?.range ?? ''}.`,
      version,
      ...(supported
        ? {}
        : {
            hint: `10x-chat was tested with ${id} ${tested?.tested ?? ''} — upgrade it or pin the version of 10x-chat.`,
          }),
    });
    return version;
  };

  /**
   * The check of the flags of one command of a CLI.
   *
   * The help of the command is read: no prompt is sent and no notebook is
   * touched.
   */
  const checkFlags = async (
    id: string,
    command: string,
    subcommand: string,
    required: string[],
    runner: ProcessRunner,
  ): Promise<void> => {
    const checkId = `${id}:${subcommand.replace(/\s+/g, '-')}`;
    const title = `${command} ${subcommand} has the flags of 10x-chat`;
    const result = await call(runner, command, [...subcommand.split(' '), '--help']);
    if (!result.ok && result.missing) return; // The missing executable is its own check.
    // The help of a command that failed is not the contract of the command: a
    // CLI that refuses its own help or hangs on it does not work with the
    // flags, whatever it printed before it gave up.
    if (result.timedOut) {
      checks.push({
        id: checkId,
        title,
        status: 'unreachable',
        detail: `'${command} ${subcommand} --help' did not answer within ${timeoutMs} ms.`,
        hint: `Run '${command} ${subcommand} --help' by hand and see where it hangs.`,
      });
      return;
    }
    if (result.code !== 0) {
      checks.push({
        id: checkId,
        title,
        status: 'unsupported',
        detail: `'${command} ${subcommand} --help' failed with the exit code ${result.code}.`,
        hint: `The CLI changed its contract — 10x-chat was tested with ${TESTED_VERSIONS[id]?.tested ?? ''}.`,
      });
      return;
    }
    const help = `${result.stdout}\n${result.stderr}`;
    const missing = required.filter((flag) => !hasFlag(help, flag));
    checks.push({
      id: checkId,
      title,
      status: missing.length === 0 ? 'ok' : 'unsupported',
      detail:
        missing.length === 0
          ? `The flags of '${subcommand}' are there.`
          : `'${subcommand}' does not know: ${missing.join(', ')}.`,
      ...(missing.length === 0
        ? {}
        : {
            hint: `The CLI changed its contract — 10x-chat was tested with ${TESTED_VERSIONS[id]?.tested ?? ''}.`,
          }),
    });
  };

  // chatgpt-use: the CLI that owns the ChatGPT browser. It runs under the
  // account of the agent, so it is checked THERE — and the executable that
  // is checked is the one of the shared toolchain, the same file the backend
  // runs: a check of another copy of the CLI proves nothing about the one
  // that answers.
  const chatgptUseProgram = await resolveTrustedToolchainProgram('chatgpt-use', toolchainDirs);
  if (chatgptUseProgram === undefined) {
    checks.push({
      id: 'chatgpt-use',
      title: 'chatgpt-use is installed',
      status: 'missing',
      detail:
        `There is no chatgpt-use in the shared toolchain of the host (${toolchainDirs.join(', ')}) — ` +
        'the account of the agent cannot reach the PATH of the developer.',
      hint: 'Install chatgpt-use into the shared toolchain of the host (see docs/external-clis.md).',
    });
  } else {
    // The program the account of the agent runs must be a program that
    // nobody else may replace: the account of the agent is a third party,
    // and a file that a third party may write is not the file the doctor
    // checked.
    checks.push(toolchainTrustCheck(chatgptUseProgram));
    const chatgptUse = await checkVersion('chatgpt-use', chatgptUseProgram.path, agent);
    if (chatgptUse) {
      for (const [subcommand, flags] of Object.entries(CHATGPT_USE_FLAGS)) {
        await checkFlags('chatgpt-use', chatgptUseProgram.path, subcommand, flags, agent);
      }
      checks.push(await checkChatgptToken(agent));
    }
  }

  // chrome-use: the browser of the developer — the side of the host. It
  // drives the Chrome profile the user signed in to, and the account of the
  // agent has no profile of its own.
  const chromeUse = await checkVersion('chrome-use', 'chrome-use', host);
  if (chromeUse && !options.skipChrome) {
    const result = await call(host, 'chrome-use', ['browsers', '--json']);
    if (result.missing) {
      // The missing executable is its own check already.
    } else if (result.timedOut) {
      checks.push({
        id: 'chrome',
        title: 'Chrome is reachable',
        status: 'unreachable',
        detail: `chrome-use did not answer within ${timeoutMs} ms.`,
        hint: 'Start Chrome and check the relay of chrome-use.',
      });
    } else {
      let connected = false;
      let read = false;
      try {
        const parsed = JSON.parse(result.stdout) as {
          data?: { browsers?: { connected?: unknown }[] };
        };
        const browsers = parsed.data?.browsers ?? [];
        read = true;
        connected = browsers.some((browser) => browser.connected === true);
      } catch {
        read = false;
      }
      if (!read) {
        checks.push({
          id: 'chrome',
          title: 'Chrome is reachable',
          status: 'malformed',
          detail: `'chrome-use browsers --json' did not answer with JSON: ${lastLine(result.stderr) || '(nothing)'}`,
          hint: 'The CLI answered something 10x-chat does not understand.',
        });
      } else {
        checks.push({
          id: 'chrome',
          title: 'Chrome is reachable',
          status: connected ? 'ok' : 'unreachable',
          detail: connected
            ? 'A Chrome profile is connected to chrome-use.'
            : 'No Chrome profile is connected to chrome-use.',
          ...(connected
            ? {}
            : {
                hint: 'Start Chrome with the chrome-use extension — `chrome-use reconnect` re-binds it.',
              }),
        });
      }
    }
  }

  // notebooklm: the knowledge provider. It runs under the account of the
  // agent, so it is checked there — by the name the backend runs it by,
  // because the PATH of that account is the PATH that resolves it.
  const notebooklm = await checkVersion('notebooklm', 'notebooklm', agent);
  if (notebooklm) {
    for (const [subcommand, flags] of Object.entries(NOTEBOOKLM_FLAGS)) {
      await checkFlags('notebooklm', 'notebooklm', subcommand, flags, agent);
    }
    // The login is checked through the passive probe of the CLI: it never
    // rotates a cookie and never writes to the disk.
    const auth = await call(agent, 'notebooklm', [
      'auth',
      'check',
      '--test',
      '--passive',
      '--json',
    ]);
    if (!auth.missing) {
      let state: string | undefined;
      let reason: string | undefined;
      try {
        const parsed = JSON.parse(auth.stdout) as {
          status?: unknown;
          details?: { error?: unknown };
        };
        state = typeof parsed.status === 'string' ? parsed.status : undefined;
        reason = typeof parsed.details?.error === 'string' ? parsed.details.error : undefined;
      } catch {
        state = undefined;
      }
      if (state === undefined) {
        checks.push({
          id: 'notebooklm:auth',
          title: 'notebooklm is logged in',
          status: 'malformed',
          detail: `'notebooklm auth check --json' did not answer with a state: ${lastLine(auth.stderr) || '(nothing)'}`,
          hint: 'The CLI answered something 10x-chat does not understand.',
        });
      } else {
        const loggedIn = state === 'ok';
        checks.push({
          id: 'notebooklm:auth',
          title: 'notebooklm is logged in',
          status: loggedIn ? 'ok' : 'unauthenticated',
          detail: loggedIn
            ? 'The account of notebooklm is logged in.'
            : (reason ?? 'notebooklm is not logged in.'),
          ...(loggedIn ? {} : { hint: 'Run `notebooklm login` to log in.' }),
        });
      }
    }
  }

  // The launcher of the account of the agent: the boundary of every
  // agent-controlled program of this machine. The two levels of the
  // isolation are told apart: the account of the agent and the policy of
  // the project.
  checks.push(...(await agentAccountChecks(options, host)));

  // The runtime of the coding agent: it is optional (the chat and the
  // review do not need it), and the check says whether it is installed —
  // configured — and points at the check that measures its boundary.
  checks.push(await codingAgentRuntimeCheck());

  // The catalog of the review definitions and the skills of the repository:
  // the configuration a review of this machine runs on. Both are read, and
  // neither asks a model anything.
  checks.push(await reviewCatalogCheck(options));
  checks.push(projectSkillsCheck(options));

  return { checks, ok: doctorReportOk(checks) };
}

/**
 * The id of the check of the runtime of the coding agent.
 *
 * The check is optional: the chat and the review do not need the runtime of
 * a coding agent, so a machine without it is not a broken machine.
 */
export const CODING_AGENT_CHECK_ID = 'coding-agent';

/**
 * Whether the report of the doctor is a healthy one.
 *
 * Every check counts, except the runtime of the coding agent: it is
 * optional, and a machine that does not have it can chat and can review.
 * The check still says what is missing — it just does not fail the doctor.
 */
export function doctorReportOk(checks: DoctorCheck[]): boolean {
  return checks
    .filter((check) => check.id !== CODING_AGENT_CHECK_ID)
    .every((check) => check.status === 'ok');
}

/**
 * The state of the runtime of the coding agent on this machine.
 *
 * The three situations that are not an installed runtime are told apart,
 * because they are three different answers of the doctor and three
 * different things to do: the package is NOT there (install it), its
 * manifest cannot be READ (the installation is broken), or its manifest
 * holds no version (the installation is broken in another way).
 */
export type CodingAgentRuntimeState =
  | { readonly state: 'installed'; readonly version: string }
  | { readonly state: 'missing' }
  | { readonly state: 'unreachable' }
  | { readonly state: 'malformed' };

/**
 * The version of an installed package — the file of its manifest.
 *
 * The manifest is read, not the package: the runtime of the coding agent
 * is heavy, and a diagnostic must not load it. The failures are told apart
 * as well: a package that is not installed and a package whose manifest is
 * broken are two different answers, and the hint of the second one is not
 * "install it".
 */
async function packageVersion(name: string): Promise<CodingAgentRuntimeState> {
  let manifest: string;
  try {
    manifest = createRequire(import.meta.url).resolve(`${name}/package.json`);
  } catch {
    // The package is not installed — the resolution of its manifest is what
    // failed, and nothing of it is there.
    return { state: 'missing' };
  }
  let parsed: { version?: unknown };
  try {
    parsed = JSON.parse(await readFile(manifest, 'utf8')) as { version?: unknown };
  } catch {
    // The manifest is there and it cannot be read or parsed: the package is
    // installed, and its installation is broken.
    return { state: 'unreachable' };
  }
  if (typeof parsed.version !== 'string') return { state: 'malformed' };
  return { state: 'installed', version: parsed.version };
}

/**
 * The check of the runtime of the coding agent.
 *
 * The three states are told apart:
 *
 * - CONFIGURED — the runtime is installed and its version is the one that
 *   was tested;
 * - VERIFIED — the boundary of its sandbox holds on this machine, which
 *   the check of the account of the agent measures;
 * - UNVERIFIED — the runtime is not there, or its boundary could not be
 *   measured.
 *
 * The check never says `ok` for a boundary it did not measure: it says
 * what is CONFIGURED and points at the checks that verify the rest — the
 * account of the agent and the policy of the project. A reader of
 * `coding-agent: ok` must not take it for a proof of the OS isolation of
 * the sandbox.
 */
export async function codingAgentRuntimeCheck(): Promise<DoctorCheck> {
  return codingAgentRuntimeCheckOf(await packageVersion('deepagents'));
}

/**
 * The check of the runtime of the coding agent, for a known version.
 *
 * The version is a value and not a lookup, so the three states of the check
 * can be told apart without a package on the disk.
 */
export function codingAgentRuntimeCheckOf(runtime: CodingAgentRuntimeState): DoctorCheck {
  if (runtime.state === 'unreachable' || runtime.state === 'malformed') {
    return {
      id: CODING_AGENT_CHECK_ID,
      title: 'The runtime of the coding agent is installed',
      status: runtime.state,
      detail:
        'The runtime of the coding agent (the deepagents package) is installed, but its manifest ' +
        'could not be read — the installation is broken, and the version that is installed is unknown. ' +
        'The chat and the review do not need it.',
      hint: `Reinstall deepagents@${CODING_AGENT_RUNTIME.tested} — the version that was tested.`,
    };
  }
  if (runtime.state === 'missing') {
    return {
      id: CODING_AGENT_CHECK_ID,
      title: 'The runtime of the coding agent is installed',
      status: 'missing',
      detail:
        'The runtime of the coding agent (the deepagents package) is not installed — ' +
        'the workflow that uses it cannot run on this machine. The chat and the review do not need it.',
      hint: `Install deepagents@${CODING_AGENT_RUNTIME.tested} — the version that was tested.`,
    };
  }
  const version = runtime.version;
  if (!isVersionSupported(version, CODING_AGENT_RUNTIME.range)) {
    return {
      id: CODING_AGENT_CHECK_ID,
      title: 'The runtime of the coding agent is installed',
      status: 'unsupported',
      version,
      detail:
        `The runtime of the coding agent is version ${version}, and the version that was tested is ${CODING_AGENT_RUNTIME.tested}. ` +
        'The class of the sandbox is a part of the contract of the runtime: a version outside the tested line is not used.',
      hint: `Install deepagents@${CODING_AGENT_RUNTIME.tested}.`,
    };
  }
  return {
    id: CODING_AGENT_CHECK_ID,
    title: 'The runtime of the coding agent is installed',
    status: 'ok',
    version,
    detail:
      `The runtime of the coding agent is installed (deepagents ${version}). ` +
      'This is a CONFIGURED runtime, not a VERIFIED boundary: the check "agent-account" measures the account of the agent ' +
      'and the check "agent-account:project" measures the policy of the project — the sandbox of a coding agent runs behind the second one.',
  };
}

/**
 * The checks of the launcher of the account of the agent.
 *
 * The agent-controlled programs run through the launcher, so the machine has
 * to have one. The launcher publishes no version, so its contract is pinned
 * by what it does — the checks MEASURE it and never take a guarantee for
 * granted:
 *
 * - the launcher is there, at an absolute path, and it may be run (the
 *   owner of it and the mode of it);
 * - it runs a program as the account of the agent, as the uid it names
 *   itself, and not as root and not as the developer;
 * - it says that every invariant of the isolation holds.
 *
 * The two levels of the isolation are told apart, because they are two
 * guarantees: the ACCOUNT of the agent (a separate uid) and the POLICY of
 * the project (the manifest of the project, applied by the launcher). A
 * check that merges them says `ok` for a boundary it did not verify.
 *
 * A launcher that is there but broken is named with the reason: a check
 * that says `ok` for a guarantee it did not verify is worse than no check.
 * The lifecycle is the scope of the session of the launcher when it has
 * the session API, and the group of the invocation otherwise — and the
 * doctor says which one it is, because a group does not hold a
 * descendant that left it.
 */
async function agentAccountChecks(
  options: DoctorOptions,
  host: ProcessRunner,
): Promise<DoctorCheck[]> {
  const title = 'The launcher of the account of the agent is the supported one';
  if (agentAccountDisabled()) {
    return [
      {
        id: 'agent-account',
        title,
        status: 'unsupported',
        detail:
          'The account of the agent is off (' +
          AGENT_ACCOUNT_ENV +
          '=off) — the agent-controlled programs run as the developer.',
        hint:
          'Unset ' +
          AGENT_ACCOUNT_ENV +
          ': the opt-out is for a developer outside of the isolation, and a service environment must never export it.',
      },
    ];
  }
  const probe = await probeAgentAccount({ runner: host });
  if (!probe.installed) {
    return [
      {
        id: 'agent-account',
        title,
        status: 'missing',
        detail: `There is no launcher of the agent account — ${probe.problems.join('; ')}.`,
        hint:
          'Install the launcher of the agent isolation, or point ' +
          AGENT_ACCOUNT_BIN_ENV +
          ' at it (an absolute path) — or set ' +
          AGENT_ACCOUNT_ENV +
          '=off to run the agent-controlled programs as the developer.',
      },
    ];
  }
  const account = probe.account;
  // The lifecycle a run really has: the scope of the session of the
  // launcher, or the group of the processes. The doctor reports the
  // configuration of the RUNNER, and the runner follows the environment.
  const lifecycleMode = lifecycleFromEnv();
  // The lifecycle is told apart from the isolation: the isolation says what
  // the agent may reach, the lifecycle says what the stop of a run reaches.
  // A launcher without the session API has no scope to stop, and the group
  // of the processes is not a substitute for one — the agent-controlled
  // runs of such a machine are refused. A launcher with the session API
  // but without the hard stop of a scope cannot end a scope that holds a
  // descendant that left the group of the processes: the graceful stop
  // waits for the own timeout of the unit, and the escalation of a stop
  // reaches the group only — the agent-controlled runs of such a machine
  // are refused as well.
  const lifecycle =
    'the lifecycle of a run is the ' +
    (lifecycleMode === 'group'
      ? probe.sessionApi
        ? 'group of the processes only (' +
          AGENT_ACCOUNT_LIFECYCLE_ENV +
          '=group) — the mode was chosen explicitly, and the stop of a run does not reach a descendant that left the group of the processes.'
        : 'group of the processes only (' +
          AGENT_ACCOUNT_LIFECYCLE_ENV +
          '=group) — the launcher has no session API, and the stop of a run does not reach a descendant that left the group of the processes.'
      : probe.sessionApi
        ? probe.hardStop
          ? 'scope of the session of the launcher, stopped through the account.'
          : 'scope of the session of the launcher, but the launcher cannot kill a scope — the escalation of a stop would reach the group of the processes only, so a descendant that left the group outlives the stop of a run.'
        : 'process group of the invocation only — the launcher has no session API, so a descendant that left the group outlives the stop of a run.');
  // The three reasons a run is not under the policy of a project are told
  // apart: the policy of the project (the default), the explicit opt-out
  // of a developer, and the fixed commands of the operator — the login of a
  // provider, the version of a CLI, the token of the provider. Only the
  // first one is a run of a program that an agent controls.
  const reasons =
    'The three reasons a run is not under the policy of a project are told apart: ' +
    'the policy of the project (the default), the explicit opt-out of a developer (' +
    AGENT_ACCOUNT_ISOLATION_ENV +
    '=uid-only), and the fixed commands of the operator (the login of a provider, the version of a CLI, the token of the provider) — those run under the account alone, without a project.';
  const measured =
    'The launcher at ' +
    probe.path +
    ' is trusted and runs a program as the account of the agent (uid ' +
    (account?.uid ?? '?') +
    ', gid ' +
    (account?.gid ?? '?') +
    '); ' +
    lifecycle +
    ' ' +
    reasons;
  if (!probe.trusted) {
    return [
      {
        id: 'agent-account',
        title,
        status: 'unsupported',
        detail: `The launcher at ${probe.path} may not be run — ${probe.problems.join('; ')}.`,
        hint: 'The launcher is the boundary of every agent-controlled program: it must be a file of root or of the developer that nobody else may replace.',
      },
    ];
  }
  if (!probe.runnable) {
    return [
      {
        id: 'agent-account',
        title,
        status: 'unsupported',
        detail: `The launcher at ${probe.path} does not answer — ${probe.problems.join('; ')}.`,
        hint: 'The launcher of the agent isolation is installed but does not work; the agent-controlled programs are not started.',
      },
    ];
  }
  if (!probe.accountEnforced) {
    return [
      {
        id: 'agent-account',
        title,
        status: 'unsupported',
        detail:
          'The launcher at ' +
          probe.path +
          ' does not enforce the account — ' +
          probe.problems.join('; ') +
          '.',
        hint: 'A program of the account did not run as the account the launcher names: the isolation of this machine is not in place.',
      },
    ];
  }
  if (probe.invariants === false) {
    return [
      {
        id: 'agent-account',
        title,
        status: 'unsupported',
        detail:
          measured +
          ' The launcher says that an invariant of the isolation does not hold — ' +
          probe.problems.join('; ') +
          '.',
        hint: 'Run the launcher of the agent isolation to repair the machine, then run this command again.',
      },
    ];
  }
  if (probe.invariants !== true) {
    // Two different things are told apart: a verdict that could not be
    // made (the check did not end, or a boundary could not be verified) is
    // a machine that could not answer, and a verdict outside the contract
    // of the launcher is a launcher that changed.
    const unverifiable = probe.verdict === undefined || probe.verdict === 3;
    return [
      {
        id: 'agent-account',
        title,
        status: unverifiable ? 'unreachable' : 'unsupported',
        detail:
          measured +
          (unverifiable
            ? ' The launcher could not say that every invariant of the isolation holds — '
            : ' The launcher answered outside its contract — ') +
          probe.problems.join('; ') +
          '.',
        hint: unverifiable
          ? 'A verdict that did not end is not a verdict: run the launcher of the agent isolation by hand to see what it cannot verify.'
          : 'The launcher of the agent isolation changed its contract — 10x-chat expects a verdict of 0, 1 or 3.',
      },
    ];
  }
  // The account of the agent is in place. The policy of the project is a
  // second guarantee, and it is told apart: a project without a manifest
  // has no policy, and a project whose policy could not be confirmed is a
  // project whose policy is NOT in force.
  //
  // The doctor reports the configuration of the RUNNER, not a wish: a
  // check that says `ok` for a machine whose runs are refused is a check
  // that hides the refusal.
  if (!probe.sessionApi && lifecycleMode !== 'group') {
    // The lifecycle of a run is the scope of the session of the launcher,
    // and this launcher has no session API: a run that cannot be bound to
    // a scope is REFUSED, because the group of the processes does not hold
    // a descendant that left it. The doctor says so instead of saying ok.
    return [
      {
        id: 'agent-account',
        title,
        status: 'unsupported',
        detail:
          measured +
          ' The launcher has no session API and the lifecycle of a run is the scope of a session: the agent-controlled runs are refused.',
        hint:
          'Install a launcher of the agent isolation that has the session API, or set ' +
          AGENT_ACCOUNT_LIFECYCLE_ENV +
          '=group to run with the group of the processes only — it says so out loud, and every run says which lifecycle it had.',
      },
    ];
  }
  if (probe.sessionApi && !probe.hardStop && lifecycleMode !== 'group') {
    // The launcher can stop a scope gracefully, and that is not the same
    // thing as being able to end it: the graceful stop waits for the own
    // timeout of the unit, and the escalation of a stop reaches the group
    // of the processes only. A descendant that left the group (a setsid)
    // and ignores the SIGTERM outlives a cancelled run — and the default
    // lifecycle REFUSES such a run before the program starts. The doctor
    // says so instead of saying ok.
    return [
      {
        id: 'agent-account',
        title,
        status: 'unsupported',
        detail:
          measured +
          ' The launcher has the session API but not the hard stop of a scope (agent-account session <id> --kill): the graceful stop of a scope waits for the own timeout of the unit and the escalation of a stop reaches the group of the processes only, so a descendant that left the group outlives the stop of a run. The agent-controlled runs are refused.',
        hint:
          'Install a launcher of the agent isolation that offers the hard stop of a scope, or set ' +
          AGENT_ACCOUNT_LIFECYCLE_ENV +
          '=group to run with the group of the processes only — it says so out loud, and every run says which lifecycle it had.',
      },
    ];
  }
  const accountCheck: DoctorCheck = {
    id: 'agent-account',
    title,
    status: 'ok',
    detail: measured,
    // A healthy configuration needs no advice: the scope of the session
    // holds the whole tree of a run. The group mode is the one that has
    // something to say — the way out of it is named.
    ...(lifecycleMode === 'group'
      ? {
          hint:
            'Unset ' +
            AGENT_ACCOUNT_LIFECYCLE_ENV +
            ' to bind the runs to the scope of the session of the launcher — the scope holds the whole tree of a run, and it needs the hard stop of a scope (agent-account session <id> --kill).',
        }
      : {}),
  };
  const optOut = isolationFromEnv() === 'uid-only';
  const projectTitle = 'The policy of the project is in force';
  if (options.cwd === undefined) {
    return [
      accountCheck,
      {
        id: 'agent-account:project',
        title: projectTitle,
        status: 'unreachable',
        detail:
          'The working directory of the run is not known — the policy of the project is not measured.',
        hint: 'Run the doctor in the project of the run.',
      },
    ];
  }
  if (optOut) {
    // The explicit opt-out of the policy of a project: the runs of this
    // machine are UID-only, and the runner does not look for a project at
    // all. The doctor says so out loud — the opt-out is loud everywhere.
    return [
      accountCheck,
      {
        id: 'agent-account:project',
        title: projectTitle,
        status: 'ok',
        detail:
          'the runs of this machine are UID-only by the explicit opt-out (' +
          AGENT_ACCOUNT_ISOLATION_ENV +
          '=uid-only) — the agent is not limited to the tree of a project, and the worktree of this project is not asked about.',
        hint:
          'Unset ' +
          AGENT_ACCOUNT_ISOLATION_ENV +
          ' to run under the policy of the project of the run.',
      },
    ];
  }
  const project = await resolveProjectIsolation({
    runner: host,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
  });
  if (project.state === 'none') {
    // The project has no manifest: there is no policy of a project, and the
    // default isolation is the policy of a project. The runs of this
    // directory are REFUSED — the doctor does not call that a healthy
    // machine.
    return [
      accountCheck,
      {
        id: 'agent-account:project',
        title: projectTitle,
        status: 'unsupported',
        detail:
          project.reason +
          ' — the policy of a project is not in force, and the agent-controlled runs of this directory are refused.',
        hint:
          'Give the project a manifest (.agent-isolation.yaml), or set ' +
          AGENT_ACCOUNT_ISOLATION_ENV +
          '=uid-only to run without the policy of a project — it says so out loud, and every run says which isolation it had.',
      },
    ];
  }
  // The verdict of the launcher on the worktree is a DIAGNOSTIC: it says
  // what the launcher thinks of the tree. It is never a check of 10x-chat
  // that could give a guarantee, and an unknown verdict is never 'ok'.
  const verdict = await diagnoseWorktree(options.cwd, { runner: host });
  const level =
    project.state === 'active'
      ? 'the manifest of the project decides what the agent may run'
      : `the policy of the project is NOT in force — ${project.reason}`;
  if (project.state === 'unavailable') {
    return [
      accountCheck,
      {
        id: 'agent-account:project',
        title: projectTitle,
        status: 'unsupported',
        detail: `${level}.`,
        hint: 'The launcher of this machine does not apply the manifest of the project: the runs of it are UID-only, or they are refused.',
      },
    ];
  }
  if (verdict.unknown) {
    return [
      accountCheck,
      {
        id: 'agent-account:project',
        title: projectTitle,
        status: 'unreachable',
        detail:
          level +
          '. The launcher could not judge the worktree of this project: ' +
          verdict.failures.join('; ') +
          '.',
        hint: 'Run the launcher of the agent isolation on the worktree by hand to see what it could not verify.',
      },
    ];
  }
  if (!verdict.approved) {
    return [
      accountCheck,
      {
        id: 'agent-account:project',
        title: projectTitle,
        status: 'unsupported',
        detail:
          level +
          '. The worktree of this project is not approved: ' +
          verdict.failures.join('; ') +
          '.',
        hint:
          'The operator approves the worktree with agent-account apply ' +
          options.cwd +
          ' (root). Until then the agent cannot reach it.',
      },
    ];
  }
  return [
    accountCheck,
    {
      id: 'agent-account:project',
      title: projectTitle,
      status: 'ok',
      detail: `${level}. The worktree of this project is approved.`,
    },
  ];
}

/**
 * The check of the catalog of the review definitions.
 *
 * The catalog is what every review of this machine uses: the prompts and the
 * profiles of the user and the packaged defaults. A broken definition is named
 * here, with the file and the line of the mistake — a review that cannot run
 * is cheaper to find before it starts. The check asks no model and opens no
 * browser.
 *
 * The layer of the repository is not read here: it is not a layer every review
 * uses, and a check that read it would report the problems of a repository
 * that no review of this machine consults. `10x-chat review profiles validate
 * --project-config` is where they are named.
 */
async function reviewCatalogCheck(options: DoctorOptions): Promise<DoctorCheck> {
  const title = 'The catalog of the review definitions is valid';
  try {
    // The catalog is imported by the check itself: the doctor is a command of
    // its own, and a command that only prints its version must not pay for
    // the catalog of the review definitions.
    const { inspectReviewCatalog } = await import('../pipeline/catalog.js');
    const { catalog, errors } = inspectReviewCatalog({
      ...(options.home ? { home: options.home } : {}),
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
    if (errors.length > 0) {
      return {
        id: 'review-catalog',
        title,
        status: 'malformed',
        detail: `${errors.length} problem(s) in the catalog:\n    - ${errors
          .map((error) => error.message)
          .join('\n    - ')}`,
        hint: 'Run `10x-chat review profiles validate` to see every problem of the catalog.',
      };
    }
    const profiles = Object.values(catalog.profiles).filter(Boolean).length;
    const prompts = Object.values(catalog.prompts).filter(Boolean).length;
    return {
      id: 'review-catalog',
      title,
      status: 'ok',
      detail: `The catalog holds ${profiles} profile(s) and ${prompts} prompt(s).`,
    };
  } catch (error) {
    return {
      id: 'review-catalog',
      title,
      status: 'malformed',
      detail: `The catalog could not be read: ${error instanceof Error ? error.message : String(error)}`,
      hint: 'Run `10x-chat review profiles validate` to see every problem of the catalog.',
    };
  }
}

/**
 * The check of the skills of the repository.
 *
 * A skill of a repository is data — it is never executed because the
 * repository holds it — but a broken one is a broken asset, and the doctor
 * says which file and which mistake.
 */
function projectSkillsCheck(options: DoctorOptions): DoctorCheck {
  const title = 'The skills of the repository are valid';
  const { skills, problems } = inspectProjectSkills(options.cwd ?? process.cwd());
  if (problems.length > 0) {
    return {
      id: 'project-skills',
      title,
      status: 'malformed',
      detail: `${problems.length} problem(s) in the skills of the repository:\n    - ${problems.join(
        '\n    - ',
      )}`,
      hint: 'A skill is a directory with a SKILL.md in it — its frontmatter holds a name and a description.',
    };
  }
  return {
    id: 'project-skills',
    title,
    status: 'ok',
    detail:
      skills.length === 0
        ? 'The repository has no skills of its own.'
        : `The repository holds ${skills.length} skill(s): ${skills.map((skill) => skill.name).join(', ')}.`,
  };
}
