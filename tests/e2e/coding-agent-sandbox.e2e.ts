import { readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import { probeAgentAccount } from '../../src/backend/launcher-client.js';
import { createAgentAccountSandbox } from '../../src/coding-agent/sandbox.js';

/**
 * The launcher of the account, when the machine has one.
 *
 * It is resolved the way the application resolves it: an absolute path that
 * is checked, never a name of the PATH of the project.
 */
const probe = process.platform === 'linux' ? await probeAgentAccount() : undefined;
const launcher = probe?.installed === true ? probe.path : undefined;

/** The worktree of the scenarios — the tree of the checkout. */
const worktree = process.cwd();

/**
 * The runner of the account of the agent, without the policy of a project.
 *
 * It is used for ONE thing: the identity of the account. The isolation of a
 * project is a different guarantee, and a run without it proves nothing
 * about the sandbox — the scenarios of the sandbox live in their own group
 * and are skipped when the machine cannot provide the policy of a project.
 */
const accountRunner =
  launcher === undefined
    ? undefined
    : createAgentAccountRunner({ command: launcher, isolation: 'uid-only', lifecycle: 'group' });

/**
 * The runner of the account of the agent, with the policy of a project.
 *
 * It is the runner of the production sandbox: the isolation of a project
 * and the lifecycle of a session. A launcher that cannot provide them
 * refuses the run — the sandbox is never started in its place.
 */
const projectRunner =
  launcher === undefined
    ? undefined
    : createAgentAccountRunner({ command: launcher, isolation: 'project', lifecycle: 'session' });

/**
 * The sandbox of the scenarios — or the reason why there is none.
 *
 * The sandbox needs the isolation of a project: the account of the agent
 * alone does not confine the agent to the tree of the worktree. A machine
 * whose launcher cannot apply the policy of a project cannot verify the
 * sandbox, and the suite says so instead of running the scenarios in a
 * weaker mode and calling it a pass.
 */
const sandbox = await (async (): Promise<{
  readonly sandbox?: Awaited<ReturnType<typeof createAgentAccountSandbox>>;
  readonly reason?: string;
}> => {
  if (projectRunner === undefined) {
    return { reason: 'the machine has no launcher of the agent account' };
  }
  try {
    const candidate = await createAgentAccountSandbox({ runner: projectRunner, worktree });
    const answer = await candidate.execute('/usr/bin/id -u');
    if (answer.exitCode !== 0) {
      return { reason: `the launcher refused the run of the sandbox: ${answer.output.trim()}` };
    }
    return { sandbox: candidate };
  } catch (error) {
    return { reason: (error as Error).message };
  }
})();

if (sandbox.sandbox === undefined) {
  console.error(
    'WARNING: the scenarios of the sandbox are SKIPPED — the machine cannot provide the isolation ' +
      `of a project: ${sandbox.reason ?? 'unknown reason'}. ` +
      'The scenarios below prove the identity of the account and the cleanup of a run — they do NOT prove the isolation of the sandbox.',
  );
}

/** A process of the machine that the suite can see. */
interface Process {
  pid: number;
  cmdline: string;
}

/** The processes of a launch that are still there. */
async function processesOf(marker: string): Promise<Process[]> {
  const found: Process[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^[0-9]+$/.test(entry)) continue;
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

/**
 * The command that leaves a descendant behind when its parent is killed.
 *
 * The marker is in the ARGUMENTS of the descendant — the file it tails —
 * and not only in the command line of the shell: a marker that only the
 * shell carries is not found when the shell is gone and its descendant
 * outlives it, and the test would pass without proving anything.
 */
function descendantCommand(marker: string): string {
  return `tail -f ${JSON.stringify(path.join(worktree, marker))} & wait`;
}

describe.skipIf(process.platform !== 'linux' || accountRunner === undefined)(
  'the account of the agent (Linux)',
  () => {
    it('runs the command as the agent, not as the developer', async () => {
      const answer = await accountRunner?.run('/usr/bin/id', ['-u'], { cwd: worktree });
      expect(answer?.code).toBe(0);
      const uid = (answer?.stdout ?? '').trim();
      expect(uid).not.toBe(String(process.getuid?.() ?? ''));
      // The account is unprivileged: a run as root is a run with more
      // rights, not with fewer.
      expect(Number.parseInt(uid, 10)).toBeGreaterThan(0);
      // The identity of the account is what this scenario proves — NOT the
      // isolation of a project: this run is UID-only, and it says so.
      expect(answer?.isolationLevel).toBe('uid-only');
    });

    it('takes the tree of the command down when the command is over its bound', async () => {
      // The marker is in the arguments of the descendant that the shell
      // leaves behind: the file it tails. The test finds the descendant
      // itself, so it fails when the descendant outlives the shell.
      const marker = `10x-chat-sandbox-marker-${process.pid}-${Date.now()}.log`;
      const file = path.join(worktree, marker);
      await writeFile(file, '');
      try {
        const answer = await accountRunner?.run('/bin/sh', ['-c', descendantCommand(marker)], {
          cwd: worktree,
          timeoutMs: 2_000,
        });
        expect(answer?.timedOut).toBe(true);
        // The cleanup of the command is confirmed: no descendant of it is
        // left behind — the descendant is found by its own arguments.
        expect(await waitForProcesses(marker, 5_000)).toEqual([]);
      } finally {
        await rm(file, { force: true });
      }
    }, 30_000);
  },
);

describe.skipIf(process.platform !== 'linux' || sandbox.sandbox === undefined)(
  'the sandbox of the coding agent (the isolation of a project, Linux)',
  () => {
    it('runs the command of the model in the worktree of the run', async () => {
      const answer = await sandbox.sandbox?.execute('/bin/pwd');
      expect(answer?.exitCode).toBe(0);
      expect((answer?.output ?? '').trim().endsWith(path.basename(worktree))).toBe(true);
    });

    it('runs the command behind the policy of a project', async () => {
      // The policy of the project is the boundary of the sandbox: the
      // launcher applies it, and the adapter never replaces it with a
      // check of its own.
      const answer = await sandbox.sandbox?.execute('/usr/bin/id -u');
      expect(answer?.exitCode).toBe(0);
      expect((answer?.output ?? '').trim()).not.toBe(String(process.getuid?.() ?? ''));
    });

    it('keeps the file tools inside the worktree', async () => {
      // The file tools of DeepAgents are the ones of the package; the paths
      // they are given are checked by the adapter.
      const downloads = await sandbox.sandbox?.downloadFiles(['/etc/passwd']);
      expect(downloads?.[0]?.error).toBe('invalid_path');
      const uploads = await sandbox.sandbox?.uploadFiles([['../escape.txt', new Uint8Array([1])]]);
      expect(uploads?.[0]?.error).toBe('invalid_path');
    });

    it('does not follow a symlink out of the worktree', async () => {
      const link = path.join(worktree, '10x-chat-sandbox-escape.txt');
      await symlink('/etc/passwd', link).catch(() => undefined);
      try {
        const downloads = await sandbox.sandbox?.downloadFiles(['10x-chat-sandbox-escape.txt']);
        expect(downloads?.[0]?.error).toBe('invalid_path');
      } finally {
        await rm(link, { force: true });
      }
    });

    it('takes the tree of the command down when the command is over its bound', async () => {
      const marker = `10x-chat-sandbox-marker-${process.pid}-${Date.now()}.log`;
      const file = path.join(worktree, marker);
      await writeFile(file, '');
      const bounded = await createAgentAccountSandbox({
        runner: projectRunner as NonNullable<typeof projectRunner>,
        worktree,
        timeoutMs: 2_000,
      });
      try {
        const answer = await bounded.execute(descendantCommand(marker));
        expect(answer.exitCode).toBe(124);
        expect(answer.output).toContain('timed out');
        // The cleanup of the command is confirmed: no descendant of it is
        // left behind — the descendant is found by its own arguments.
        expect(await waitForProcesses(marker, 5_000)).toEqual([]);
      } finally {
        await rm(file, { force: true });
      }
    }, 30_000);
  },
);
