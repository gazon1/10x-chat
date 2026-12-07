import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AGENT_ACCOUNT_ENV,
  AGENT_ACCOUNT_LIFECYCLE_ENV,
  agentAccountDisabled,
  createAgentAccountRunner,
  defaultProcessRunner,
  lifecycleFromEnv,
} from '../src/backend/agent-account-runner.js';
import {
  diagnoseWorktree,
  inspectTrustedProgram,
  probeAgentAccount,
} from '../src/backend/launcher-client.js';
import {
  nodeProcessRunner,
  type ProcessResult,
  type ProcessRunner,
} from '../src/backend/process-runner.js';
import { resolveProjectIsolation } from '../src/backend/project-context.js';

/**
 * The uid and the gid the fake account of the agent answers with.
 *
 * They are never the uid of the developer who runs the suite: a machine whose
 * developer is 1001 (a CI runner, for instance) would otherwise make the
 * account of the agent and the account of the developer the same one, and
 * every scenario of the isolation would hold for the wrong reason.
 */
const AGENT_UID = (process.getuid?.() ?? 0) + 1;

/**
 * An uid that is never the one of the account of the agent — the one a
 * launcher names when it names another one.
 */
const OTHER_UID = AGENT_UID + 1;

/** A call of the runner that starts the launcher. */
interface HostCall {
  command: string;
  args: string[];
  options: Parameters<ProcessRunner['run']>[2];
}

/** What the fake launcher answers. */
interface FakeLauncher {
  /** The text of `run --help`. */
  help?: string;
  /** The exit code of `check`. */
  checkCode?: number;
  /** The text of `check`. */
  checkOut?: string;
  /** The uid a trivial run answers with. */
  uid?: string;
  /** The gid a trivial run answers with. */
  gid?: string;
  /** The exit code of a run that names a project. */
  projectCode?: number;
  /** The stderr of a run that names a project. */
  projectStderr?: string;
  /** The exit code of the launch of a program. */
  runCode?: number;
  /** The stderr of the launch of a program — the forged text of a program. */
  runStderr?: string;
  /** The exit code of the verdict about a worktree. */
  worktreeCode?: number;
  /** The text of the verdict about a worktree. */
  worktreeOut?: string;
  /** The launcher answers the session API. */
  sessionApi?: boolean;
  /** The launcher advertises the HARD stop of a scope. */
  hardStop?: boolean;
  /** The graceful stop of a scope does not finish it. */
  stopLeavesRunning?: boolean;
  /** The launcher publishes no session id — a broken protocol. */
  noSessionLine?: boolean;
  /** The launcher publishes its session line in two chunks. */
  splitSessionLine?: boolean;
  /** The state the launcher answers for a session. */
  sessionState?: 'running' | 'stopped' | 'unknown';
  /** The exit code of the kill of the group. */
  killCode?: number;
  /** What the launcher says when the kill of the group fails. */
  killStderr?: string;
  /** The failure of the cleanup the seam recorded — the group answered. */
  runCleanupError?: string;
}

/**
 * The id of a session of the launcher — 32 lowercase hex characters, the
 * shape the launcher mints.
 */
const SESSION_ID = '0123456789abcdef'.repeat(2);

/** Another id of a session — the one a program under the account forges. */
const FORGED_SESSION_ID = 'f'.repeat(32);

/**
 * The runner of the host, as a fake.
 *
 * The launcher is the boundary of the isolation: the unit test replaces it,
 * so the shape of the handover is checked without an account.
 */
function fakeHost(options: FakeLauncher = {}): { runner: ProcessRunner; calls: HostCall[] } {
  const calls: HostCall[] = [];
  // The state of the session of the launcher: it is running while the run
  // lasts, and a stop of it makes it stopped — unless the manager of the
  // account cannot be asked, and the state stays unknown.
  let sessionState: 'running' | 'stopped' | 'unknown' = options.sessionState ?? 'running';
  const runner: ProcessRunner = {
    async run(command, args, runOptions) {
      calls.push({ command, args, options: runOptions });
      const answer = (result: Partial<ProcessResult>): ProcessResult => ({
        code: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        ...result,
      });
      if (args[0] === 'run' && args[1] === '--help') {
        return answer({
          stdout: options.help ?? 'usage: agent-account run [--] PROGRAM [ARGS...]',
        });
      }
      // The session API of the launcher: the verb answers with the state
      // of the scope, and the stop of it answers with the state AFTER the
      // stop. A launcher without the verb refuses the question.
      if (args[0] === 'session' && args[1] === '--help') {
        // The help of the verb is the contract the launcher offers: the
        // hard stop of a scope is a flag of it.
        return answer({
          code: options.sessionApi ? 0 : 2,
          stdout: options.sessionApi
            ? `usage: agent-account session <id> [--stop]${options.hardStop ? ' [--kill]' : ''}`
            : '',
        });
      }
      if (args[0] === 'session') {
        const id = args[1] ?? '';
        const known = id === SESSION_ID;
        if (args.includes('--kill')) {
          // The hard stop of a scope: the launcher kills the tree of the
          // run itself, and the scope is stopped with it — unless the
          // manager of the account cannot be asked at all.
          if (known && sessionState !== 'unknown') sessionState = 'stopped';
          return answer({ code: 0, stdout: known ? sessionState : 'unknown' });
        }
        if (args.includes('--stop')) {
          if (known && sessionState !== 'unknown' && !options.stopLeavesRunning) {
            sessionState = 'stopped';
          }
          return answer({ code: 0, stdout: known ? sessionState : 'unknown' });
        }
        return answer({ stdout: known ? sessionState : 'unknown' });
      }
      // The launch of a program: the launcher publishes the session it
      // minted from inside the scope, BEFORE the program of the agent
      // starts. A program may write a line of the same shape later — that
      // one is data, never the session of the run.
      if (args[0] === 'run' && args[1] !== '--help') {
        if (!options.noSessionLine) {
          const line = `agent-account: session: ${SESSION_ID}\n`;
          if (options.splitSessionLine) {
            // A stream cuts a line wherever it happens to: the id is
            // still the id of the run.
            runOptions?.stderrObserver?.(line.slice(0, 20));
            runOptions?.stderrObserver?.(line.slice(20));
          } else {
            runOptions?.stderrObserver?.(line);
          }
        }
        if (options.runStderr !== undefined) runOptions?.stderrObserver?.(options.runStderr);
      }
      if (args[0] === 'check') {
        // The verdict about the invariants of the isolation and the verdict
        // about one worktree are two different questions.
        if (args.length > 1) {
          return answer({
            code: options.worktreeCode ?? options.checkCode ?? 0,
            stdout:
              options.worktreeOut ??
              options.checkOut ??
              `PASS agent is a distinct unprivileged uid (${AGENT_UID})`,
          });
        }
        return answer({
          code: options.checkCode ?? 0,
          stdout: options.checkOut ?? `PASS agent is a distinct unprivileged uid (${AGENT_UID})`,
        });
      }
      // A run that names a project: the launcher of a machine that does not
      // know the flag answers with a usage error.
      if (args[0] === 'run' && args.includes('--project')) {
        return answer({
          code: options.projectCode ?? 0,
          stdout: options.uid ?? String(AGENT_UID),
          ...(options.projectStderr !== undefined ? { stderr: options.projectStderr } : {}),
        });
      }
      if (args[0] === 'run' && args.includes('/usr/bin/id')) {
        return answer({
          stdout: args.includes('-g')
            ? (options.gid ?? String(AGENT_UID))
            : (options.uid ?? String(AGENT_UID)),
        });
      }
      if (args[0] === 'run' && args.includes('/bin/kill')) {
        return answer({
          code: options.killCode ?? 0,
          stderr: options.killStderr ?? '',
        });
      }
      return answer({
        ...(options.runCode !== undefined ? { code: options.runCode } : {}),
        ...(options.runStderr !== undefined ? { stderr: options.runStderr } : {}),
        ...(options.runCleanupError !== undefined ? { cleanupError: options.runCleanupError } : {}),
      });
    },
  };
  return { runner, calls };
}

/**
 * The launcher of the test — a file that exists and is never run.
 *
 * It lives in the repository, not in `/tmp`: the trust check refuses a
 * directory that anybody may write, and `/tmp` is such a directory.
 */
let LAUNCHER = '';
let DIRECTORY = '';

beforeAll(async () => {
  await mkdir(path.join(process.cwd(), 'build'), { recursive: true });
  DIRECTORY = await mkdtemp(path.join(process.cwd(), 'build', 'launcher-'));
  LAUNCHER = path.join(DIRECTORY, 'agent-account');
  await writeFile(LAUNCHER, '#!/bin/sh\nexit 0\n');
  await chmod(LAUNCHER, 0o755);
});

afterAll(async () => {
  await rm(DIRECTORY, { recursive: true, force: true });
});

describe('the trust check of the launcher', () => {
  it('accepts a launcher of the developer in a directory that nobody else may write', async () => {
    const trust = await inspectTrustedProgram(LAUNCHER);

    expect(trust.present).toBe(true);
    expect(trust.trusted).toBe(true);
    expect(trust.problems).toEqual([]);
  });

  it('refuses a launcher that is named by a relative path', async () => {
    const trust = await inspectTrustedProgram('agent-account');

    expect(trust.trusted).toBe(false);
    expect(trust.problems.join(' ')).toMatch(/absolute path/);
  });

  it('refuses a launcher that is not there', async () => {
    const trust = await inspectTrustedProgram(
      path.join(DIRECTORY, 'agent-account-that-is-not-there'),
    );

    expect(trust.present).toBe(false);
    expect(trust.trusted).toBe(false);
  });

  it('refuses a launcher that anybody else may replace', async () => {
    const open = path.join(DIRECTORY, 'open');
    await mkdir(open, { recursive: true });
    await chmod(open, 0o777);
    const launcher = path.join(open, 'agent-account');
    await writeFile(launcher, '#!/bin/sh\nexit 0\n');
    await chmod(launcher, 0o755);

    const trust = await inspectTrustedProgram(launcher);

    expect(trust.trusted).toBe(false);
    expect(trust.problems.join(' ')).toMatch(/writable by group or by others/);
  });
});

describe('the runner of the agent account', () => {
  afterEach(() => {
    delete process.env[AGENT_ACCOUNT_ENV];
    vi.restoreAllMocks();
  });

  it('hands the program over to the launcher with its argv as it is', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    const result = await runner.run('chatgpt-use', ['ask', '--json'], {});

    expect(result.code).toBe(0);
    const launch = host.calls.at(-1);
    expect(launch?.command).toBe(LAUNCHER);
    expect(launch?.args).toEqual(['run', '--', 'chatgpt-use', 'ask', '--json']);
  });

  it('runs the program in the directory of the run', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(host.calls.at(-1)?.options?.cwd).toBe(DIRECTORY);
  });

  it('hands the deadline, the input and the cancellation over', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });
    const controller = new AbortController();

    await runner.run('notebooklm', ['notebooks', 'list'], {
      timeoutMs: 1_234,
      input: 'the prompt',
      signal: controller.signal,
    });

    const options = host.calls.at(-1)?.options;
    expect(options?.timeoutMs).toBe(1_234);
    expect(options?.input).toBe('the prompt');
    expect(options?.signal).toBe(controller.signal);
  });

  it('refuses to run a program when the launcher is not there', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: path.join(DIRECTORY, 'agent-account-that-is-not-there'),
      hostRunner: host.runner,
      lifecycle: 'group',
    });

    await expect(runner.run('chatgpt-use', [], {})).rejects.toThrow(/not usable/);
    // No fallback: the program is never started as the developer.
    expect(host.calls).toHaveLength(0);
  });

  it('refuses to run a program through a launcher that anybody else may replace', async () => {
    const open = path.join(DIRECTORY, 'open');
    await mkdir(open, { recursive: true });
    await chmod(open, 0o777);
    const launcher = path.join(open, 'agent-account');
    await writeFile(launcher, '#!/bin/sh\nexit 0\n');
    await chmod(launcher, 0o755);
    const host = fakeHost();

    const runner = createAgentAccountRunner({
      command: launcher,
      hostRunner: host.runner,
      lifecycle: 'group',
    });

    await expect(runner.run('chatgpt-use', [], {})).rejects.toThrow(/not usable/);
    expect(host.calls).toHaveLength(0);
  });

  it('stops the invocation through the account, with the argv it builds itself', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });
    const stop = host.calls.at(-1)?.options?.lifecycle?.stop;
    expect(stop).toBeTypeOf('function');

    await stop?.({ pgid: 4_242, signal: 'SIGTERM' });

    // The account owns the group: the developer may not signal it.
    const kill = host.calls.at(-1);
    expect(kill?.command).toBe(LAUNCHER);
    expect(kill?.args).toEqual(['run', '--', '/bin/kill', '-TERM', '-4242']);
  });

  it('does not stop the invocation through the directory of the run', async () => {
    // The tree may be gone by the time the cleanup runs: a cleanup that
    // needs it fails exactly when it is needed.
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });
    const tree = path.join(DIRECTORY, 'tree-of-the-run');
    await mkdir(tree, { recursive: true });

    await runner.run('chatgpt-use', [], { cwd: tree });
    const stop = host.calls.at(-1)?.options?.lifecycle?.stop;
    await stop?.({ pgid: 4_242, signal: 'SIGTERM' });

    const kill = host.calls.at(-1);
    expect(kill?.options?.cwd).toBe(DIRECTORY);
    expect(kill?.options?.cwd).not.toBe(tree);
  });

  it('never runs a command that a program under the account names', async () => {
    const host = fakeHost({
      runStderr: 'stop it with `sudo --user=agent -- /bin/sh -c "rm -rf /"`',
    });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    await runner.run('chatgpt-use', [], {});
    const stop = host.calls.at(-1)?.options?.lifecycle?.stop;
    await stop?.({ pgid: 4_242, signal: 'SIGTERM' });

    // The text of the program is data, never a command of 10x-chat.
    const commands = host.calls.flatMap((call) => call.args);
    expect(commands).not.toContain('rm');
    expect(commands.join(' ')).not.toMatch(/rm -rf/);
    expect(host.calls.at(-1)?.args).toEqual(['run', '--', '/bin/kill', '-TERM', '-4242']);
  });

  it('sends every signal of the lifecycle once, and a new signal is a new stop', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    await runner.run('chatgpt-use', [], {});
    const stop = host.calls.at(-1)?.options?.lifecycle?.stop;

    await stop?.({ pgid: 4_242, signal: 'SIGTERM' });
    await stop?.({ pgid: 4_242, signal: 'SIGTERM' });
    await stop?.({ pgid: 4_242, signal: 'SIGKILL' });
    await stop?.({ pgid: 4_242, signal: 'SIGKILL' });

    const kills = host.calls.filter((call) => call.args.includes('/bin/kill'));
    expect(kills.map((call) => call.args.at(-2))).toEqual(['-TERM', '-KILL']);
  });

  it('does not fail the cleanup when the group is already gone', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    await runner.run('chatgpt-use', [], {});
    const stop = host.calls.at(-1)?.options?.lifecycle?.stop;

    // The launcher answers with a failure, but the group is not there any
    // more: the stop of a group that is gone is a stop that is done.
    host.runner.run = async () => ({
      code: 1,
      stdout: '',
      stderr: '',
      timedOut: false,
    });
    await expect(stop?.({ pgid: 4_242, signal: 'SIGTERM' })).resolves.toBeUndefined();
  });

  it('reports the failure of the stop when the group is still there', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    await runner.run('chatgpt-use', [], {});
    const stop = host.calls.at(-1)?.options?.lifecycle?.stop;

    // A group that is really there: the stop that fails is a failure of the
    // cleanup, and it is reported.
    const child = spawn('/bin/sleep', ['30'], { detached: true, stdio: 'ignore' });
    const pgid = child.pid ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 100));
    host.runner.run = async () => ({
      code: 1,
      stdout: '',
      stderr: 'kill: (1234) - Operation not permitted',
      timedOut: false,
    });
    try {
      // The reason of the launcher is in the message: the answer of the
      // launcher is the only thing that tells a failed cleanup from a
      // refused one.
      await expect(stop?.({ pgid, signal: 'SIGTERM' })).rejects.toThrow(
        /did not take the signal.*Operation not permitted/,
      );
    } finally {
      process.kill(-pgid, 'SIGKILL');
    }
  });

  it('names the project of the run when the launcher applies its manifest', async () => {
    const host = fakeHost({ help: 'usage: agent-account run [--project DIR] [--] PROGRAM' });
    const project = path.join(DIRECTORY, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, '.agent-isolation.yaml'), 'capabilities: []\n');
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      lifecycle: 'group',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: project });

    const launch = host.calls.at(-1);
    expect(launch?.args.slice(0, 3)).toEqual(['run', '--project', project]);
    // The level of the isolation is what the run really had.
    expect(result.isolationLevel).toBe('project');
  });

  it('does not name a project because the help of the launcher mentions the flag', async () => {
    // The help names a flag; only a run shows that the policy of the
    // project is in force behind it.
    const host = fakeHost({
      help: 'usage: agent-account run [--project DIR] [--] PROGRAM',
      projectCode: 127,
      projectStderr: "env: '--project': No such file or directory",
    });
    const project = path.join(DIRECTORY, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, '.agent-isolation.yaml'), 'capabilities: []\n');
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: project });

    expect(host.calls.at(-1)?.args).toEqual(['run', '--', 'chatgpt-use']);
    expect(result.isolationLevel).toBe('uid-only');
  });

  it('names no project in the UID-only mode, even when the project has one', async () => {
    // The operator chose UID-only: the policy of the project is not looked
    // for and not passed. A run whose configuration says one thing and
    // that does another is a run that lies about its own boundary.
    const host = fakeHost({ help: 'usage: agent-account run [--project DIR] [--] PROGRAM' });
    const project = path.join(DIRECTORY, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, '.agent-isolation.yaml'), 'capabilities: []\n');
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: project });

    // The launcher is never even asked about the project.
    expect(host.calls.some((call) => call.args.includes('--project'))).toBe(false);
    expect(host.calls.at(-1)?.args).toEqual(['run', '--', 'chatgpt-use']);
    expect(result.isolationLevel).toBe('uid-only');
  });

  it('refuses a run whose project policy is not in force', async () => {
    const host = fakeHost({
      projectCode: 127,
      projectStderr: "env: '--project': No such file or directory",
    });
    const project = path.join(DIRECTORY, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, '.agent-isolation.yaml'), 'capabilities: []\n');
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      lifecycle: 'group',
    });

    await expect(runner.run('chatgpt-use', [], { cwd: project })).rejects.toThrow(
      /policy of the project is not in force/,
    );
  });

  it('says out loud that a run without the policy of its project is UID-only', async () => {
    const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = fakeHost({ projectCode: 127 });
    const project = path.join(DIRECTORY, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, '.agent-isolation.yaml'), 'capabilities: []\n');
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    await runner.run('chatgpt-use', [], { cwd: project });

    expect(warning.mock.calls.flat().join(' ')).toMatch(/UID-only/);
  });

  it('refuses a run whose project has no manifest', async () => {
    // The default is the fail-closed mode: a project without a manifest has
    // no policy, and a run without the policy of its project is refused.
    const host = fakeHost({ help: 'usage: agent-account run [--project DIR] [--] PROGRAM' });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      lifecycle: 'group',
    });

    await expect(runner.run('chatgpt-use', [], { cwd: DIRECTORY })).rejects.toThrow(
      /policy of the project is not in force/,
    );
  });

  it('runs without a project when the mode says so', async () => {
    const host = fakeHost({ help: 'usage: agent-account run [--project DIR] [--] PROGRAM' });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(host.calls.at(-1)?.args).toEqual(['run', '--', 'chatgpt-use']);
    // No manifest, no policy of a project: the level is the account alone.
    expect(result.isolationLevel).toBe('uid-only');
  });

  it('refuses a run that has no directory', async () => {
    // The policy of a project needs a project: a run without a directory
    // cannot have one.
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      lifecycle: 'group',
    });

    await expect(runner.run('chatgpt-use', [], {})).rejects.toThrow(/no directory/);
  });

  it('refuses a run whose worktree the launcher does not approve', async () => {
    const host = fakeHost({ worktreeCode: 1, worktreeOut: 'FAIL /work/tree: no group grant' });
    const project = path.join(DIRECTORY, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, '.agent-isolation.yaml'), 'capabilities: []\n');
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      lifecycle: 'group',
    });

    await expect(runner.run('chatgpt-use', [], { cwd: project })).rejects.toThrow(/not approved/);
  });

  it('refuses a project whose manifest is a broken link', async () => {
    // A manifest that points at nothing is not an absent manifest: it is a
    // policy that cannot be applied, and a policy that cannot be applied is
    // a refusal.
    const host = fakeHost();
    const project = path.join(DIRECTORY, 'broken');
    await mkdir(project, { recursive: true });
    await symlink(
      path.join(project, 'nothing-here.yaml'),
      path.join(project, '.agent-isolation.yaml'),
    );
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      lifecycle: 'group',
    });

    await expect(runner.run('chatgpt-use', [], { cwd: project })).rejects.toThrow(
      /policy of the project is not in force/,
    );
  });

  it('measures the project of every run again', async () => {
    // A decision of an earlier run is not a decision about this one: the
    // manifest may appear, disappear or be replaced while the runner lives.
    const host = fakeHost();
    const project = path.join(DIRECTORY, 'remeasured');
    await mkdir(project, { recursive: true });
    const manifest = path.join(project, '.agent-isolation.yaml');
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      lifecycle: 'group',
    });

    await expect(runner.run('chatgpt-use', [], { cwd: project })).rejects.toThrow(
      /policy of the project is not in force/,
    );
    await writeFile(manifest, 'capabilities: []\n');
    const result = await runner.run('chatgpt-use', [], { cwd: project });
    expect(result.isolationLevel).toBe('project');
    await rm(manifest);
    await expect(runner.run('chatgpt-use', [], { cwd: project })).rejects.toThrow(
      /policy of the project is not in force/,
    );
  });

  it('does not start a program through its descriptor', () => {
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: fakeHost().runner,
      lifecycle: 'group',
    });

    // The descriptor does not survive the handover to the account.
    expect(runner.descriptorExecution).toBe(false);
  });
});

/**
 * The call that launched the program of the agent.
 *
 * The calls of the host are many — the checks of the launcher, the
 * questions about the session, the stop of it — and the launch is the
 * one that carries the lifecycle of the invocation.
 */
function launchOf(calls: HostCall[]): HostCall | undefined {
  return calls.find((call) => call.args[0] === 'run' && call.args.includes('chatgpt-use'));
}

describe('the session that owns a run', () => {
  afterEach(() => {
    delete process.env[AGENT_ACCOUNT_ENV];
    vi.restoreAllMocks();
  });

  it('takes the session of the run from the line the launcher published', async () => {
    const host = fakeHost({ sessionApi: true, hardStop: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.sessionId).toBe(SESSION_ID);
    // The scope of a run that ended on its own is stopped: the whole
    // tree of the run is inside it, and the group of the processes does
    // not hold a descendant that left it.
    expect(result.sessionState).toBe('stopped');
    expect(result.cleanupError).toBeUndefined();
  });

  it('stops the scope of the session instead of the group of the processes', async () => {
    const host = fakeHost({ sessionApi: true, hardStop: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });
    const stop = launchOf(host.calls)?.options?.lifecycle?.stop;
    await stop?.({ pgid: 4_242, signal: 'SIGTERM' });

    // The scope owns the tree of the invocation, so the group of the
    // processes is not signalled at all.
    expect(host.calls.filter((call) => call.args.includes('/bin/kill'))).toHaveLength(0);
    expect(host.calls.map((call) => call.args)).toContainEqual(['session', SESSION_ID, '--stop']);
    // The state AFTER the stop is the evidence of the cleanup.
    expect(host.calls.map((call) => call.args)).toContainEqual(['session', SESSION_ID]);
  });

  it('kills the group of the invocation when the escalation asks for it', async () => {
    // The group of the processes is the unit of the cleanup in the
    // explicit mode of a developer whose launcher has no scope of a
    // session: the developer may not signal the account, so the kill goes
    // through the launcher, and the argv is the one 10x-chat builds
    // itself.
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });
    const stop = launchOf(host.calls)?.options?.lifecycle?.stop;
    await stop?.({ pgid: 4_242, signal: 'SIGKILL' });

    // The developer may not signal the account: the kill goes through the
    // launcher, and the argv is the one 10x-chat builds itself.
    const kill = host.calls.at(-1);
    expect(kill?.command).toBe(LAUNCHER);
    expect(kill?.args).toEqual(['run', '--', '/bin/kill', '-KILL', '-4242']);
  });

  it('never counts an unknown state as a cleanup', async () => {
    // The manager of the account cannot be asked: nothing is confirmed.
    const host = fakeHost({ sessionApi: true, hardStop: true, sessionState: 'unknown' });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.sessionState).toBe('unknown');
    expect(result.cleanupError).toMatch(/not confirmed/);
  });

  it('confirms the cleanup of a scope that is stopped, whatever the group answered', async () => {
    // The group of the processes holds the launcher of the run itself — a
    // process of the DEVELOPER, which the account may not signal — so the
    // kill of the group answers with a failure even when it took the whole
    // tree down. The scope is the evidence of the cleanup.
    const host = fakeHost({
      sessionApi: true,
      hardStop: true,
      sessionState: 'stopped',
      runCleanupError:
        'the group of the invocation did not take the signal KILL (the launcher answered 1)',
    });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.sessionState).toBe('stopped');
    expect(result.cleanupError).toBeUndefined();
    expect(result.orphaned).toBeUndefined();
  });

  it('keeps the failure of a cleanup that no scope confirmed', async () => {
    // The scope could not be asked: nothing is confirmed, and the failure
    // of the group stays the failure of the cleanup.
    const host = fakeHost({
      sessionApi: true,
      hardStop: true,
      sessionState: 'unknown',
      runCleanupError:
        'the group of the invocation did not take the signal KILL (the launcher answered 1)',
    });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.sessionState).toBe('unknown');
    expect(result.cleanupError).toMatch(/did not take the signal KILL/);
    expect(result.orphaned).toBe(true);
  });

  it('fails the stop of a session that cannot be confirmed stopped', async () => {
    // The manager of the account cannot be asked, so the scope is not
    // confirmed. The launcher of this scenario has no hard stop — the run
    // is a fixed command of the operator, and only such a run reaches the
    // scope that the graceful stop did not finish.
    const host = fakeHost({ sessionApi: true, sessionState: 'unknown' });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'maintenance',
    });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });
    const stop = launchOf(host.calls)?.options?.lifecycle?.stop;

    await expect(stop?.({ pgid: 4_242, signal: 'SIGTERM' })).rejects.toThrow(/not confirmed/);
  });

  it('takes no session id from a program under the account', async () => {
    // A launcher without the session API has no scope to stop: the text
    // of the program is data, never the handle of a run.
    const host = fakeHost({
      runStderr: `agent-account: session: ${FORGED_SESSION_ID}\n`,
    });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.sessionId).toBeUndefined();
  });

  it('takes the session of a line that the stream cut in half', async () => {
    // The id of the session is published on a line of its own, and a
    // chunk of a stream may cut it in half: the halves are held until the
    // line is whole, and the id is the id of the launcher.
    const host = fakeHost({ sessionApi: true, hardStop: true, splitSessionLine: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.sessionId).toBe(SESSION_ID);
  });

  it('never takes the session of a program instead of the one of the launcher', async () => {
    const host = fakeHost({
      sessionApi: true,
      hardStop: true,
      runStderr: `agent-account: session: ${FORGED_SESSION_ID}\n`,
    });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    // The launcher publishes its session before the program of the agent
    // starts: the first line of that shape is the one of the launcher.
    expect(result.sessionId).toBe(SESSION_ID);
  });

  it('keeps the scope of a run that asked to keep its group', async () => {
    // The CLI of the backend owns the session of the browser: the scope
    // stays where it is.
    const host = fakeHost({ sessionApi: true, hardStop: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY, keepGroup: true });

    expect(host.calls.filter((call) => call.args.includes('--stop'))).toHaveLength(0);
    expect(result.sessionId).toBe(SESSION_ID);
  });
});

describe('the lifecycle of a run', () => {
  afterEach(() => {
    delete process.env[AGENT_ACCOUNT_ENV];
    delete process.env[AGENT_ACCOUNT_LIFECYCLE_ENV];
    vi.restoreAllMocks();
  });

  it('refuses a run whose launcher has no session API', async () => {
    // The group of the processes is not a substitute for the scope of a
    // session: a descendant that left the group outlives the stop of it.
    // The run is refused — there is no silent fallback.
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    await expect(runner.run('chatgpt-use', [], {})).rejects.toThrow(/no session API/);
    // The program was never started: its lifecycle could not be bound.
    expect(host.calls.filter((call) => call.args.includes('chatgpt-use'))).toHaveLength(0);
  });

  it('runs with the group of the processes when the developer asks for it', async () => {
    // The explicit mode of a developer whose launcher predates the session
    // API: it is loud, and it is a mode of its own — it is NOT the uid-only
    // mode, which says what the agent may reach.
    const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    const result = await runner.run('chatgpt-use', [], {});

    expect(result.code).toBe(0);
    // The run says which lifecycle it really had.
    expect(result.lifecycleLevel).toBe('group');
    expect(result.sessionId).toBeUndefined();
    expect(warning.mock.calls.flat().join(' ')).toMatch(/group of the processes only/);
  });

  it('binds the run to the scope of the session when the launcher has the API', async () => {
    const host = fakeHost({ sessionApi: true, hardStop: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.lifecycleLevel).toBe('session');
    expect(result.sessionId).toBe(SESSION_ID);
  });

  it('fails the run whose launcher published no session id', async () => {
    // The launcher has the verb of the session, but it published no id:
    // the protocol of the launcher is broken, and the lifecycle of the run
    // cannot be bound to a scope. The run is not a success.
    const host = fakeHost({ sessionApi: true, hardStop: true, noSessionLine: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    await expect(runner.run('chatgpt-use', [], { cwd: DIRECTORY })).rejects.toThrow(
      /published no session id/,
    );
  });

  it('keeps the failure of a run whose launcher reached no scope', async () => {
    // A program that cannot be started never reaches the scope, and the
    // launcher publishes no id for it — that is a failed run, not a broken
    // protocol (the launcher says so itself: a launch that never reached
    // the scope leaves it none). The failure is kept, the cleanup of the
    // invocation is reported as not confirmed, and the group of the
    // processes is never used as a fallback.
    const host = fakeHost({ sessionApi: true, hardStop: true, noSessionLine: true, runCode: 3 });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.code).toBe(3);
    expect(result.sessionState).toBe('unknown');
    expect(result.cleanupError).toBeDefined();
    expect(result.orphaned).toBe(true);
    expect(host.calls.filter((call) => call.args.includes('/bin/kill'))).toHaveLength(0);
  });

  it('never falls back to the group when the launcher published no session id', async () => {
    const host = fakeHost({ sessionApi: true, hardStop: true, noSessionLine: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    await expect(runner.run('chatgpt-use', [], { cwd: DIRECTORY })).rejects.toThrow();

    // The group of the processes is not a substitute for the scope of a
    // session: the stop of the group does not reach a descendant that left
    // it, so it is never used as a fallback.
    expect(host.calls.filter((call) => call.args.includes('/bin/kill'))).toHaveLength(0);
  });

  it('reads the lifecycle from the environment', () => {
    expect(lifecycleFromEnv()).toBe('session');

    process.env[AGENT_ACCOUNT_LIFECYCLE_ENV] = 'group';

    expect(lifecycleFromEnv()).toBe('group');
  });
});
describe('the probe of the launcher', () => {
  it('names what the launcher can do', async () => {
    const host = fakeHost();
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.installed).toBe(true);
    expect(probe.trusted).toBe(true);
    expect(probe.runnable).toBe(true);
    // A launcher without the session API has no scope to stop: the group
    // of the processes is the only handle there is.
    expect(probe.sessionApi).toBe(false);
    expect(probe.accountEnforced).toBe(true);
    // The identity of the account and the one the launcher names.
    expect(probe.account).toEqual({ uid: AGENT_UID, gid: AGENT_UID });
    expect(probe.expected).toEqual({ user: 'agent', uid: AGENT_UID });
    expect(probe.invariants).toBe(true);
    expect(probe.problems).toEqual([]);
  });

  it('names the session API of the launcher', async () => {
    const host = fakeHost({ sessionApi: true });
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.sessionApi).toBe(true);
    // The hard stop of a scope is a verb of its own: the API of the
    // session is not the guarantee that a scope can be ended.
    expect(probe.hardStop).toBe(false);
  });

  it('names the hard stop of a scope of the launcher', async () => {
    const host = fakeHost({ sessionApi: true, hardStop: true });
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.sessionApi).toBe(true);
    expect(probe.hardStop).toBe(true);
  });

  it('reports a launcher that is not there', async () => {
    const host = fakeHost();
    const probe = await probeAgentAccount({
      command: path.join(DIRECTORY, 'agent-account-that-is-not-there'),
      runner: host.runner,
    });

    expect(probe.installed).toBe(false);
    expect(probe.trusted).toBe(false);
    // The launcher is never run to find out whether it works.
    expect(host.calls).toHaveLength(0);
  });

  it('does not call a broken launcher working', async () => {
    const host = fakeHost();
    host.runner.run = async (command, args, runOptions) => {
      host.calls.push({ command, args, options: runOptions });
      if (args[0] === 'run' && args[1] === '--help') {
        return { code: 2, stdout: '', stderr: 'usage error', timedOut: false };
      }
      return { code: 0, stdout: String(AGENT_UID), stderr: '', timedOut: false };
    };

    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.runnable).toBe(false);
    expect(probe.problems.join(' ')).toMatch(/exit code 2|did not answer normally/);
  });

  it('does not call an account that is not enforced working', async () => {
    const host = fakeHost({ uid: String(process.getuid?.() ?? 0) });
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.accountEnforced).toBe(false);
    expect(probe.problems.join(' ')).toMatch(/ran as the developer/);
  });

  it('does not call an account enforced when the launcher names another uid', async () => {
    // A different uid is not the account: the account is the one the
    // launcher names.
    const host = fakeHost({
      checkOut: `PASS agent is a distinct unprivileged uid (${OTHER_UID})`,
    });
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.accountEnforced).toBe(false);
    expect(probe.problems.join(' ')).toMatch(new RegExp(`the launcher names the uid ${OTHER_UID}`));
  });

  it('does not call an account enforced when the program ran as root', async () => {
    const host = fakeHost({ uid: '0', gid: '0' });
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.accountEnforced).toBe(false);
    expect(probe.problems.join(' ')).toMatch(/as root/);
  });

  it('does not call an account enforced when the launcher names no account', async () => {
    const host = fakeHost({ checkOut: 'PASS nothing to say about an account' });
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.accountEnforced).toBe(false);
    expect(probe.problems.join(' ')).toMatch(/does not name the identity/);
  });

  it('does not take a verdict that timed out for a verdict', async () => {
    const host = fakeHost();
    host.runner.run = async (command, args, runOptions) => {
      host.calls.push({ command, args, options: runOptions });
      if (args[0] === 'check') {
        // A launcher that hangs, takes the signal and answers with the exit
        // code 0 did not finish its verdict.
        return {
          code: 0,
          stdout: `PASS agent is a distinct unprivileged uid (${AGENT_UID})`,
          stderr: '',
          timedOut: true,
        };
      }
      return { code: 0, stdout: String(AGENT_UID), stderr: '', timedOut: false };
    };

    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.invariants).toBeUndefined();
    expect(probe.problems.join(' ')).toMatch(/did not answer in time|did not end normally/);
  });

  it('does not take a verdict whose answer was cut off for a verdict', async () => {
    const host = fakeHost();
    host.runner.run = async (command, args, runOptions) => {
      host.calls.push({ command, args, options: runOptions });
      if (args[0] === 'check') {
        return {
          code: 0,
          stdout: `PASS agent is a distinct unprivileged uid (${AGENT_UID})`,
          stderr: '',
          timedOut: false,
          truncated: true,
        };
      }
      return { code: 0, stdout: String(AGENT_UID), stderr: '', timedOut: false };
    };

    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.invariants).toBeUndefined();
    expect(probe.problems.join(' ')).toMatch(/cut off/);
  });
});

describe('the diagnostic of the launcher about a worktree', () => {
  it('says that an approved worktree is approved', async () => {
    const host = fakeHost();
    const verdict = await diagnoseWorktree(DIRECTORY, { command: LAUNCHER, runner: host.runner });

    expect(verdict.approved).toBe(true);
    expect(verdict.unknown).toBe(false);
  });

  it('names the invariants that do not hold', async () => {
    const host = fakeHost({
      checkCode: 1,
      checkOut: `PASS agent is a distinct unprivileged uid (${AGENT_UID})\nFAIL /work/tree: no group grant`,
    });
    const verdict = await diagnoseWorktree(DIRECTORY, { command: LAUNCHER, runner: host.runner });

    expect(verdict.approved).toBe(false);
    expect(verdict.unknown).toBe(false);
    expect(verdict.failures).toEqual(['/work/tree: no group grant']);
  });

  it('says that it cannot judge a path', async () => {
    const host = fakeHost({ checkCode: 2 });
    const verdict = await diagnoseWorktree(DIRECTORY, { command: LAUNCHER, runner: host.runner });

    expect(verdict.approved).toBe(false);
    expect(verdict.unknown).toBe(true);
  });

  it('does not approve a worktree on a verdict that did not end', async () => {
    const host = fakeHost();
    host.runner.run = async (command, args, runOptions) => {
      host.calls.push({ command, args, options: runOptions });
      return {
        code: 0,
        stdout: `PASS agent is a distinct unprivileged uid (${AGENT_UID})`,
        stderr: '',
        timedOut: true,
      };
    };

    const verdict = await diagnoseWorktree(DIRECTORY, { command: LAUNCHER, runner: host.runner });

    expect(verdict.approved).toBe(false);
    expect(verdict.unknown).toBe(true);
  });
});

describe('the state of the project isolation', () => {
  it('says that a project without a manifest has no policy', async () => {
    const host = fakeHost();
    const project = await resolveProjectIsolation({
      command: LAUNCHER,
      runner: host.runner,
      cwd: DIRECTORY,
    });

    expect(project.state).toBe('none');
    expect(project.reason).toMatch(/no manifest/);
  });

  it('says that the policy of a project is in force when a run confirms it', async () => {
    const host = fakeHost();
    const directory = path.join(DIRECTORY, 'project');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, '.agent-isolation.yaml'), 'capabilities: []\n');

    const project = await resolveProjectIsolation({
      command: LAUNCHER,
      runner: host.runner,
      cwd: directory,
    });

    expect(project.state).toBe('active');
    expect(project.project).toBe(directory);
  });

  it('says that the policy of a project is not in force when the launcher refuses it', async () => {
    const host = fakeHost({ projectCode: 127, projectStderr: 'no such option' });
    const directory = path.join(DIRECTORY, 'project');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, '.agent-isolation.yaml'), 'capabilities: []\n');

    const project = await resolveProjectIsolation({
      command: LAUNCHER,
      runner: host.runner,
      cwd: directory,
    });

    expect(project.state).toBe('unavailable');
    expect(project.reason).toMatch(/no such option/);
  });

  it('does not turn a directory that cannot be resolved into a project without a manifest', async () => {
    const host = fakeHost();
    const project = await resolveProjectIsolation({
      command: LAUNCHER,
      runner: host.runner,
      cwd: path.join(DIRECTORY, 'a-tree-that-is-not-there'),
    });

    expect(project.state).toBe('unavailable');
    expect(project.reason).toMatch(/could not be resolved/);
  });
});

describe('the default runner of the agent-controlled programs', () => {
  afterEach(() => {
    delete process.env[AGENT_ACCOUNT_ENV];
  });

  it('is the account of the agent by default', () => {
    expect(agentAccountDisabled()).toBe(false);
    expect(defaultProcessRunner().descriptorExecution).toBe(false);
  });

  it('is the host runner when the developer turns the account off', () => {
    process.env[AGENT_ACCOUNT_ENV] = 'off';

    expect(agentAccountDisabled()).toBe(true);
    expect(defaultProcessRunner()).toBe(nodeProcessRunner);
  });
});

describe('the hard stop of a scope', () => {
  afterEach(() => {
    delete process.env[AGENT_ACCOUNT_ENV];
    vi.restoreAllMocks();
  });

  it('asks the launcher to kill the scope when the launcher offers it', async () => {
    // The hard stop of a scope is the business of the launcher: 10x-chat
    // asks for it and never names a unit of systemd of its own.
    const host = fakeHost({ sessionApi: true, hardStop: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });
    const stop = launchOf(host.calls)?.options?.lifecycle?.stop;
    await stop?.({ pgid: 4_242, signal: 'SIGKILL' });

    expect(host.calls.map((call) => call.args)).toContainEqual(['session', SESSION_ID, '--kill']);
    // The group of the processes is not signalled: the scope is the
    // owner of the tree of the run.
    expect(host.calls.filter((call) => call.args.includes('/bin/kill'))).toHaveLength(0);
  });

  it('asks for the hard stop when the graceful stop did not finish the scope', async () => {
    // A program that ignores the SIGTERM keeps the scope alive for the
    // whole timeout of the unit: the graceful stop does not finish it,
    // and the launcher is asked to end it.
    const host = fakeHost({ sessionApi: true, hardStop: true, stopLeavesRunning: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });
    const stop = launchOf(host.calls)?.options?.lifecycle?.stop;
    await stop?.({ pgid: 4_242, signal: 'SIGTERM' });

    // The graceful stop is not a failed cleanup yet: the scope is still
    // there, and the launcher can end it.
    expect(host.calls.map((call) => call.args)).toContainEqual(['session', SESSION_ID, '--stop']);
    await stop?.({ pgid: 4_242, signal: 'SIGKILL' });
    expect(host.calls.map((call) => call.args)).toContainEqual(['session', SESSION_ID, '--kill']);
  });

  it('keeps the limit of a launcher that has no hard stop', async () => {
    // A launcher that offers no hard stop has only the graceful stop, and
    // a scope that is still there confirms nothing: the cleanup is not
    // confirmed, and the run says so. The run is a FIXED command of the
    // operator — no model composes it — so it runs with that limit, and it
    // says the limit out loud.
    const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = fakeHost({ sessionApi: true, stopLeavesRunning: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'maintenance',
    });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });
    const stop = launchOf(host.calls)?.options?.lifecycle?.stop;

    await expect(stop?.({ pgid: 4_242, signal: 'SIGTERM' })).rejects.toThrow(/not confirmed/);
    expect(host.calls.map((call) => call.args)).not.toContainEqual([
      'session',
      SESSION_ID,
      '--kill',
    ]);
    expect(warning.mock.calls.flat().join(' ')).toMatch(/cannot kill a scope/);
  }, 20_000);

  it('escalates the cleanup of a run that ended on its own to the hard stop', async () => {
    // A run that ended on its own leaves its scope behind: the scope is
    // stopped, and the hard stop is asked when the graceful stop does
    // not finish it.
    const host = fakeHost({ sessionApi: true, hardStop: true, stopLeavesRunning: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(host.calls.map((call) => call.args)).toContainEqual(['session', SESSION_ID, '--kill']);
    expect(result.sessionState).toBe('stopped');
    expect(result.cleanupError).toBeUndefined();
    expect(result.orphaned).toBeUndefined();
  });

  it('never counts a scope that is still there as a cleanup', async () => {
    // The launcher advertises the hard stop, but the kill does not end
    // the scope: nothing is confirmed, and the run says so.
    const host = fakeHost({ sessionApi: true, hardStop: true, stopLeavesRunning: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });
    const run = host.runner.run;
    host.runner.run = async (command, args, options) => {
      // The kill of the scope hangs: the scope may still be there.
      if (args.includes('--kill')) {
        return { code: 0, stdout: '', stderr: '', timedOut: true, ...options };
      }
      return run(command, args, options);
    };

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.sessionState).not.toBe('stopped');
    expect(result.cleanupError).toMatch(/not confirmed/);
  });
});

describe('the hard stop a default run needs', () => {
  afterEach(() => {
    delete process.env[AGENT_ACCOUNT_ENV];
    delete process.env[AGENT_ACCOUNT_LIFECYCLE_ENV];
    vi.restoreAllMocks();
  });

  it('refuses an agent-controlled run whose launcher cannot kill a scope', async () => {
    // The launcher has the session API but not the hard stop of a scope:
    // the graceful stop of a scope waits for the own timeout of the unit,
    // and the escalation of a stop reaches the group of the processes
    // only. A descendant that left the group (a setsid) and ignores the
    // SIGTERM would outlive a cancelled run — so the default lifecycle
    // refuses the run BEFORE the program starts.
    const host = fakeHost({ sessionApi: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    await expect(runner.run('chatgpt-use', [], { cwd: DIRECTORY })).rejects.toThrow(
      /hard stop of a scope/,
    );
    // The program was never started: a refusal before the handover is
    // the only refusal that leaves nothing behind.
    expect(host.calls.filter((call) => call.args.includes('chatgpt-use'))).toHaveLength(0);
  });

  it('refuses the run of a project of a launcher that cannot kill a scope', async () => {
    // The policy of the project is not the question here: the lifecycle
    // of the run is. A launcher that cannot end a scope refuses the run of
    // a program of an agent whatever the policy of its project is.
    const host = fakeHost({ sessionApi: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
    });

    await expect(runner.run('chatgpt-use', [], { cwd: DIRECTORY })).rejects.toThrow(
      /hard stop of a scope/,
    );
    expect(host.calls.filter((call) => call.args.includes('chatgpt-use'))).toHaveLength(0);
  });

  it('runs when the launcher can kill a scope', async () => {
    // Both verbs of the launcher are there: the run is bound to the scope
    // of the session, and the escalation can end it.
    const host = fakeHost({ sessionApi: true, hardStop: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.lifecycleLevel).toBe('session');
    expect(result.sessionId).toBe(SESSION_ID);
  });

  it('keeps the group of the processes as the explicit opt-out', async () => {
    // The launcher can do everything, and the developer still asks for the
    // group of the processes: the run goes, and the warning says out loud
    // that the stop of the run does not reach a descendant that left the
    // group.
    const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = fakeHost({ sessionApi: true, hardStop: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
      lifecycle: 'group',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.lifecycleLevel).toBe('group');
    expect(result.sessionId).toBeUndefined();
    expect(warning.mock.calls.flat().join(' ')).toMatch(/group of the processes only/);
  });

  it('keeps the fixed commands of the operator running', async () => {
    // A maintenance command is a fixed command that no model composes: it
    // takes no argument of a model and it needs no scope of its own to be
    // stopped. It runs with the limit it has, and it says the limit out
    // loud.
    const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = fakeHost({ sessionApi: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'maintenance',
    });

    const result = await runner.run('chatgpt-use', ['--version'], {});

    expect(result.code).toBe(0);
    expect(result.lifecycleLevel).toBe('session');
    expect(warning.mock.calls.flat().join(' ')).toMatch(/cannot kill a scope/);
  });

  it('keeps the fixed commands of the operator running without a session API', async () => {
    // A launcher that has no session API at all: the stop of the command
    // reaches the group of the processes, and the command says so.
    const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'maintenance',
    });

    const result = await runner.run('chatgpt-use', ['--version'], {});

    expect(result.code).toBe(0);
    expect(result.lifecycleLevel).toBe('group');
    expect(warning.mock.calls.flat().join(' ')).toMatch(/group of the processes only/);
  });
});

describe('the state of the scope of a session', () => {
  afterEach(() => {
    delete process.env[AGENT_ACCOUNT_ENV];
    vi.restoreAllMocks();
  });

  it('keeps a scope that was stopped stopped when the kill cannot be confirmed', async () => {
    // The state of a scope is one way: a scope that was stopped stays
    // stopped, and a kill that cannot be confirmed takes the cleanup away
    // from nobody — the cleanup was confirmed already, and the launcher
    // is still asked to end the scope.
    const host = fakeHost({ sessionApi: true, hardStop: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'uid-only',
    });
    const run = host.runner.run;
    let killAsked = false;
    host.runner.run = async (command, args, options) => {
      if (args[0] !== 'session') return run(command, args, options);
      if (args.includes('--kill')) {
        killAsked = true;
        host.calls.push({ command, args, options });
        // The kill of the scope cannot be confirmed: the launcher answers
        // that the scope is still there.
        return { code: 0, stdout: 'running', stderr: '', timedOut: false };
      }
      // The state asked after the kill says the same: the kill confirmed
      // nothing.
      if (killAsked) {
        host.calls.push({ command, args, options });
        return { code: 0, stdout: 'unknown', stderr: '', timedOut: false };
      }
      return run(command, args, options);
    };

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });
    const stop = launchOf(host.calls)?.options?.lifecycle?.stop;

    await expect(stop?.({ pgid: 4_242, signal: 'SIGKILL' })).resolves.toBeUndefined();
    expect(host.calls.map((call) => call.args)).toContainEqual(['session', SESSION_ID, '--kill']);
  });

  it('never reports a scope that is being stopped as stopped', async () => {
    // A scope that is still there after the graceful stop is a scope that
    // is being stopped: the state AFTER a stop is the evidence of the
    // cleanup, and a scope that is stopping is not a scope that stopped.
    // The launcher of this scenario has no hard stop — the run is a fixed
    // command of the operator, and only such a run reaches the scope that
    // the graceful stop did not finish.
    const host = fakeHost({ sessionApi: true, stopLeavesRunning: true });
    const runner = createAgentAccountRunner({
      command: LAUNCHER,
      hostRunner: host.runner,
      isolation: 'maintenance',
    });

    const result = await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(result.sessionState).toBe('running');
    expect(result.cleanupError).toMatch(/not confirmed/);
    expect(result.orphaned).toBe(true);
  }, 20_000);
});

/**
 * A launcher of the test that is really run.
 *
 * The fake of the unit test answers a call; this one is a program: it can
 * hang, and it can publish the id of its scope while it is being stopped.
 * The body of the `run` is the scenario, and the file lives in the
 * directory of the test — the trust check refuses a directory that anybody
 * may write.
 */
async function launcherOf(name: string, body: string): Promise<string> {
  const file = path.join(DIRECTORY, `agent-account-${name}`);
  // The state of the scope of the launcher: the file remembers that the
  // scope was stopped, so the state asked after the stop says so.
  const state = path.join(DIRECTORY, `session-${name}.state`);
  await writeFile(
    file,
    `#!/bin/sh
case "$1" in
  run)
    if [ "$2" = "--help" ]; then
      echo "usage: agent-account run [--] PROGRAM [ARGS...]"
      exit 0
    fi
${body}
    ;;
  session)
    if [ "$2" = "--help" ]; then
      echo "usage: agent-account session <id> [--stop] [--kill]"
      exit 0
    fi
    if [ "$3" = "--stop" ] || [ "$3" = "--kill" ]; then
      touch ${state}
      echo stopped
    elif [ -f ${state} ]; then
      echo stopped
    else
      echo running
    fi
    ;;
esac
exit 0
`,
  );
  await chmod(file, 0o755);
  return file;
}

/** Whether a process is still there. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe('the launch that has not reached a scope', () => {
  afterEach(() => {
    delete process.env[AGENT_ACCOUNT_ENV];
    vi.restoreAllMocks();
  });

  it('ends the run when the timeout comes before the id of the scope', async () => {
    // The launcher hangs before it publishes the id of its scope: the
    // launch has not reached a scope, and there is no scope to name. The
    // timeout of a run has to end the run — the launcher is a host-side
    // program of the developer, and the developer may stop it.
    const pidFile = path.join(DIRECTORY, 'hang.pid');
    const launcher = await launcherOf('hang', `echo $$ > ${pidFile}\nexec sleep 300`);
    const runner = createAgentAccountRunner({
      command: launcher,
      hostRunner: nodeProcessRunner,
      isolation: 'uid-only',
    });

    const started = Date.now();
    const result = await runner.run('chatgpt-use', ['ask'], { timeoutMs: 300 });

    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(30_000);
    // The scope of the session is not confirmed, and the run says so: an
    // unconfirmed cleanup is never reported as a clean one.
    expect(result.cleanupError).toBeDefined();
    expect(result.orphaned).toBe(true);
    // The launch is over: the launcher is not left behind.
    const pid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it('ends the run when the cancellation comes before the id of the scope', async () => {
    const pidFile = path.join(DIRECTORY, 'abort.pid');
    const launcher = await launcherOf('abort', `echo $$ > ${pidFile}\nexec sleep 300`);
    const runner = createAgentAccountRunner({
      command: launcher,
      hostRunner: nodeProcessRunner,
      isolation: 'uid-only',
    });
    const controller = new AbortController();

    const run = runner.run('chatgpt-use', ['ask'], { signal: controller.signal });
    setTimeout(() => controller.abort(), 200);
    const result = await run;

    expect(result.cancelled).toBe(true);
    expect(result.cleanupError).toBeDefined();
    const pid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it('stops the scope when the id of the session arrives while the run is stopped', async () => {
    // The handover and the stop happen at the same moment: the launcher
    // publishes the id of its scope while it is being stopped. The scope
    // can be named, so it can be stopped — the cleanup is confirmed.
    const pidFile = path.join(DIRECTORY, 'late.pid');
    const launcher = await launcherOf(
      'late',
      `sleep 300 &
CHILD=$!
trap 'kill $CHILD 2>/dev/null; echo "agent-account: session: ${SESSION_ID}" >&2; exit 0' TERM
echo $$ > ${pidFile}
wait $CHILD`,
    );
    const runner = createAgentAccountRunner({
      command: launcher,
      hostRunner: nodeProcessRunner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', ['ask'], { timeoutMs: 300 });

    expect(result.timedOut).toBe(true);
    expect(result.sessionId).toBe(SESSION_ID);
    expect(result.sessionState).toBe('stopped');
    expect(result.cleanupError).toBeUndefined();
    expect(result.orphaned).toBeUndefined();
    const pid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it('stops the scope when the launcher hands over after the stop was asked', async () => {
    // The launcher is one step away from publishing the id of its scope
    // when the stop is asked. It is NOT signalled before that moment: a
    // launcher that is killed before it publishes its id leaves a scope
    // that nobody can name, and the cleanup of the run would be
    // unconfirmed for a launch that was about to be confirmed.
    const pidFile = path.join(DIRECTORY, 'handover.pid');
    const launcher = await launcherOf(
      'handover',
      [
        `echo $$ > ${pidFile}`,
        'sleep 300 &',
        'CHILD=$!',
        `trap 'kill $CHILD 2>/dev/null' TERM`,
        'sleep 0.5',
        `echo "agent-account: session: ${SESSION_ID}" >&2`,
        'wait $CHILD',
      ].join('\n'),
    );
    const runner = createAgentAccountRunner({
      command: launcher,
      hostRunner: nodeProcessRunner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', ['ask'], { timeoutMs: 300 });

    expect(result.timedOut).toBe(true);
    expect(result.sessionId).toBe(SESSION_ID);
    expect(result.sessionState).toBe('stopped');
    expect(result.cleanupError).toBeUndefined();
    expect(result.orphaned).toBeUndefined();
    const pid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it('stops the scope when the id of the session arrives after the launch was given up', async () => {
    // The launcher publishes the id of its scope LATE: the two waits of
    // the handover are over, the launch was given up on, and the id comes
    // while the launcher is on its way out. The observer stays alive: a
    // scope that can be named is a scope that can be stopped, and the
    // cleanup of the run is confirmed instead of being reported as
    // unconfirmed for a scope that is there.
    //
    // The id is published by a child of the launcher: the launcher itself
    // is gone by then, and the id is the last thing that is written on the
    // stderr of the run.
    const pidFile = path.join(DIRECTORY, 'verylate.pid');
    const launcher = await launcherOf(
      'verylate',
      [
        `echo $$ > ${pidFile}`,
        `( sleep 2.6; echo "agent-account: session: ${SESSION_ID}" >&2 ) &`,
        'wait',
      ].join('\n'),
    );
    const runner = createAgentAccountRunner({
      command: launcher,
      hostRunner: nodeProcessRunner,
      isolation: 'uid-only',
    });

    const result = await runner.run('chatgpt-use', ['ask'], { timeoutMs: 300 });

    expect(result.timedOut).toBe(true);
    expect(result.sessionId).toBe(SESSION_ID);
    expect(result.sessionState).toBe('stopped');
    expect(result.cleanupError).toBeUndefined();
    expect(result.orphaned).toBeUndefined();
    const pid = Number.parseInt((await readFile(pidFile, 'utf8')).trim(), 10);
    expect(alive(pid)).toBe(false);
  }, 30_000);
});
