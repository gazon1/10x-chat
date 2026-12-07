import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_ACCOUNT_BIN_ENV } from '../src/backend/launcher-client.js';
import type { ProcessRunner } from '../src/backend/process-runner.js';
import {
  CODING_AGENT_CHECK_ID,
  codingAgentRuntimeCheckOf,
  type DoctorCheck,
  doctorReportOk,
  isVersionSupported,
  runDoctor,
} from '../src/core/doctor.js';

/**
 * The uid and the gid the fake account of the agent answers with.
 *
 * They are never the uid of the developer who runs the suite: a machine whose
 * developer is 1001 (a CI runner, for instance) would otherwise make the
 * account of the agent and the account of the developer the same one, and
 * every scenario of the isolation would hold for the wrong reason.
 */
const AGENT_UID = (process.getuid?.() ?? 0) + 1;

interface Call {
  command: string;
  args: string[];
}

/** The answer of a CLI: a text on stdout, nothing else. */
function ok(
  stdout: string,
  stderr = '',
  code = 0,
): {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
} {
  return { code, stdout, stderr, timedOut: false };
}

/** The versions of the CLIs that 10x-chat was tested with. */
const VERSIONS: Record<string, string> = {
  'chatgpt-use': 'chatgpt-use 0.1.0',
  'chrome-use': 'chrome-use 1.5.296\nreport bugs / rough edges: https://example.invalid',
  notebooklm: 'NotebookLM CLI, version 0.8.6 (956400aa)',
};

/** The help of the commands of chatgpt-use that 10x-chat uses. */
const CHATGPT_USE_HELP = `
      --json
      --request-id <ID>
      --busy <BUSY>
      --session <SESSION>
      --output-schema <FILE>
      --project <PROJECT>
      --model <MODEL>
      --timeout <TIMEOUT>
      --stdin
      --no-stdin
      --file <FILES>
      --image <IMAGES>
`;

/** The help of the commands of notebooklm that 10x-chat uses. */
const NOTEBOOKLM_HELP = `
      --json
      --test
      --passive
`;

/** The help of the launcher of the account of the agent. */
const AGENT_ACCOUNT_HELP = `
      --project <PROJECT>
      --agent-user <USER>
      --toolchain <DIR>
`;

/** The answer of the browser listing of chrome-use. */
const BROWSERS = JSON.stringify({
  data: { browsers: [{ name: 'Work', connected: true, default: true }] },
  success: true,
});

/** The answer of the passive auth probe of notebooklm. */
const AUTH_OK = JSON.stringify({ status: 'ok', profile: 'default' });

/** The answer of a failed auth probe of notebooklm. */
const AUTH_ERROR = JSON.stringify({
  status: 'error',
  details: { error: 'Token fetch failed: the account is not logged in.' },
});

interface FakeOptions {
  /** The CLIs that are not installed. */
  missing?: string[];
  /** The version of a CLI — the tested one by default. */
  versions?: Record<string, string>;
  /** The help of a command — `command subcommand` is the key. */
  help?: Record<string, string>;
  /** The exit code of a help call that failed — `command subcommand` is the key. */
  helpExit?: Record<string, number>;
  /** The exit code of a `--version` call that failed — the command is the key. */
  versionExit?: Record<string, number>;
  /** What the launcher of the account of the agent answers. */
  agentAccount?: {
    help?: string;
    diagnostics?: string;
    /** The verdict of the launcher on the invariants of the isolation. */
    check?: string;
    /** The exit code of that verdict. */
    checkExit?: number;
    /** The verdict of the launcher about a worktree. */
    worktree?: string;
    /** The exit code of that verdict. */
    worktreeExit?: number;
    /** The uid that a trivial run of the account answers with. */
    uid?: string;
    /** The gid that a trivial run of the account answers with. */
    gid?: string;
    /** The exit code of a run that names a project. */
    projectExit?: number;
    /** The launcher answers the session API. */
    sessionApi?: boolean;
    /** The launcher advertises the hard stop of a scope. */
    hardStop?: boolean;
  };
  /** The help calls that did not answer in time — `command subcommand` is the key. */
  helpTimeout?: string[];
  /** The answer of `chrome-use browsers --json`. */
  browsers?: string;
  /** The answer of the auth probe of notebooklm. */
  auth?: string;
  /** The exit code of the probe of the token of chatgpt-use. */
  tokenExit?: number;
  /** The stdout of the probe of the token of chatgpt-use. */
  tokenOut?: string;
  /** The probe of the token of chatgpt-use could not be run. */
  tokenUnreachable?: boolean;
}

/** A runner that answers like the CLIs of a healthy machine. */
function fakeRunner(options: FakeOptions = {}): { runner: ProcessRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: ProcessRunner = {
    run: async (command, args) => {
      calls.push({ command, args });
      // The CLIs of the account are checked by the path of the shared
      // toolchain: the fake answers by the name of the program, not by the
      // path it was found at.
      const name = path.basename(command);
      if (options.missing?.includes(name)) {
        const error = new Error(`spawn ${command} ENOENT`) as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        error.syscall = `spawn ${command}`;
        throw error;
      }
      // The probe of the token of chatgpt-use runs in the account of the
      // agent: the answer is an exit code, never the token.
      if (name === 'sh' && args[0] === '-c') {
        if (options.tokenUnreachable) {
          throw new Error('the account of the agent refused the probe');
        }
        return ok(options.tokenOut ?? '', '', options.tokenExit ?? 0);
      }
      if (args[0] === '--version') {
        return ok(
          options.versions?.[name] ?? VERSIONS[name] ?? '',
          '',
          options.versionExit?.[name] ?? 0,
        );
      }
      if (path.basename(command) === 'agent-account') {
        // The launcher of the account of the agent: its help, its verdict on
        // the invariants of the isolation and the launch of a program.
        if (args[0] === 'run' && args[1] === '--help') {
          return ok(options.agentAccount?.help ?? AGENT_ACCOUNT_HELP);
        }
        if (args[0] === 'check') {
          // The verdict about the invariants of the isolation, and the
          // diagnostic about one worktree: two different questions.
          if (args.length > 1) {
            return ok(
              options.agentAccount?.worktree ?? 'PASS the worktree is approved',
              '',
              options.agentAccount?.worktreeExit ?? 0,
            );
          }
          return ok(
            options.agentAccount?.check ??
              `PASS agent is a distinct unprivileged uid (${AGENT_UID})`,
            '',
            options.agentAccount?.checkExit ?? 0,
          );
        }
        if (args[0] === 'run' && args.includes('--project')) {
          return ok(
            options.agentAccount?.uid ?? String(AGENT_UID),
            '',
            options.agentAccount?.projectExit ?? 0,
          );
        }
        if (args[0] === 'run' && args.includes('/usr/bin/id')) {
          return ok(
            args.includes('-g')
              ? (options.agentAccount?.gid ?? String(AGENT_UID))
              : (options.agentAccount?.uid ?? String(AGENT_UID)),
          );
        }
        if (args[0] === 'session') {
          // The session API of the launcher: the verb answers with the
          // state of the scope, and the help of it is the contract it
          // offers. A launcher without the verb has no scope to stop.
          if (args[1] === '--help') {
            if (options.agentAccount?.sessionApi === false) {
              return { code: 2, stdout: '', stderr: 'no such command', timedOut: false };
            }
            // The hard stop of a scope is a flag of the verb: a launcher
            // that does not advertise it has none.
            return ok(
              `usage: agent-account session <id> [--stop]${
                options.agentAccount?.hardStop === false ? '' : ' [--kill]'
              }`,
            );
          }
          return ok('stopped');
        }
        if (args[0] === 'run') {
          return ok('', options.agentAccount?.diagnostics ?? '');
        }
        throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
      }
      if (args.at(-1) === '--help') {
        const key = `${name} ${args[0]}`;
        const help =
          options.help?.[key] ?? (name === 'chatgpt-use' ? CHATGPT_USE_HELP : NOTEBOOKLM_HELP);
        if (options.helpTimeout?.includes(key)) {
          return { code: null, stdout: help, stderr: '', timedOut: true };
        }
        return ok(help, '', options.helpExit?.[key] ?? 0);
      }
      if (name === 'chrome-use' && args[0] === 'browsers') {
        return ok(options.browsers ?? BROWSERS);
      }
      if (name === 'notebooklm' && args[0] === 'auth') {
        return ok(options.auth ?? AUTH_OK);
      }
      throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
    },
  };
  return { runner, calls };
}

/** The check of an integration. */
function checkOf(report: { checks: DoctorCheck[] }, id: string): DoctorCheck {
  const check = report.checks.find((entry) => entry.id === id);
  if (!check) throw new Error(`no check '${id}' in ${report.checks.map((c) => c.id).join(', ')}`);
  return check;
}

/**
 * The shared toolchain of the host — a directory of the test.
 *
 * The CLI of the backend is looked for there: the doctor checks the file of
 * the shared toolchain, the same one the backend runs.
 */
let toolchainDir = '';

/**
 * The home of the application and the working directory of the doctor.
 *
 * The doctor reads the catalog of the review definitions and the skills of the
 * repository: both are read from the machine the doctor runs on, so the test
 * points them at directories of its own.
 */
let homeDir = '';
let workDir = '';
/** A directory without the manifest of a project. */
let plainDir = '';

/**
 * The launcher of the account — a file of the test.
 *
 * The doctor checks the launcher on the disk: it must be a file of root or
 * of the developer in a directory that nobody else may write. The file of
 * the test lives in the repository for that reason — a directory of `/tmp`
 * is writable by everybody.
 */
let launcherDir = '';
let launcherPath = '';
const previousHome = process.env.TEN_X_CHAT_HOME;
const previousLauncher = process.env[AGENT_ACCOUNT_BIN_ENV];

beforeAll(async () => {
  await mkdir(path.join(process.cwd(), 'build'), { recursive: true });
  // The toolchain lives in the repository for the same reason as the
  // launcher: a directory of `/tmp` is writable by everybody, and a program
  // anybody may replace is not a program the account of the agent may run.
  toolchainDir = await mkdtemp(path.join(process.cwd(), 'build', 'doctor-toolchain-'));
  await writeFile(path.join(toolchainDir, 'chatgpt-use'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-doctor-home-'));
  workDir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-doctor-work-'));
  // The project of the run: the manifest of it is what puts the policy of
  // a project in force. A directory without one is a project without a
  // policy — the runs of it are refused, and the doctor says so.
  await writeFile(path.join(workDir, '.agent-isolation.yaml'), 'capabilities: []\n');
  plainDir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-doctor-plain-'));
  launcherDir = await mkdtemp(path.join(process.cwd(), 'build', 'doctor-launcher-'));
  launcherPath = path.join(launcherDir, 'agent-account');
  await writeFile(launcherPath, '#!/bin/sh\nexit 0\n');
  await chmod(launcherPath, 0o755);
  process.env.TEN_X_CHAT_HOME = homeDir;
  process.env[AGENT_ACCOUNT_BIN_ENV] = launcherPath;
});

afterAll(async () => {
  if (previousHome === undefined) delete process.env.TEN_X_CHAT_HOME;
  else process.env.TEN_X_CHAT_HOME = previousHome;
  if (previousLauncher === undefined) delete process.env[AGENT_ACCOUNT_BIN_ENV];
  else process.env[AGENT_ACCOUNT_BIN_ENV] = previousLauncher;
  await rm(launcherDir, { recursive: true, force: true });
  await rm(toolchainDir, { recursive: true, force: true });
  await rm(plainDir, { recursive: true, force: true });
});

describe('the runtime of the coding agent', () => {
  it('is configured when the version that was tested is installed', async () => {
    const check = codingAgentRuntimeCheckOf({ state: 'installed', version: '1.17.1' });

    expect(check.id).toBe(CODING_AGENT_CHECK_ID);
    expect(check.status).toBe('ok');
    expect(check.version).toBe('1.17.1');
    // The check names the boundary that is verified elsewhere: the account
    // of the agent is what confines the sandbox.
    expect(check.detail).toContain('agent-account');
  });

  it('is missing when the runtime is not installed, and the doctor is not broken', async () => {
    const check = codingAgentRuntimeCheckOf({ state: 'missing' });

    expect(check.status).toBe('missing');
    expect(check.hint).toContain('deepagents@1.17.1');
    // The runtime is optional: the chat and the review do not need it, so
    // the report of the doctor stays healthy.
    expect(
      doctorReportOk([
        { id: 'chatgpt-use:toolchain', title: 'x', status: 'ok', detail: 'y' },
        check,
      ]),
    ).toBe(true);
  });

  it('refuses a version outside the tested line', async () => {
    const check = codingAgentRuntimeCheckOf({ state: 'installed', version: '1.16.0' });

    expect(check.status).toBe('unsupported');
    expect(check.detail).toContain('1.17.1');
  });

  it('tells a broken installation apart from a missing one', async () => {
    // The package is installed and its manifest cannot be read: the answer
    // is not "install it", and the doctor says so.
    const unreachable = codingAgentRuntimeCheckOf({ state: 'unreachable' });
    expect(unreachable.status).toBe('unreachable');
    expect(unreachable.hint).toContain('Reinstall');
    const malformed = codingAgentRuntimeCheckOf({ state: 'malformed' });
    expect(malformed.status).toBe('malformed');
    expect(malformed.detail).toContain('broken');
  });

  it('fails the doctor when a check that is not optional fails', () => {
    const failed = {
      id: 'chatgpt-use:toolchain',
      title: 'x',
      status: 'missing' as const,
      detail: 'y',
    };

    expect(doctorReportOk([failed])).toBe(false);
  });
});

describe('the doctor of 10x-chat', () => {
  it('passes on a healthy machine', async () => {
    const { runner } = fakeRunner();

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    expect(report.ok).toBe(true);
    expect(report.checks.length).toBeGreaterThan(0);
    // Every check counts, except the runtime of the coding agent: it is
    // optional, and a machine without it is not a broken machine.
    expect(
      report.checks
        .filter((check) => check.id !== CODING_AGENT_CHECK_ID)
        .every((check) => check.status === 'ok'),
    ).toBe(true);
  });

  it('names the CLI of the backend that nobody may replace', async () => {
    const { runner } = fakeRunner();

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    const check = checkOf(report, 'chatgpt-use:toolchain');
    expect(check.status).toBe('ok');
    expect(check.detail).toContain(toolchainDir);
  });

  it('names what the launcher of the account does', async () => {
    const { runner } = fakeRunner();

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    const check = checkOf(report, 'agent-account');
    expect(check.status).toBe('ok');
    // The path of the launcher and the account it enforces are named.
    expect(check.detail).toContain(launcherPath);
    expect(check.detail).toContain(`uid ${AGENT_UID}`);
    // The lifecycle of a run is the scope of the session of the launcher:
    // the scope holds the whole tree of the run.
    expect(check.detail).toContain('the scope of the session of the launcher');
  });

  it('tells the account of the agent and the policy of the project apart', async () => {
    const { runner } = fakeRunner();

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    // The account of the agent is verified; the policy of the project is a
    // second guarantee, and it has a check of its own.
    const project = checkOf(report, 'agent-account:project');
    expect(project.status).toBe('ok');
    expect(project.detail).toContain('the manifest of the project decides');
    expect(project.detail).toContain('worktree of this project is approved');
  });

  it('does not report ok when the launcher could not judge the worktree', async () => {
    // An unknown verdict is not an approved worktree: the check that does
    // not end is not a check that passed.
    const { runner } = fakeRunner({ agentAccount: { worktreeExit: 2 } });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    const project = checkOf(report, 'agent-account:project');
    expect(project.status).toBe('unreachable');
    expect(report.ok).toBe(false);
  });

  it('reports a worktree that is not approved', async () => {
    const { runner } = fakeRunner({
      agentAccount: {
        worktreeExit: 1,
        worktree: 'PASS the worktree is approved\nFAIL /work/tree: no group grant',
      },
    });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    const project = checkOf(report, 'agent-account:project');
    expect(project.status).toBe('unsupported');
    expect(project.detail).toContain('no group grant');
    expect(report.ok).toBe(false);
  });

  it('reports a project whose policy is not in force', async () => {
    const project = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-doctor-project-'));
    await writeFile(path.join(project, '.agent-isolation.yaml'), 'capabilities: []\n');
    const { runner } = fakeRunner({ agentAccount: { projectExit: 127 } });

    try {
      const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: project });

      const check = checkOf(report, 'agent-account:project');
      expect(check.status).toBe('unsupported');
      expect(check.detail).toContain('NOT in force');
      expect(report.ok).toBe(false);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });

  it('does not report an account that ran as the developer as enforced', async () => {
    const { runner } = fakeRunner({ agentAccount: { uid: String(process.getuid?.() ?? 0) } });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    const check = checkOf(report, 'agent-account');
    expect(check.status).toBe('unsupported');
    expect(report.ok).toBe(false);
  });

  it('reports a CLI of the backend that anybody may replace', async () => {
    // The program of the backend runs under the account of the agent, and
    // the account of the agent is a third party: a program in a directory
    // that anybody may write is not the program the doctor checked.
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-doctor-open-toolchain-'));
    const program = path.join(directory, 'chatgpt-use');
    await writeFile(program, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    // The file itself is writable by others: the umask of the machine may
    // keep the mode of a file that was written, and the rule of the trust
    // check is about the file that answers, not about the directory that
    // holds it.
    await chmod(program, 0o666);
    const { runner } = fakeRunner();

    try {
      const report = await runDoctor({ runner, toolchainDirs: [directory], cwd: workDir });

      const check = checkOf(report, 'chatgpt-use:toolchain');
      expect(check.status).toBe('unsupported');
      expect(check.detail).toContain('writable by group or by others');
      expect(report.ok).toBe(false);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('reports a launcher of the account that is not there', async () => {
    const { runner } = fakeRunner();
    process.env[AGENT_ACCOUNT_BIN_ENV] = path.join(launcherDir, 'agent-account-that-is-not-there');

    try {
      const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

      const check = checkOf(report, 'agent-account');
      expect(check.status).toBe('missing');
      expect(check.hint).toContain(AGENT_ACCOUNT_BIN_ENV);
      expect(report.ok).toBe(false);
    } finally {
      process.env[AGENT_ACCOUNT_BIN_ENV] = launcherPath;
    }
  });

  it('reports a launcher of the account that does not work', async () => {
    const { runner } = fakeRunner({ agentAccount: { checkExit: 2 } });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    const check = checkOf(report, 'agent-account');
    expect(check.status).toBe('unsupported');
    expect(check.detail).toContain('exit code 2');
  });

  it('reports an account that is turned off', async () => {
    const { runner } = fakeRunner();
    process.env.TEN_X_CHAT_AGENT_ACCOUNT = 'off';

    try {
      const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

      const check = checkOf(report, 'agent-account');
      expect(check.status).toBe('unsupported');
      expect(check.detail).toContain('run as the developer');
      expect(report.ok).toBe(false);
    } finally {
      delete process.env.TEN_X_CHAT_AGENT_ACCOUNT;
    }
  });

  it('reports a launcher without the session API as unsupported', async () => {
    // The lifecycle of a run is the scope of the session of the launcher,
    // and a launcher without the session API cannot bind a run to a scope:
    // the agent-controlled runs are refused. The doctor must not call that
    // a healthy machine.
    const { runner } = fakeRunner({ agentAccount: { sessionApi: false } });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    const check = checkOf(report, 'agent-account');
    expect(check.status).toBe('unsupported');
    expect(check.detail).toContain('no session API');
    expect(check.hint).toContain('TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE');
    expect(report.ok).toBe(false);
  });

  it('reports the group of the processes as a degraded mode', async () => {
    // The explicit opt-out of a developer whose launcher has no session
    // API: the runs go, and they say out loud that the stop of a run does
    // not reach a descendant that left the group.
    const { runner } = fakeRunner({ agentAccount: { sessionApi: false } });
    process.env.TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE = 'group';

    try {
      const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

      const check = checkOf(report, 'agent-account');
      expect(check.status).toBe('ok');
      expect(check.detail).toContain('the group of the processes');
      expect(check.detail).toContain('a descendant that left the group');
    } finally {
      delete process.env.TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE;
    }
  });

  it('reports a launcher without the hard stop of a scope as unsupported', async () => {
    // The session API stops a scope gracefully, and that is not the same
    // thing as being able to end it: the graceful stop waits for the own
    // timeout of the unit, and the escalation of a stop reaches the group
    // of the processes only. A descendant that left the group would
    // outlive a cancelled run — so the default lifecycle refuses such a
    // run before the program starts, and the doctor must not call that
    // machine healthy.
    const { runner } = fakeRunner({ agentAccount: { hardStop: false } });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    const check = checkOf(report, 'agent-account');
    expect(check.status).toBe('unsupported');
    expect(check.detail).toContain('hard stop of a scope');
    expect(check.hint).toContain('TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE');
    expect(report.ok).toBe(false);
  });

  it('reports the group of the processes as available without the hard stop', async () => {
    // The explicit opt-out of a developer: the runs of the machine go,
    // and the stop of a run does not reach a descendant that left the
    // group of the processes. The doctor says so out loud.
    const { runner } = fakeRunner({ agentAccount: { hardStop: false } });
    process.env.TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE = 'group';

    try {
      const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

      const check = checkOf(report, 'agent-account');
      expect(check.status).toBe('ok');
      expect(check.detail).toContain('the group of the processes');
      expect(check.detail).toContain('a descendant that left the group');
    } finally {
      delete process.env.TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE;
    }
  });

  it('reports a project without a manifest as unsupported', async () => {
    // The default isolation is the policy of a project: a project without
    // a manifest has no policy, and the runs of it are refused. The doctor
    // must not report that as a healthy machine.
    const { runner } = fakeRunner();

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: plainDir });

    const project = checkOf(report, 'agent-account:project');
    expect(project.status).toBe('unsupported');
    expect(project.detail).toContain('no manifest');
    expect(project.detail).toContain('refused');
    expect(report.ok).toBe(false);
  });

  it('reports the UID-only mode of a developer with a warning', async () => {
    // The explicit opt-out of the policy of a project: the runs of the
    // machine are UID-only, and the doctor says so out loud.
    const { runner } = fakeRunner();
    process.env.TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION = 'uid-only';

    try {
      const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: plainDir });

      const project = checkOf(report, 'agent-account:project');
      expect(project.status).toBe('ok');
      expect(project.detail).toContain('UID-only');
      expect(project.detail).toContain('not limited to the tree of a project');
    } finally {
      delete process.env.TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION;
    }
  });

  it('reports both opt-outs of a machine without the guarantees of the defaults', async () => {
    // The UID-only mode and the group of the processes: the runs of the
    // machine go, and neither guarantee of the defaults is there. The
    // doctor says both out loud.
    const { runner } = fakeRunner({ agentAccount: { sessionApi: false } });
    process.env.TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION = 'uid-only';
    process.env.TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE = 'group';

    try {
      const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: plainDir });

      expect(checkOf(report, 'agent-account').status).toBe('ok');
      const project = checkOf(report, 'agent-account:project');
      expect(project.status).toBe('ok');
      expect(project.detail).toContain('UID-only');
    } finally {
      delete process.env.TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION;
      delete process.env.TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE;
    }
  });

  it('reports a broken definition of the review catalog', async () => {
    const { runner } = fakeRunner();
    const directory = path.join(homeDir, 'review', 'prompts');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'broken.yaml'), 'id: [unclosed\n');

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir });

    const check = checkOf(report, 'review-catalog');
    expect(check.status).toBe('malformed');
    expect(check.detail).toContain('broken.yaml');
    expect(check.hint).toContain('review profiles validate');
    expect(report.ok).toBe(false);
  });

  it('names every problem of the catalog, not only the first', async () => {
    const { runner } = fakeRunner();
    const home = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-doctor-catalog-'));
    const prompts = path.join(home, 'review', 'prompts');
    const profiles = path.join(home, 'review', 'profiles');
    await mkdir(prompts, { recursive: true });
    await mkdir(profiles, { recursive: true });
    // Two malformed prompts, a prompt of an unsupported format version and a
    // profile that refers to a prompt that does not exist: four mistakes, and
    // the doctor names all of them.
    await writeFile(path.join(prompts, 'broken.yaml'), 'id: [unclosed\n');
    await writeFile(path.join(prompts, 'Not An Id.yaml'), 'version: 1\nid: x\n');
    await writeFile(
      path.join(prompts, 'future.yaml'),
      'version: 99\nid: future\nstage: correctness\ninstructions: text\n',
    );
    // A file that is not a definition is not a problem of the catalog: the
    // doctor does not name it.
    await writeFile(path.join(prompts, 'not-a-definition.txt'), 'ignored\n');
    await writeFile(
      path.join(profiles, 'mine.yaml'),
      [
        'version: 1',
        'id: mine',
        'summary: a profile of the user',
        'coverage:',
        '  roles: [correctness]',
        '  verification: false',
        '  assessment: false',
        '  settleEveryFinding: false',
        '  requiresIssue: false',
        'prompts:',
        '  correctness: missing-prompt',
        '',
      ].join('\n'),
    );

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: workDir, home });

    const check = checkOf(report, 'review-catalog');
    expect(check.status).toBe('malformed');
    expect(check.detail).toContain('broken.yaml');
    expect(check.detail).toContain('Not An Id.yaml');
    expect(check.detail).toContain('future.yaml');
    expect(check.detail).toContain('missing-prompt');
    expect(check.detail).not.toContain('not-a-definition.txt');
    expect(report.ok).toBe(false);
  });

  it('reports a broken skill of the repository', async () => {
    const { runner } = fakeRunner();
    const worktree = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-doctor-repo-'));
    await mkdir(path.join(worktree, '.git'), { recursive: true });
    await mkdir(path.join(worktree, '.agents', 'skills', 'broken'), { recursive: true });
    await writeFile(
      path.join(worktree, '.agents', 'skills', 'broken', 'SKILL.md'),
      '# no frontmatter\n',
    );

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir], cwd: worktree });

    const check = checkOf(report, 'project-skills');
    expect(check.status).toBe('malformed');
    expect(check.detail).toContain('SKILL.md');
    expect(report.ok).toBe(false);
  });

  it('never sends a prompt and never touches a notebook', async () => {
    const { runner, calls } = fakeRunner();

    await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    // No turn of a model, no mutation of a notebook: the doctor only reads.
    expect(
      calls.some(
        (call) =>
          call.command === 'chatgpt-use' && call.args[0] === 'ask' && !call.args.includes('--help'),
      ),
    ).toBe(false);
    expect(
      calls.some(
        (call) =>
          call.command === 'notebooklm' &&
          ['create', 'source'].includes(call.args[0] ?? '') &&
          !call.args.includes('--help'),
      ),
    ).toBe(false);
    // The login of notebooklm is probed passively — the probe writes nothing.
    const auth = calls.find(
      (call) => call.command === 'notebooklm' && call.args.includes('--passive'),
    );
    expect(auth?.args).toContain('--passive');
  });

  it('checks the CLIs of the backend in the account of the agent', async () => {
    // The CLIs of the backend run as the agent: a check of them in the
    // environment of the developer answers a question about a program that
    // never answers. The browser of the developer stays on the host.
    const host = fakeRunner();
    const agent = fakeRunner();

    await runDoctor({
      runner: host.runner,
      agentRunner: agent.runner,
      toolchainDirs: [toolchainDir],
    });

    const names = (calls: Call[]): string[] => calls.map((call) => path.basename(call.command));
    expect(names(agent.calls)).toContain('chatgpt-use');
    expect(names(agent.calls)).toContain('notebooklm');
    expect(names(host.calls)).not.toContain('chatgpt-use');
    expect(names(host.calls)).not.toContain('notebooklm');
    expect(names(host.calls)).toContain('chrome-use');
    expect(names(agent.calls)).not.toContain('chrome-use');
  });

  it('reports a token of chatgpt-use that the account of the agent does not hold', async () => {
    // The CLI is installed and Chrome is connected, but `chatgpt-use init`
    // never ran as the agent: every request of the backend fails with a
    // login error.
    const { runner } = fakeRunner({ tokenExit: 1 });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'chatgpt-use:auth');
    expect(check.status).toBe('unauthenticated');
    expect(check.hint).toContain('10x-chat login');
    expect(report.ok).toBe(false);
  });

  it('reports a token of chatgpt-use that could not be asked for', async () => {
    // The account refused the probe: the state of the token is unknown, and
    // an unknown state is not a login.
    const { runner } = fakeRunner({ tokenUnreachable: true });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    expect(checkOf(report, 'chatgpt-use:auth').status).toBe('unreachable');
    expect(report.ok).toBe(false);
  });

  it('reports a token of chatgpt-use that could not be parsed', async () => {
    // The account of the agent has no interpreter to parse the file with:
    // the state of the token is unknown, and an unknown state is not a
    // login.
    const { runner } = fakeRunner({ tokenExit: 3 });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'chatgpt-use:auth');
    expect(check.status).toBe('unreachable');
    expect(check.detail).toContain('interpreter');
  });

  it('reports a probe of the token that the launcher refused', async () => {
    // The launcher refused the run of the probe: nothing is known about the
    // token, and nothing is claimed about it.
    const { runner } = fakeRunner({ tokenExit: 2 });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    expect(checkOf(report, 'chatgpt-use:auth').status).toBe('unreachable');
  });

  it('reports a probe of the token that answered with an unknown code', async () => {
    const { runner } = fakeRunner({ tokenExit: 5 });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    expect(checkOf(report, 'chatgpt-use:auth').status).toBe('malformed');
  });

  it('never puts the token of chatgpt-use into the report', async () => {
    // The probe answers with an exit code, never with the token itself.
    const { runner } = fakeRunner({ tokenOut: 'the-secret-token' });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    expect(JSON.stringify(report)).not.toContain('the-secret-token');
  });

  it('asks the account of the agent about the token, not the developer', async () => {
    // The token of the developer is a token the backend never reads: the
    // probe has to run where the backend runs.
    const { runner, calls } = fakeRunner();

    await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const probe = calls.find((call) => call.command === '/bin/sh');
    expect(probe?.args[0]).toBe('-c');
    expect(probe?.args[1]).toContain('$HOME/.chatgpt-use/auth.json');
  });

  it('reports a missing executable', async () => {
    const { runner } = fakeRunner({ missing: ['chatgpt-use'] });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    expect(report.ok).toBe(false);
    const check = checkOf(report, 'chatgpt-use');
    expect(check.status).toBe('missing');
    expect(check.hint).toContain('chatgpt-use');
  });

  it('reports a version outside the supported range', async () => {
    const { runner } = fakeRunner({ versions: { 'chatgpt-use': 'chatgpt-use 9.9.9' } });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'chatgpt-use');
    expect(check.status).toBe('unsupported');
    expect(check.version).toBe('9.9.9');
  });

  it('reports a version that cannot be read', async () => {
    const { runner } = fakeRunner({ versions: { 'chatgpt-use': 'chatgpt-use (no version here)' } });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    expect(checkOf(report, 'chatgpt-use').status).toBe('malformed');
  });

  it('reports a version the CLI printed but then failed', async () => {
    // A banner is not the health of an executable: the exit code is.
    const { runner } = fakeRunner({ versionExit: { 'chatgpt-use': 1 } });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'chatgpt-use');
    expect(check.status).toBe('malformed');
    expect(check.detail).toContain('exit code 1');
  });

  it('reports a flag the CLI does not know any more', async () => {
    const { runner } = fakeRunner({
      help: { 'chatgpt-use ask': '--json\n--request-id <ID>\n--busy <BUSY>' },
    });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'chatgpt-use:ask');
    expect(check.status).toBe('unsupported');
    expect(check.detail).toContain('--session');
    expect(check.detail).toContain('--output-schema');
  });

  it('does not read the flag of another option as the flag itself', async () => {
    // A flag is a whole option name: `--busy-timeout` does not promise
    // `--busy`, and `--no-stdin` does not promise `--stdin`.
    const { runner } = fakeRunner({
      help: { 'chatgpt-use ask': '--json\n--no-stdin\n--busy-timeout <MS>\n' },
    });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'chatgpt-use:ask');
    expect(check.status).toBe('unsupported');
    expect(check.detail).toContain('--stdin');
    expect(check.detail).toContain('--busy');
    // The option that is really there is not reported as missing.
    expect(check.detail).not.toContain('--no-stdin');
  });

  it('reports a flag of the resume that the CLI does not know any more', async () => {
    // The resume of 10x-chat carries the model and the bound of the turn of
    // the request: a CLI that does not know them cannot run it.
    const { runner } = fakeRunner({
      help: { 'chatgpt-use resume': '--session <SESSION>\n--output-schema <FILE>\n--busy <BUSY>' },
    });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'chatgpt-use:resume');
    expect(check.status).toBe('unsupported');
    expect(check.detail).toContain('--model');
    expect(check.detail).toContain('--timeout');
  });

  it('reports a command whose help failed', async () => {
    // The help was printed, but the command failed: the flags are not a
    // contract the CLI keeps.
    const { runner } = fakeRunner({ helpExit: { 'chatgpt-use ask': 2 } });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'chatgpt-use:ask');
    expect(check.status).toBe('unsupported');
    expect(check.detail).toContain('exit code 2');
  });

  it('reports a command whose help did not answer', async () => {
    const { runner } = fakeRunner({ helpTimeout: ['chatgpt-use ask'] });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'chatgpt-use:ask');
    expect(check.status).toBe('unreachable');
  });

  it('reports a notebooklm that is not logged in', async () => {
    const { runner } = fakeRunner({ auth: AUTH_ERROR });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    const check = checkOf(report, 'notebooklm:auth');
    expect(check.status).toBe('unauthenticated');
    expect(check.detail).toContain('not logged in');
  });

  it('reports a Chrome that is not connected', async () => {
    const { runner } = fakeRunner({
      browsers: JSON.stringify({ data: { browsers: [{ name: 'Work', connected: false }] } }),
    });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    expect(checkOf(report, 'chrome').status).toBe('unreachable');
  });

  it('reports an answer of the CLI that cannot be read', async () => {
    const { runner } = fakeRunner({ browsers: 'not json at all' });

    const report = await runDoctor({ runner, toolchainDirs: [toolchainDir] });

    expect(checkOf(report, 'chrome').status).toBe('malformed');
  });

  it('skips the Chrome check when it is asked to', async () => {
    const { runner, calls } = fakeRunner();

    const report = await runDoctor({ runner, skipChrome: true, toolchainDirs: [toolchainDir] });

    expect(report.checks.some((check) => check.id === 'chrome')).toBe(false);
    expect(calls.some((call) => call.args[0] === 'browsers')).toBe(false);
  });
});

describe('the supported versions of the external CLIs', () => {
  it('holds a version inside the range', () => {
    expect(isVersionSupported('0.1.0', '>=0.1.0 <0.2.0')).toBe(true);
    expect(isVersionSupported('0.1.7', '>=0.1.0 <0.2.0')).toBe(true);
    expect(isVersionSupported('1.5.296', '>=1.5.0 <1.6.0')).toBe(true);
  });

  it('refuses a version outside the range', () => {
    expect(isVersionSupported('0.2.0', '>=0.1.0 <0.2.0')).toBe(false);
    expect(isVersionSupported('0.0.9', '>=0.1.0 <0.2.0')).toBe(false);
    expect(isVersionSupported('1.6.0', '>=1.5.0 <1.6.0')).toBe(false);
  });
});
