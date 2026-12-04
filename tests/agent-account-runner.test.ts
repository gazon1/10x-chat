import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AGENT_ACCOUNT_ENV,
  agentAccountDisabled,
  createAgentAccountRunner,
  defaultProcessRunner,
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
function fakeHost(result: Partial<ProcessResult> = {}): {
  runner: ProcessRunner;
  calls: HostCall[];
} {
  const calls: HostCall[] = [];
  const runner: ProcessRunner = {
    async run(command, args, options) {
      calls.push({ command, args, options });
      return { code: 0, stdout: '', stderr: '', timedOut: false, ...result };
    },
  };
  return { runner, calls };
}

/** The launcher of the test — a file that exists and is never run. */
let LAUNCHER = '';

/** Let the fire-and-forget cleanup of the group run. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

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

  it('signals the group of the invocation through the account', async () => {
    const host = fakeHost();
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: host.runner });

    await runner.run('chatgpt-use', [], {});
    const killGroup = host.calls[0]?.options?.killGroup;
    expect(killGroup).toBeTypeOf('function');

    // The account owns the group: the developer may not signal it.
    killGroup?.(4_242, 'SIGTERM');
    await settle();

    expect(host.calls[1]?.command).toBe(LAUNCHER);
    expect(host.calls[1]?.args).toEqual(['run', '--', '/bin/kill', '-TERM', '-4242']);
  });

  it('does not start a program through its descriptor', () => {
    const runner = createAgentAccountRunner({ command: LAUNCHER, hostRunner: fakeHost().runner });

    // The descriptor does not survive the handover to the account.
    expect(runner.descriptorExecution).toBe(false);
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
