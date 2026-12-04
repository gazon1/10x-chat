import { statSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createAgentAccountRunner,
  probeAgentAccount,
} from '../../src/backend/agent-account-runner.js';
import { MAX_CAPTURE_BYTES } from '../../src/backend/process-runner.js';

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

/**
 * What the launcher of this machine can do.
 *
 * The launcher publishes no version, so the capability is measured, not
 * declared: a scenario of a guarantee the launcher of this machine does not
 * give is skipped with a reason.
 */
const capabilities = launcher ? await probeAgentAccount({ command: launcher }) : undefined;

/**
 * The processes of a launch that are still there.
 *
 * The marker is in the command line of the processes of the launch, so a
 * process of the account of the agent is found as well.
 */
async function processesOf(marker: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = await readFile(path.join('/proc', entry, 'cmdline'), 'utf8');
      if (cmdline.includes(marker)) found.push(cmdline.replace(/\0/g, ' ').trim());
    } catch {
      // The process is gone while the directory is read.
    }
  }
  return found;
}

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

  it('cancels the run through the signal and leaves no process behind', async () => {
    const marker = '10x-chat-cancel-marker';
    const controller = new AbortController();
    // The run is cancelled while the program is running.
    setTimeout(() => controller.abort(), 1_000);

    const result = await runner.run('/bin/sh', ['-c', `sleep 60 #${marker}`], {
      signal: controller.signal,
      timeoutMs: 60_000,
    });

    expect(result.cancelled).toBe(true);
    // The tree of the launch is gone: the account stopped it, and the
    // processes of the launch are not there any more.
    expect(await processesOf(marker)).toEqual([]);
  }, 90_000);

  it('leaves no process of the launch behind after the deadline', async () => {
    const marker = '10x-chat-leftover-marker';
    const result = await runner.run('/bin/sh', ['-c', `sleep 60 #${marker}`], {
      timeoutMs: 2_000,
    });

    expect(result.timedOut).toBe(true);
    expect(await processesOf(marker)).toEqual([]);
  }, 30_000);

  it('does not read the file of another developer', async () => {
    // A worktree of another developer: the file is his, and the account of
    // the agent is not him.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-foreign-'));
    const file = path.join(dir, 'secret.txt');
    await writeFile(file, 'the secret of the developer\n', { mode: 0o600 });
    try {
      const result = await runner.run('/bin/cat', [file], {});

      // The account may not read what belongs to the developer.
      expect(result.stdout).not.toContain('the secret of the developer');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not follow a symlink out of the tree of the run', async () => {
    // The symlink points at the file of the developer: the tree of the run
    // does not make it readable.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-symlink-'));
    const target = path.join(dir, 'secret.txt');
    await writeFile(target, 'the secret of the developer\n', { mode: 0o600 });
    const link = path.join(dir, 'link.txt');
    await symlink(target, link);
    try {
      const result = await runner.run('/bin/cat', [link], {});

      expect(result.stdout).not.toContain('the secret of the developer');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('says that a cut answer is not an answer', async () => {
    // The output of a program that writes more than the limit of the runner
    // is cut, and the cut is said: a partial answer is not a valid one.
    const size = MAX_CAPTURE_BYTES + 4096;
    const result = await runner.run(
      '/bin/sh',
      ['-c', `head -c ${size} /dev/zero | tr '\\0' 'x'`],
      {},
    );

    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(MAX_CAPTURE_BYTES);
  }, 60_000);

  it.skipIf(!capabilities?.scope)(
    'stops the scope of the launch through the account, in one operation',
    async () => {
      // The launcher names the scope that holds the tree of the launch.
      const marker = '10x-chat-scope-marker';
      const result = await runner.run('/bin/sh', ['-c', `sleep 60 #${marker}`], {
        timeoutMs: 2_000,
      });

      expect(result.timedOut).toBe(true);
      expect(result.cleanupError).toBeUndefined();
      // The scope is the unit of the lifecycle: the tree of the launch is
      // gone with it.
      expect(await processesOf(marker)).toEqual([]);
    },
    30_000,
  );

  it.skipIf(capabilities?.scope === false)(
    'falls back to the group of the invocation when the launcher names no scope',
    async () => {
      const result = await runner.run('/bin/sh', ['-c', 'sleep 60'], { timeoutMs: 2_000 });

      // The cleanup falls back to the group of the invocation: the run is
      // still over, and its cleanup is confirmed.
      expect(result.timedOut).toBe(true);
      expect(result.orphaned).toBeUndefined();
    },
    30_000,
  );

  it.skipIf(!capabilities?.project)(
    'hands the program over to a launcher that reads a manifest of a project',
    async () => {
      // The manifest of the project and the root-owned host policy decide
      // what the agent may run — that is the configuration of the operator.
      // 10x-chat writes no manifest and names no project: the run asks the
      // launcher for the account alone, and the launcher applies its own
      // policy on top of it.
      const result = await runner.run('/usr/bin/id', ['-u'], {});

      expect(result.code).toBe(0);
      // The account still holds: the program of the model is not the
      // developer, with or without a manifest.
      expect(result.stdout.trim()).not.toBe(String(process.getuid?.() ?? ''));
    },
    30_000,
  );
});
