import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AGENT_ACCOUNT_ENV,
  agentAccountDisabled,
  createAgentAccountRunner,
  defaultProcessRunner,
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

/**
 * The runner of the host, as a fake.
 *
 * The launcher is the boundary of the isolation: the unit test replaces it,
 * so the shape of the handover is checked without an account.
 */
function fakeHost(options: { stderr?: string; results?: Partial<ProcessResult>[] } = {}): {
  runner: ProcessRunner;
  calls: HostCall[];
} {
  const calls: HostCall[] = [];
  const runner: ProcessRunner = {
    async run(command, args, runOptions) {
      calls.push({ command, args, options: runOptions });
      // The launcher names the unit of the launch in its diagnostics, while
      // the run is on — not when it is over.
      if (options.stderr) runOptions?.onStderr?.(options.stderr);
      return {
        code: 0,
        stdout: '',
        stderr: '',
        timedOut: false,
        ...(options.results?.[calls.length - 1] ?? {}),
      };
    },
  };
  return { runner, calls };
}

/** The launcher of the test — a file that exists and is never run. */
let LAUNCHER = '';

/** The line of the launcher that names the scope of a launch. */
const SCOPE =
  "agent-account: systemd scope: agent-session-42.scope (the agent's process tree is one unit)";

/**
 * The line of the launcher that names the command that stops its scope.
 *
 * The scope lives in the user manager of the agent, and a manager answers
 * one user and nobody else: the launcher names the command that stops it.
 */
const STOP_HINT =
  'stop it with `sudo --user=agent -- /usr/bin/env -i XDG_RUNTIME_DIR=/run/user/1001 ' +
  'systemctl --user stop agent-session-42.scope`';

beforeAll(async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-launcher-'));
  LAUNCHER = path.join(dir, 'agent-account');
  await writeFile(LAUNCHER, '#!/bin/sh\nexit 0\n');
  await chmod(LAUNCHER, 0o755);
});

afterAll(async () => {
  // The temporary directory of the launcher goes away with the test run.
  await rm(path.dirname(LAUNCHER), { recursive: true, force: true });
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
    expect(host.calls).toHaveLength(1);
    expect(host.calls[0]?.command).toBe(LAUNCHER);
    expect(host.calls[0]?.args).toEqual(['run', '--', 'chatgpt-use', 'ask', '--json']);
  });

  it('runs the program in the directory of the run', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], { cwd: '/work/tree' });

    expect(host.calls[0]?.options?.cwd).toBe('/work/tree');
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

    const options = host.calls[0]?.options;
    expect(options?.timeoutMs).toBe(1_234);
    expect(options?.input).toBe('the prompt');
    expect(options?.signal).toBe(controller.signal);
  });

  it('refuses to run a program when the launcher is not there', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({
      command: path.join(path.dirname(LAUNCHER), 'agent-account-that-is-not-there'),
      hostRunner: host.runner,
    });

    await expect(runner.run('chatgpt-use', [], {})).rejects.toThrow(/not there/);
    // No fallback: the program is never started as the developer.
    expect(host.calls).toHaveLength(0);
  });

  it('stops the scope of the launch through the account, in one operation', async () => {
    const host = fakeHost({ stderr: `${SCOPE} (${STOP_HINT})` });
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], { cwd: '/work/tree' });
    const stop = host.calls[0]?.options?.stopInvocation;
    expect(stop).toBeTypeOf('function');

    // The unit of the lifecycle is the scope the launcher named, and the
    // stop is the command the launcher named for it: the scope lives in the
    // user manager of the agent, and nobody else may stop it.
    await stop?.({ pgid: 4_242, signal: 'SIGTERM', cwd: '/work/tree' });

    expect(host.calls[1]?.command).toBe('sudo');
    expect(host.calls[1]?.args).toEqual([
      '--user=agent',
      '--',
      '/usr/bin/env',
      '-i',
      'XDG_RUNTIME_DIR=/run/user/1001',
      'systemctl',
      '--user',
      'stop',
      'agent-session-42.scope',
    ]);
    // The directory of the run travels with the stop.
    expect(host.calls[1]?.options?.cwd).toBe('/work/tree');
  });

  it('refuses a stop command of the launcher that says something else', async () => {
    const host = fakeHost({
      stderr: `${SCOPE} (stop it with \`rm -rf /\`)`,
    });
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], {});
    const stop = host.calls[0]?.options?.stopInvocation;

    // A diagnostic of a program is not a command the program may run: the
    // stop falls back to the group of the invocation.
    await stop?.({ pgid: 4_242, signal: 'SIGTERM' });

    expect(host.calls[1]?.command).toBe(LAUNCHER);
    expect(host.calls[1]?.args).toEqual(['run', '--', '/bin/kill', '-TERM', '-4242']);
  });

  it('falls back to the group of the invocation when the launcher names no scope', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], {});
    const stop = host.calls[0]?.options?.stopInvocation;

    await stop?.({ pgid: 4_242, signal: 'SIGTERM', cwd: '/work/tree' });

    // The account owns the group: the developer may not signal it.
    expect(host.calls[1]?.args).toEqual(['run', '--', '/bin/kill', '-TERM', '-4242']);
    expect(host.calls[1]?.options?.cwd).toBe('/work/tree');
  });

  it('does not stop a launch that is already stopped', async () => {
    const host = fakeHost({ stderr: SCOPE });
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], {});
    const stop = host.calls[0]?.options?.stopInvocation;

    await stop?.({ pgid: 4_242, signal: 'SIGTERM' });
    await stop?.({ pgid: 4_242, signal: 'SIGKILL' });

    // The escalation of the runner of the host asks again: a launch that is
    // stopped is not stopped twice.
    expect(host.calls).toHaveLength(2);
  });

  it('reports the failure of the stop instead of losing it', async () => {
    const host = fakeHost({ stderr: `${SCOPE} (${STOP_HINT})`, results: [{}, { code: 1 }] });
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], {});
    const stop = host.calls[0]?.options?.stopInvocation;

    await expect(stop?.({ pgid: 4_242, signal: 'SIGTERM' })).rejects.toThrow(/did not stop/);
  });

  it('does not start a program through its descriptor', () => {
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: fakeHost().runner });

    // The descriptor does not survive the handover to the account.
    expect(runner.descriptorExecution).toBe(false);
  });
});

describe('the probe of the launcher', () => {
  it('names what the launcher can do', async () => {
    const host = fakeHost({ stderr: 'agent-account: filesystem isolation: bwrap' });
    const capabilities = await probeAgentAccount({
      command: LAUNCHER,
      runner: host.runner,
    });

    expect(capabilities.present).toBe(true);
    expect(capabilities.project).toBe(false);
    expect(capabilities.scope).toBe(false);
    expect(capabilities.isolation).toBe('bwrap');
  });

  it('sees the manifest of a project in the help of the launcher', async () => {
    const host = fakeHost();
    host.runner.run = async (command, args, runOptions) => {
      host.calls.push({ command, args, options: runOptions });
      return {
        code: 0,
        stdout: 'usage: agent-account run [--project DIR] <program>',
        stderr: '',
        timedOut: false,
      };
    };

    const capabilities = await probeAgentAccount({ command: LAUNCHER, runner: host.runner });

    expect(capabilities.present).toBe(true);
    expect(capabilities.project).toBe(true);
  });

  it('reports a launcher that is not there', async () => {
    const host = fakeHost();
    const capabilities = await probeAgentAccount({
      command: path.join(path.dirname(LAUNCHER), 'agent-account-that-is-not-there'),
      runner: {
        run: async () => {
          throw new Error('spawn agent-account ENOENT');
        },
      },
    });

    expect(capabilities.present).toBe(false);
    expect(host.calls).toHaveLength(0);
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
