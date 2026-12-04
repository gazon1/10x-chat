import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_ACCOUNT_COMMAND,
  AGENT_ACCOUNT_ENV,
  agentAccountDisabled,
  probeAgentAccount,
} from '../backend/agent-account-runner.js';
import { hostProcessRunner, type ProcessRunner } from '../backend/process-runner.js';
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
  /** The runner of the processes — the real one by default. */
  runner?: ProcessRunner;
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
   * Where the token of `chatgpt-use` is looked for.
   *
   * The real path is `~/.chatgpt-use/auth.json` — the file that
   * `chatgpt-use init` writes. A test points it at a file of its own, so the
   * check does not depend on the machine it runs on.
   */
  chatgptTokenPath?: string;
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

/** Where `chatgpt-use` keeps its token — the file that `chatgpt-use init` writes. */
const CHATGPT_TOKEN_PATH = path.join(os.homedir(), '.chatgpt-use', 'auth.json');

/**
 * The check of the token of `chatgpt-use`.
 *
 * The CLI owns the token: `chatgpt-use init` writes it to
 * `~/.chatgpt-use/auth.json`. Without it every request of the backend fails
 * with a login error, so the doctor has to see it — a CLI that is installed
 * and a Chrome that is connected are not enough.
 *
 * The token itself is never read into a message and never printed: the check
 * only knows whether the file holds one.
 */
async function checkChatgptToken(tokenPath: string): Promise<DoctorCheck> {
  const title = 'chatgpt-use is set up';
  let raw: string;
  try {
    raw = await readFile(tokenPath, 'utf8');
  } catch {
    return {
      id: 'chatgpt-use:auth',
      title,
      status: 'unauthenticated',
      detail: 'The token of chatgpt-use is not there.',
      hint: 'Run `10x-chat login` to set the token of chatgpt-use up.',
    };
  }
  let token: unknown;
  try {
    token = (JSON.parse(raw) as { token?: unknown }).token;
  } catch {
    return {
      id: 'chatgpt-use:auth',
      title,
      status: 'malformed',
      detail: 'The token file of chatgpt-use is not readable as JSON.',
      hint: 'Run `10x-chat login` to write the token again.',
    };
  }
  if (typeof token !== 'string' || token.trim() === '') {
    return {
      id: 'chatgpt-use:auth',
      title,
      status: 'unauthenticated',
      detail: 'The token file of chatgpt-use holds no token.',
      hint: 'Run `10x-chat login` to set the token of chatgpt-use up.',
    };
  }
  return {
    id: 'chatgpt-use:auth',
    title,
    status: 'ok',
    detail: 'The token of chatgpt-use is there.',
  };
}

/**
 * Run the diagnostics of the external CLIs.
 *
 * The runner is the only boundary: the doctor starts the CLIs the way the
 * application does — without a shell.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  // The probes are diagnostics of the developer: they read the version
  // and the help of the CLIs, they never ask anything of a model.
  const runner = options.runner ?? hostProcessRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const checks: DoctorCheck[] = [];

  const call = async (command: string, args: string[]): Promise<CliCall> => {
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
  const checkVersion = async (id: string, command: string): Promise<string | undefined> => {
    const result = await call(command, ['--version']);
    if (result.missing) {
      checks.push({
        id,
        title: `${id} is installed`,
        status: 'missing',
        detail: `The command '${command}' is not on the PATH.`,
        hint: `Install '${command}' and try again.`,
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
  ): Promise<void> => {
    const checkId = `${id}:${subcommand.replace(/\s+/g, '-')}`;
    const title = `${command} ${subcommand} has the flags of 10x-chat`;
    const result = await call(command, [...subcommand.split(' '), '--help']);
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

  // chatgpt-use: the CLI that owns the ChatGPT browser.
  const chatgptUse = await checkVersion('chatgpt-use', 'chatgpt-use');
  if (chatgptUse) {
    for (const [subcommand, flags] of Object.entries(CHATGPT_USE_FLAGS)) {
      await checkFlags('chatgpt-use', 'chatgpt-use', subcommand, flags);
    }
    checks.push(await checkChatgptToken(options.chatgptTokenPath ?? CHATGPT_TOKEN_PATH));
  }

  // chrome-use: the browser that chatgpt-use drives.
  const chromeUse = await checkVersion('chrome-use', 'chrome-use');
  if (chromeUse && !options.skipChrome) {
    const result = await call('chrome-use', ['browsers', '--json']);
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

  // notebooklm: the knowledge provider.
  const notebooklm = await checkVersion('notebooklm', 'notebooklm');
  if (notebooklm) {
    for (const [subcommand, flags] of Object.entries(NOTEBOOKLM_FLAGS)) {
      await checkFlags('notebooklm', 'notebooklm', subcommand, flags);
    }
    // The login is checked through the passive probe of the CLI: it never
    // rotates a cookie and never writes to the disk.
    const auth = await call('notebooklm', ['auth', 'check', '--test', '--passive', '--json']);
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
  // agent-controlled program of this machine.
  checks.push(await agentAccountCheck(options));

  // The catalog of the review definitions and the skills of the repository:
  // the configuration a review of this machine runs on. Both are read, and
  // neither asks a model anything.
  checks.push(await reviewCatalogCheck(options));
  checks.push(projectSkillsCheck(options));

  return { checks, ok: checks.every((check) => check.status === 'ok') };
}

/**
 * The check of the launcher of the account of the agent.
 *
 * The agent-controlled programs run through the launcher, so the machine has
 * to have one. The launcher publishes no version, so its contract is pinned
 * by what it does — the check measures it and names the level of the
 * isolation the machine has:
 *
 * - the **user isolation** — the launcher runs the program as the account of
 *   the agent, with its own home, its own groups and its own environment;
 * - the **project isolation** — the manifest of the project and the
 *   root-owned host policy decide what the agent may run and what it may
 *   see; it needs a launcher that reads a manifest;
 * - the **lifecycle** — the scope of the launcher is the unit that holds the
 *   tree of a launch, and it is what a cancellation stops.
 *
 * A launcher without the last two is not broken: the account is still
 * enforced, and the cleanup of a run falls back to the process group. The
 * check says so instead of hiding it.
 */
async function agentAccountCheck(options: DoctorOptions): Promise<DoctorCheck> {
  const title = 'The launcher of the account of the agent is the supported one';
  if (agentAccountDisabled()) {
    return {
      id: 'agent-account',
      title,
      status: 'ok',
      detail: `The account is turned off (${AGENT_ACCOUNT_ENV}=off) — the agent-controlled programs run as the developer.`,
    };
  }
  const capabilities = await probeAgentAccount({ runner: options.runner });
  if (!capabilities.present) {
    return {
      id: 'agent-account',
      title,
      status: 'missing',
      detail: 'The launcher of the account of the agent is not on the PATH.',
      hint: `Install the launcher of the agent isolation (${AGENT_ACCOUNT_COMMAND} on the PATH), or set ${AGENT_ACCOUNT_ENV}=off to run the agent-controlled programs as the developer.`,
    };
  }
  const level = capabilities.scope
    ? 'the tree of a launch is one systemd scope, and a cancellation stops that scope'
    : 'the cleanup of a run falls back to the process group of the invocation';
  const project = capabilities.project
    ? 'the manifest of the project decides what the agent may run'
    : 'the launcher reads no manifest of a project';
  const isolation = capabilities.isolation
    ? `the filesystem isolation is ${capabilities.isolation}`
    : 'the launcher does not isolate the filesystem';
  return {
    id: 'agent-account',
    title,
    status: 'ok',
    detail: `The launcher of the account of the agent is there — the account is enforced; ${level}; ${project}; ${isolation}.`,
    ...(capabilities.scope && capabilities.project
      ? {}
      : {
          hint: 'A launcher with the scope of a launch and the manifest of a project gives the project isolation — a newer launcher of the agent isolation has both.',
        }),
  };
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
