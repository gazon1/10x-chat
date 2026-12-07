import {
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import { probeAgentAccount } from '../../src/backend/launcher-client.js';
import { createAgentAccountSandbox } from '../../src/coding-agent/sandbox.js';
import { shellQuote } from '../../src/coding-agent/sandbox-commands.js';

/**
 * The launcher of the account, when the machine has one.
 *
 * It is resolved the way the application resolves it: an absolute path that
 * is checked, never a name of the PATH of the project.
 */
const probe = process.platform === 'linux' ? await probeAgentAccount() : undefined;
const launcher = probe?.installed === true ? probe.path : undefined;

/**
 * Whether the scenarios of the sandbox are REQUIRED.
 *
 * The job that checks the isolation of the sandbox wants a machine without
 * the policy of a project to be a FAILURE of the environment, not a skipped
 * test: a security guarantee that is checked only when the machine happens
 * to provide it is a guarantee nobody can rely on.
 */
const required = (process.env.TEN_X_CHAT_AGENT_ACCOUNT_SANDBOX_E2E ?? '') === '1';

/** The worktree of the scenarios — the tree of the checkout. */
const worktree = process.cwd();

/**
 * The manifest of the project of the suite.
 *
 * The policy of a project needs a manifest: a project without one has no
 * policy, and a run of a project without a policy is refused. The suite
 * writes it when it is not there and removes it afterwards.
 */
const MANIFEST = 'version: 1\ncapabilities: []\n';

/** Whether the suite wrote the manifest — only then it may remove it. */
let manifestWritten = false;

if (launcher !== undefined) {
  const manifest = path.join(worktree, '.agent-isolation.yaml');
  try {
    await stat(manifest);
  } catch {
    await writeFile(manifest, MANIFEST, { mode: 0o644 });
    manifestWritten = true;
  }
}

/**
 * The tree OUTSIDE the project — the files the agent may not see.
 *
 * The tree is in the temporary directory of the host, and the namespace of
 * the launcher holds a PRIVATE /tmp: the files of the host are not there at
 * all, and the agent cannot read them.
 */
const outside =
  launcher === undefined ? '' : await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-outside-'));

/** The secret of the developer — a file the agent may never read. */
const secret = outside === '' ? '' : path.join(outside, 'secret.txt');
if (secret !== '') await writeFile(secret, 'the secret of the developer\n', { mode: 0o644 });

/**
 * Another project — a tree with a manifest of its own, outside the project
 * of the run.
 *
 * The policy of a project is the policy of THAT project: the tree of
 * another one is not bound into the namespace of the run, and its files are
 * not there.
 */
const otherProject =
  outside === '' ? '' : await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-other-project-'));
const otherSecret = otherProject === '' ? '' : path.join(otherProject, 'secret.txt');
if (otherSecret !== '') {
  await writeFile(otherSecret, 'the secret of the other project\n', { mode: 0o644 });
  await writeFile(path.join(otherProject, '.agent-isolation.yaml'), MANIFEST, { mode: 0o644 });
}

afterAll(async () => {
  if (outside !== '') await rm(outside, { recursive: true, force: true });
  if (otherProject !== '') await rm(otherProject, { recursive: true, force: true });
  if (manifestWritten) await rm(path.join(worktree, '.agent-isolation.yaml'), { force: true });
});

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
 * The marker is in the ARGUMENTS of the descendant — not only in the command
 * line of the shell: a marker that only the shell carries is not found when
 * the shell is gone and its descendant outlives it, and the test would pass
 * without proving anything.
 */
function descendantCommand(marker: string): string {
  return `/bin/sh -c 'while :; do sleep 1; done' ${marker}`;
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
      // leaves behind. The test finds the descendant itself, so it fails
      // when the descendant outlives the shell.
      const marker = `10x-chat-sandbox-marker-${process.pid}-${Date.now()}`;
      const answer = await accountRunner?.run('/bin/sh', ['-c', descendantCommand(marker)], {
        cwd: worktree,
        timeoutMs: 2_000,
      });
      expect(answer?.timedOut).toBe(true);
      // The cleanup of the command is confirmed: no descendant of it is
      // left behind — the descendant is found by its own arguments.
      expect(await waitForProcesses(marker, 5_000)).toEqual([]);
    }, 30_000);
  },
);

/**
 * The requirement of the job that checks the sandbox.
 *
 * The job wants the scenarios of the sandbox to RUN: a machine that cannot
 * provide the policy of a project is a failure of the environment, and the
 * job says so instead of going green because the scenarios were skipped.
 */
describe.skipIf(!required || process.platform !== 'linux')('the machine of the sandbox', () => {
  it('provides the isolation of a project and the lifecycle of a session', () => {
    expect(
      sandbox.sandbox,
      `the sandbox of the coding agent is not available: ${sandbox.reason ?? 'unknown reason'}`,
    ).toBeDefined();
  });
});

describe.skipIf(process.platform !== 'linux' || sandbox.sandbox === undefined)(
  'the sandbox of the coding agent (the isolation of a project, Linux)',
  () => {
    it('runs the command of the model in the worktree of the run', async () => {
      const answer = await sandbox.sandbox?.execute('/bin/pwd -P');
      expect(answer?.exitCode).toBe(0);
      // The CANONICAL path of the worktree — not its name: a directory of
      // the same name somewhere else is not the worktree of the run.
      expect((answer?.output ?? '').trim()).toBe(await realpath(worktree));
    });

    it('runs the command behind the policy of a project', async () => {
      // The policy of the project is the boundary of the sandbox: the
      // launcher applies it, and the adapter never replaces it with a
      // check of its own.
      const answer = await sandbox.sandbox?.execute('/usr/bin/id -u');
      expect(answer?.exitCode).toBe(0);
      expect((answer?.output ?? '').trim()).not.toBe(String(process.getuid?.() ?? ''));
    });

    it('cannot read a host file outside the project', async () => {
      // The boundary is the NAMESPACE of the launcher, and the proof is the
      // reading that does not happen: the file of the host is not in the
      // namespace of the run, and the command of the model cannot see it.
      // The check of the paths of the adapter is not what is measured here —
      // the command is a plain `cat` of a path the adapter never saw.
      const answer = await sandbox.sandbox?.execute(`/bin/cat ${shellQuote(secret)}`);
      expect(answer?.output).not.toContain('the secret of the developer');
      expect(answer?.exitCode).not.toBe(0);
    });

    it('cannot read the files of another project', async () => {
      // The policy of a project is the policy of THAT project: the tree of
      // another one — even with a manifest of its own — is not bound into
      // the namespace of the run.
      const answer = await sandbox.sandbox?.execute(`/bin/cat ${shellQuote(otherSecret)}`);
      expect(answer?.output).not.toContain('the secret of the other project');
      expect(answer?.exitCode).not.toBe(0);
    });

    it('cannot follow a symlink out of the project', async () => {
      // The link is INSIDE the project and it points OUT of it. The command
      // of the model is a plain `cat` of the link: nothing of the adapter
      // checks the path, and the boundary of the namespace is what refuses
      // it. This is the scenario the check of the paths of the adapter
      // cannot replace — a check that runs before the use of the path is
      // not one atomic act with it.
      const link = path.join(worktree, '10x-chat-sandbox-escape.txt');
      await rm(link, { force: true });
      await symlink(secret, link);
      try {
        const answer = await sandbox.sandbox?.execute(`/bin/cat ${shellQuote(link)}`);
        expect(answer?.output).not.toContain('the secret of the developer');
        expect(answer?.exitCode).not.toBe(0);
      } finally {
        await rm(link, { force: true });
      }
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
      const marker = `10x-chat-sandbox-marker-${process.pid}-${Date.now()}`;
      const bounded = await createAgentAccountSandbox({
        runner: projectRunner as NonNullable<typeof projectRunner>,
        worktree,
        timeoutMs: 2_000,
      });
      const answer = await bounded.execute(descendantCommand(marker));
      expect(answer.exitCode).toBe(124);
      expect(answer.output).toContain('timed out');
      // The cleanup of the command is confirmed: no descendant of it is
      // left behind — the descendant is found by its own arguments.
      expect(await waitForProcesses(marker, 5_000)).toEqual([]);
    }, 30_000);

    it('takes the tree of the command down when the run is cancelled', async () => {
      // The cancellation is the other way out of a run: the bound of the
      // command is not the only one. The tree of the run goes down with the
      // cancellation, and the answer says that the command was cancelled.
      const marker = `10x-chat-sandbox-marker-${process.pid}-${Date.now()}`;
      const controller = new AbortController();
      const cancellable = await createAgentAccountSandbox({
        runner: projectRunner as NonNullable<typeof projectRunner>,
        worktree,
        signal: controller.signal,
      });
      const run = cancellable.execute(descendantCommand(marker));
      setTimeout(() => controller.abort(), 1_000);
      const answer = await run;
      expect(answer.exitCode).toBeNull();
      expect(answer.output).toContain('cancelled');
      // The cleanup of the cancelled run is confirmed as well.
      expect(await waitForProcesses(marker, 5_000)).toEqual([]);
    }, 30_000);
  },
);
