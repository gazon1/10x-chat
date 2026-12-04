import type { Stats } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checkWorktree,
  createAgentAccountRunner,
  probeAgentAccount,
} from '../../src/backend/agent-account-runner.js';
import { MAX_CAPTURE_BYTES } from '../../src/backend/process-runner.js';

/**
 * The launcher of the account, when the machine has one.
 *
 * It is resolved the way the application resolves it: an absolute path that
 * is checked, never a name of the PATH of the project.
 */
const probe = process.platform === 'linux' ? await probeAgentAccount() : undefined;
const launcher = probe?.installed === true ? probe.path : undefined;

/**
 * Whether the scenario is required.
 *
 * The job that runs the isolation scenario wants a missing launcher to be a
 * failure of the environment, not a skipped test: the isolation is not
 * checked at all when the launcher is not there.
 */
const required = (process.env.TEN_X_CHAT_AGENT_ACCOUNT_E2E ?? '') === '1';

/**
 * The processes of a launch that are still there.
 *
 * The marker is an argument of the program, so it is in the command line of
 * the process that is really running — a comment of a shell script is in the
 * command line of the shell, and the shell is gone by the time the program
 * it started is looked for.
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

/**
 * A root of the fixtures that the account of the agent may traverse.
 *
 * The fixtures have to be reachable by the account, and a private TMPDIR
 * (the mode 0700 of a home of the developer) is invisible to it: the root is
 * the first candidate whose whole chain of the parents is traversable by
 * others. The fixture itself is made traversable by the test.
 */
async function fixtureRoot(): Promise<string> {
  for (const candidate of ['/tmp', os.tmpdir()]) {
    let current = path.resolve(candidate);
    let traversable = true;
    for (;;) {
      let info: Stats;
      try {
        info = await stat(current);
      } catch {
        traversable = false;
        break;
      }
      if (!info.isDirectory() || (info.mode & 0o001) === 0) {
        traversable = false;
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    if (traversable) return candidate;
  }
  return os.tmpdir();
}

/**
 * A directory of the fixtures that the account of the agent may reach.
 *
 * The directory itself is traversable, so the account can walk into it —
 * the file inside keeps its own mode, and that is what the negative
 * scenarios are about.
 */
async function fixtureDir(prefix: string): Promise<string> {
  const root = await fixtureRoot();
  const dir = await mkdtemp(path.join(root, prefix));
  await chmod(dir, 0o755);
  return dir;
}

/**
 * A program that keeps running, with the marker in its own arguments.
 *
 * The shell keeps the marker as its \$0, so the command line of the process
 * that is really running holds it.
 */
function sleeper(marker: string, stubborn = false): [string, string[]] {
  return [
    '/bin/sh',
    [
      '-c',
      stubborn ? 'trap "" TERM; while :; do sleep 1; done' : 'while :; do sleep 1; done',
      marker,
    ],
  ];
}

describe('the account of the agent is installed', () => {
  it.skipIf(process.platform !== 'linux' || launcher !== undefined || !required)(
    'on this machine',
    () => {
      // The job that asks for the scenario gets a failure, not a skip: the
      // isolation of the machine is not checked at all without the launcher.
      expect(launcher, 'the launcher of the agent account is not installed').toBeDefined();
    },
  );
});

describe.skipIf(process.platform !== 'linux' || launcher === undefined)(
  'the account of the agent (Linux)',
  () => {
    const runner = createAgentAccountRunner({ command: launcher });

    it('runs the program as the agent, not as the developer', async () => {
      const uid = await runner.run('/usr/bin/id', ['-u'], {});
      const gid = await runner.run('/usr/bin/id', ['-g'], {});

      expect(uid.code).toBe(0);
      expect(gid.code).toBe(0);
      // The concrete uid of the account: the one the launcher named in its
      // own verdict, and not the one of the developer that started the run.
      expect(uid.stdout.trim()).toBe(String(probe?.agentUid));
      expect(uid.stdout.trim()).not.toBe(String(process.getuid?.() ?? ''));
      expect(Number.parseInt(gid.stdout.trim(), 10)).toBeGreaterThan(0);
    });

    it('keeps the argv, the stdin, the stderr and the exit code', async () => {
      const args = await runner.run('/bin/echo', ['a b', 'c$d'], {});
      expect(args.stdout).toBe('a b c$d\n');

      const input = await runner.run('/bin/cat', [], { input: 'through the stdin' });
      expect(input.stdout).toBe('through the stdin');

      const failure = await runner.run(
        '/bin/sh',
        ['-c', 'printf out; printf err >&2; exit 42'],
        {},
      );
      expect(failure.code).toBe(42);
      expect(failure.stdout).toBe('out');
      expect(failure.stderr).toBe('err');
    });

    it('runs the program in the directory of the run', async () => {
      const dir = await fixtureDir('10x-chat-cwd-');
      try {
        const result = await runner.run('/bin/sh', ['-c', 'pwd'], { cwd: dir });

        expect(result.stdout.trim()).toBe(dir);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('cleans the group of the invocation up when the deadline passes', async () => {
      const marker = '10x-chat-deadline-marker';
      const result = await runner.run(...sleeper(marker), { timeoutMs: 2_000 });

      expect(result.timedOut).toBe(true);
      expect(result.code).toBeNull();
      // The group of the invocation is gone: the cleanup is confirmed, so the
      // run does not report an orphan.
      expect(result.orphaned).toBeUndefined();
      expect(result.cleanupError).toBeUndefined();
      expect(await processesOf(marker)).toEqual([]);
    }, 30_000);

    it('kills a program that ignores the SIGTERM', async () => {
      // The escalation is a stop of its own: a program that ignores the
      // first signal does not keep the run pending.
      const marker = '10x-chat-stubborn-marker';
      const result = await runner.run(...sleeper(marker, true), { timeoutMs: 2_000 });

      expect(result.timedOut).toBe(true);
      expect(result.orphaned).toBeUndefined();
      expect(result.cleanupError).toBeUndefined();
      expect(await processesOf(marker)).toEqual([]);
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

      const result = await runner.run(...sleeper(marker), {
        signal: controller.signal,
        timeoutMs: 60_000,
      });

      expect(result.cancelled).toBe(true);
      // The tree of the launch is gone: the account stopped it, and the
      // processes of the launch are not there any more.
      expect(result.orphaned).toBeUndefined();
      expect(await processesOf(marker)).toEqual([]);
    }, 90_000);

    it('reads the worktree that the account may reach', async () => {
      // The positive case: the account reads what the operator granted it.
      // Without it the negative cases below would hold for any reason.
      const dir = await fixtureDir('10x-chat-worktree-');
      const file = path.join(dir, 'readable.txt');
      await writeFile(file, 'the text of the worktree\n', { mode: 0o644 });
      try {
        const result = await runner.run('/bin/cat', [file], {});

        expect(result.code).toBe(0);
        expect(result.stdout).toContain('the text of the worktree');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('does not read the file of another developer', async () => {
      // A file of the developer in a directory that the account may traverse:
      // the failure is the mode of the file, not the path of it.
      const dir = await fixtureDir('10x-chat-foreign-');
      const file = path.join(dir, 'secret.txt');
      await writeFile(file, 'the secret of the developer\n', { mode: 0o600 });
      try {
        const result = await runner.run('/bin/cat', [file], {});

        // The account may not read what belongs to the developer.
        expect(result.stdout).not.toContain('the secret of the developer');
        expect(result.code).not.toBe(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('does not follow a symlink out of the tree of the run', async () => {
      // The symlink points at the file of the developer: the tree of the run
      // does not make it readable.
      const dir = await fixtureDir('10x-chat-symlink-');
      const target = path.join(dir, 'secret.txt');
      await writeFile(target, 'the secret of the developer\n', { mode: 0o600 });
      const link = path.join(dir, 'link.txt');
      await symlink(target, link);
      try {
        const result = await runner.run('/bin/cat', [link], {});

        expect(result.stdout).not.toContain('the secret of the developer');
        expect(result.code).not.toBe(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('asks the launcher about the worktree of the run', async () => {
      // The approval of a worktree is the state of the launcher: it either
      // approves it or names what does not hold.
      const verdict = await checkWorktree(process.cwd(), { command: launcher });

      expect(verdict.unknown).toBe(false);
      expect(verdict.approved || verdict.failures.length > 0).toBe(true);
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

    it.skipIf(!probe?.projectIsolation)(
      'runs in the project of the run when the launcher reads a manifest',
      async () => {
        // The manifest of the project and the root-owned host policy decide
        // what the agent may run — that is the configuration of the operator.
        const dir = await fixtureDir('10x-chat-project-');
        await writeFile(path.join(dir, '.agent-isolation.yaml'), 'capabilities: []\n', {
          mode: 0o644,
        });
        try {
          const result = await runner.run('/usr/bin/id', ['-u'], { cwd: dir });

          expect(result.code).toBe(0);
          // The account still holds: the program of the model is not the
          // developer, with or without a manifest.
          expect(result.stdout.trim()).toBe(String(probe?.agentUid));
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      },
      30_000,
    );
  },
);
