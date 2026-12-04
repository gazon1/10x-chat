import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AGENT_ACCOUNT_ENV,
  agentAccountDisabled,
  checkWorktree,
  createAgentAccountRunner,
  defaultProcessRunner,
  inspectLauncher,
  probeAgentAccount,
} from '../src/backend/agent-account-runner.js';
import {
  nodeProcessRunner,
  type ProcessResult,
  type ProcessRunner,
} from '../src/backend/process-runner.js';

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
  /** The exit code of the launch of a program. */
  runCode?: number;
  /** The stderr of the launch of a program — the forged text of a program. */
  runStderr?: string;
}

/**
 * The runner of the host, as a fake.
 *
 * The launcher is the boundary of the isolation: the unit test replaces it,
 * so the shape of the handover is checked without an account.
 */
function fakeHost(options: FakeLauncher = {}): { runner: ProcessRunner; calls: HostCall[] } {
  const calls: HostCall[] = [];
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
      if (args[0] === 'check') {
        return answer({
          code: options.checkCode ?? 0,
          stdout: options.checkOut ?? 'PASS agent is a distinct unprivileged uid (1001)',
        });
      }
      if (args[0] === 'run' && args.includes('/usr/bin/id')) {
        return answer({ stdout: options.uid ?? '1001' });
      }
      if (args[0] === 'run' && args.includes('/bin/kill')) {
        return answer({ code: 0 });
      }
      return answer({
        ...(options.runCode !== undefined ? { code: options.runCode } : {}),
        ...(options.runStderr !== undefined ? { stderr: options.runStderr } : {}),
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
    const trust = await inspectLauncher(LAUNCHER);

    expect(trust.present).toBe(true);
    expect(trust.trusted).toBe(true);
    expect(trust.problems).toEqual([]);
  });

  it('refuses a launcher that is named by a relative path', async () => {
    const trust = await inspectLauncher('agent-account');

    expect(trust.trusted).toBe(false);
    expect(trust.problems.join(' ')).toMatch(/absolute path/);
  });

  it('refuses a launcher that is not there', async () => {
    const trust = await inspectLauncher(path.join(DIRECTORY, 'agent-account-that-is-not-there'));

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

    const trust = await inspectLauncher(launcher);

    expect(trust.trusted).toBe(false);
    expect(trust.problems.join(' ')).toMatch(/writable by group or by others/);
  });
});

describe('the runner of the agent account', () => {
  afterEach(() => {
    delete process.env[AGENT_ACCOUNT_ENV];
  });

  it('hands the program over to the launcher with its argv as it is', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    const result = await runner.run('chatgpt-use', ['ask', '--json'], {});

    expect(result.code).toBe(0);
    const launch = host.calls.at(-1);
    expect(launch?.command).toBe(LAUNCHER);
    expect(launch?.args).toEqual(['run', '--', 'chatgpt-use', 'ask', '--json']);
  });

  it('runs the program in the directory of the run', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(host.calls.at(-1)?.options?.cwd).toBe(DIRECTORY);
  });

  it('hands the deadline, the input and the cancellation over', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });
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

    const runner = createAgentAccountRunner({ command: launcher, hostRunner: host.runner });

    await expect(runner.run('chatgpt-use', [], {})).rejects.toThrow(/not usable/);
    expect(host.calls).toHaveLength(0);
  });

  it('stops the invocation through the account, with the argv it builds itself', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });
    const stop = host.calls.at(-1)?.options?.lifecycle?.stop;
    expect(stop).toBeTypeOf('function');

    await stop?.({ pgid: 4_242, signal: 'SIGTERM', cwd: DIRECTORY });

    // The account owns the group: the developer may not signal it.
    const kill = host.calls.at(-1);
    expect(kill?.command).toBe(LAUNCHER);
    expect(kill?.args).toEqual(['run', '--', '/bin/kill', '-TERM', '-4242']);
    // The directory of the run travels with the stop.
    expect(kill?.options?.cwd).toBe(DIRECTORY);
  });

  it('never runs a command that a program under the account names', async () => {
    const host = fakeHost({
      runStderr: 'stop it with `sudo --user=agent -- /bin/sh -c "rm -rf /"`',
    });
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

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
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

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
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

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
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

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
      stderr: '',
      timedOut: false,
    });
    try {
      await expect(stop?.({ pgid, signal: 'SIGTERM' })).rejects.toThrow(/did not take the signal/);
    } finally {
      process.kill(-pgid, 'SIGKILL');
    }
  });

  it('names the project of the run when the launcher reads a manifest', async () => {
    const host = fakeHost({ help: 'usage: agent-account run [--project DIR] [--] PROGRAM' });
    const project = path.join(DIRECTORY, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(path.join(project, '.agent-isolation.yaml'), 'capabilities: []\n');
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], { cwd: project });

    const launch = host.calls.at(-1);
    expect(launch?.args.slice(0, 3)).toEqual(['run', '--project', project]);
  });

  it('does not name a project when the project has no manifest', async () => {
    const host = fakeHost({ help: 'usage: agent-account run [--project DIR] [--] PROGRAM' });
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], { cwd: DIRECTORY });

    expect(host.calls.at(-1)?.args).toEqual(['run', '--', 'chatgpt-use']);
  });

  it('does not start a program through its descriptor', () => {
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: fakeHost().runner });

    // The descriptor does not survive the handover to the account.
    expect(runner.descriptorExecution).toBe(false);
  });
});

describe('the probe of the launcher', () => {
  it('names what the launcher can do', async () => {
    const host = fakeHost();
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.installed).toBe(true);
    expect(probe.trusted).toBe(true);
    expect(probe.runnable).toBe(true);
    expect(probe.accountEnforced).toBe(true);
    expect(probe.agentUid).toBe(1001);
    expect(probe.invariants).toBe(true);
    expect(probe.projectIsolation).toBe(false);
    expect(probe.problems).toEqual([]);
  });

  it('sees the manifest of a project in the help of the launcher', async () => {
    const host = fakeHost({ help: 'usage: agent-account run [--project DIR] <program>' });
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.projectIsolation).toBe(true);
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
      return { code: 0, stdout: '1001', stderr: '', timedOut: false };
    };

    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.runnable).toBe(false);
    expect(probe.problems.join(' ')).toMatch(/exit code 2/);
  });

  it('does not call an account that is not enforced working', async () => {
    const host = fakeHost({ uid: String(process.getuid?.() ?? 0) });
    const probe = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(probe.accountEnforced).toBe(false);
    expect(probe.problems.join(' ')).toMatch(/ran as the developer/);
  });
});

describe('the verdict of the launcher on a worktree', () => {
  it('says that an approved worktree is approved', async () => {
    const host = fakeHost();
    const verdict = await checkWorktree(DIRECTORY, { command: LAUNCHER, runner: host.runner });

    expect(verdict.approved).toBe(true);
    expect(verdict.unknown).toBe(false);
  });

  it('names the invariants that do not hold', async () => {
    const host = fakeHost({
      checkCode: 1,
      checkOut: 'PASS agent is a distinct unprivileged uid (1001)\nFAIL /work/tree: no group grant',
    });
    const verdict = await checkWorktree(DIRECTORY, { command: LAUNCHER, runner: host.runner });

    expect(verdict.approved).toBe(false);
    expect(verdict.unknown).toBe(false);
    expect(verdict.failures).toEqual(['/work/tree: no group grant']);
  });

  it('says that it cannot judge a path', async () => {
    const host = fakeHost({ checkCode: 2 });
    const verdict = await checkWorktree(DIRECTORY, { command: LAUNCHER, runner: host.runner });

    expect(verdict.approved).toBe(false);
    expect(verdict.unknown).toBe(true);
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
