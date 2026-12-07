import { readdir, readFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import { hardStopIn, probeAgentAccount } from '../../src/backend/launcher-client.js';
import { nodeProcessRunner } from '../../src/backend/process-runner.js';
import { createAgentAccountSandbox } from '../../src/coding-agent/sandbox.js';

/**
 * The launcher of the account, when the machine has one.
 *
 * It is resolved the way the application resolves it: an absolute path that
 * is checked, never a name of the PATH of the project.
 */
const probe = process.platform === 'linux' ? await probeAgentAccount() : undefined;
const launcher = probe?.installed === true ? probe.path : undefined;

/**
 * Whether the launcher of the account has the session API and the hard stop
 * of a scope.
 *
 * The scope of the session holds the whole tree of a run; the group of the
 * processes does not. The suite measures the lifecycle the machine offers.
 */
const lifecycle = await (async (): Promise<'session' | 'group'> => {
  if (launcher === undefined) return 'group';
  try {
    const result = await nodeProcessRunner.run(launcher, ['session', '--help'], {
      timeoutMs: 15_000,
    });
    if (result.code !== 0) return 'group';
    return hardStopIn(result.stdout + String.fromCharCode(10) + result.stderr)
      ? 'session'
      : 'group';
  } catch {
    return 'group';
  }
})();

/**
 * The runner of the account of the agent.
 *
 * The scenarios of the sandbox need the account alone: the policy of a
 * project is a second guarantee, and a launcher that cannot apply it cannot
 * show the first one. The mode is the explicit one, and it says out loud
 * that the agent is not limited to the tree of a project.
 */
const runner =
  launcher === undefined
    ? undefined
    : createAgentAccountRunner({ command: launcher, isolation: 'uid-only', lifecycle });

/** The worktree of the scenarios — the tree of the checkout. */
const worktree = process.cwd();

/** The sandbox of the scenarios. */
const sandbox =
  runner === undefined ? undefined : await createAgentAccountSandbox({ runner, worktree });

/** A process of the machine that the suite can see. */
interface Process {
  pid: number;
  cmdline: string;
}

/** The processes of a launch that are still there. */
async function processesOf(marker: string): Promise<Process[]> {
  const found: Process[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = await readFile(path.join('/proc', entry, 'cmdline'), 'utf8');
      if (cmdline.includes(marker)) {
        found.push({
          pid: Number.parseInt(entry, 10),
          cmdline: cmdline.replace(/\0/g, ' ').trim(),
        });
      }
    } catch {
      // The process is gone while the directory is read.
    }
  }
  return found;
}

/** The processes of a marker, after a wait for them to be gone. */
async function waitForProcesses(marker: string, ms: number): Promise<Process[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const alive = await processesOf(marker);
    if (alive.length === 0 || Date.now() >= deadline) return alive;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe.skipIf(process.platform !== 'linux' || sandbox === undefined)(
  'the sandbox of the coding agent (Linux)',
  () => {
    it('runs the command of the model as the agent, not as the developer', async () => {
      const answer = await sandbox?.execute('/usr/bin/id -u');
      expect(answer?.exitCode).toBe(0);
      const uid = (answer?.output ?? '').trim();
      expect(uid).not.toBe(String(process.getuid?.() ?? ''));
      // The account is unprivileged: a run as root is a run with more
      // rights, not with fewer.
      expect(Number.parseInt(uid, 10)).toBeGreaterThan(0);
    });

    it('runs the command of the model in the worktree of the run', async () => {
      const answer = await sandbox?.execute('/bin/pwd');
      expect(answer?.exitCode).toBe(0);
      expect((answer?.output ?? '').trim().endsWith(path.basename(worktree))).toBe(true);
    });

    it('keeps the file tools inside the worktree', async () => {
      // The file tools of DeepAgents are the ones of the package; the paths
      // they are given are checked by the adapter.
      const downloads = await sandbox?.downloadFiles(['/etc/passwd']);
      expect(downloads?.[0]?.error).toBe('invalid_path');
      const uploads = await sandbox?.uploadFiles([['../escape.txt', new Uint8Array([1])]]);
      expect(uploads?.[0]?.error).toBe('invalid_path');
    });

    it('does not follow a symlink out of the worktree', async () => {
      const link = path.join(worktree, '10x-chat-sandbox-escape.txt');
      await symlink('/etc/passwd', link).catch(() => undefined);
      try {
        const downloads = await sandbox?.downloadFiles(['10x-chat-sandbox-escape.txt']);
        expect(downloads?.[0]?.error).toBe('invalid_path');
      } finally {
        await rm(link, { force: true });
      }
    });

    it('takes the tree of the command down when the command is over its bound', async () => {
      const marker = '10x-chat-sandbox-marker';
      const bounded = await createAgentAccountSandbox({
        runner: runner as NonNullable<typeof runner>,
        worktree,
        timeoutMs: 2_000,
      });
      // The marker is in the command line of the shell itself: the comment
      // is part of the argument of the shell, and the shell is the process
      // that is really running.
      const answer = await bounded.execute(`while :; do sleep 1; done # ${marker}`);
      expect(answer.exitCode).toBe(124);
      expect(answer.output).toContain('timed out');
      // The cleanup of the command is confirmed: no descendant of it is
      // left behind.
      expect(await waitForProcesses(marker, 5_000)).toEqual([]);
    }, 30_000);
  },
);
