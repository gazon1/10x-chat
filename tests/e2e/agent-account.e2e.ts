import { statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';

/** The launcher of the account, when the machine has one. */
function findLauncher(): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    const candidate = path.join(dir, 'agent-account');
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // The next directory of the PATH may hold the launcher.
    }
  }
  return undefined;
}

/**
 * The scenario of the account of the agent.
 *
 * It runs the real launcher of the machine: the isolation is not a promise of
 * this repository, it is a program of the host. A machine without the
 * launcher skips the scenario — the unit tests cover the handover itself.
 */
const launcher = process.platform === 'linux' ? findLauncher() : undefined;

describe.skipIf(!launcher)('the account of the agent (Linux)', () => {
  const runner = createAgentAccountRunner({ command: launcher });

  it('runs the program as the agent, not as the developer', async () => {
    const result = await runner.run('/bin/sh', ['-c', 'id -u'], {});

    expect(result.code).toBe(0);
    // The program runs under the account of the agent: its uid is not the one
    // of the developer that started it.
    expect(result.stdout.trim()).not.toBe(String(process.getuid?.() ?? ''));
  });

  it('keeps the argv, the stdin, the stderr and the exit code', async () => {
    const args = await runner.run('/bin/echo', ['a b', 'c$d'], {});
    expect(args.stdout).toBe('a b c$d\n');

    const input = await runner.run('/bin/cat', [], { input: 'through the stdin' });
    expect(input.stdout).toBe('through the stdin');

    const failure = await runner.run('/bin/sh', ['-c', 'printf out; printf err >&2; exit 42'], {});
    expect(failure.code).toBe(42);
    expect(failure.stdout).toBe('out');
    expect(failure.stderr).toBe('err');
  });

  it('runs the program in the directory of the run', async () => {
    const result = await runner.run('/bin/sh', ['-c', 'pwd'], { cwd: '/tmp' });

    expect(result.stdout.trim()).toBe('/tmp');
  });

  it('cleans the group of the invocation up when the deadline passes', async () => {
    const result = await runner.run('/bin/sh', ['-c', 'sleep 30'], { timeoutMs: 2_000 });

    expect(result.timedOut).toBe(true);
    expect(result.code).toBeNull();
    // The group of the invocation is gone: the cleanup is confirmed, so the
    // run does not report an orphan.
    expect(result.orphaned).toBeUndefined();
  }, 30_000);

  it('does not run a program through its descriptor', async () => {
    // The descriptor does not survive the handover to the account: the
    // program is started by its path there.
    const result = await runner.run('/proc/self/fd/3', ['hello'], {});

    expect(result.code).not.toBe(0);
  });

  it('runs a program of the shared toolchain that the agent may read', async () => {
    // The account runs the programs of the toolchain that is shared with the
    // agent: the file of the program is read by the account.
    const result = await runner.run('/usr/bin/base64', ['-w0', '--', '/etc/hostname'], {});

    expect(result.code).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(0);
  });
});
