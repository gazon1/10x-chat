import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  AgentAccountIsolation,
  AgentAccountLifecycle,
  AgentAccountRunner,
} from '../src/backend/agent-account-runner.js';
import {
  nodeProcessRunner,
  type ProcessResult,
  type ProcessRunner,
} from '../src/backend/process-runner.js';
import { createAgentAccountSandbox } from '../src/coding-agent/sandbox.js';

/** A call of the runner of the account of the agent. */
interface Call {
  command: string;
  args: string[];
  options: Parameters<ProcessRunner['run']>[2];
}

/**
 * The runner of the tests — it answers what the test tells it to answer.
 *
 * It declares the boundary of the production runner (the isolation of a
 * project and the lifecycle of a session) and every answer of it carries
 * the level it really had: the sandbox trusts a run only when the run says
 * that it was behind the policy of a project.
 */
function fakeRunner(
  answers: Partial<ProcessResult>[] = [],
  boundary: { isolation?: AgentAccountIsolation; lifecycle?: AgentAccountLifecycle } = {},
): {
  runner: AgentAccountRunner;
  calls: Call[];
} {
  const calls: Call[] = [];
  let index = 0;
  const isolation = boundary.isolation ?? 'project';
  const lifecycle = boundary.lifecycle ?? 'session';
  return {
    calls,
    runner: {
      isolation,
      lifecycle,
      run(command: string, args: string[], options = {}) {
        calls.push({ command, args, options });
        const answer = answers[index] ?? {};
        index += 1;
        return Promise.resolve({
          code: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          isolationLevel: 'project',
          lifecycleLevel: 'session',
          ...answer,
        });
      },
    },
  };
}

/**
 * The runner of the tests that runs a REAL shell.
 *
 * The semantics of the shell are the ones of the machine, not the ones of a
 * fake: the pipeline of the base64, the redirection of a link and the exit
 * code of a file that is not there are the things the adapter has to get
 * right, and a fake cannot show them.
 */
function shellRunner(): AgentAccountRunner {
  return {
    isolation: 'project',
    lifecycle: 'session',
    run(command, args, options) {
      return nodeProcessRunner.run(command, args, options).then((result) => ({
        ...result,
        isolationLevel: 'project' as const,
        lifecycleLevel: 'session' as const,
      }));
    },
  };
}

/** The worktree of the tests — a directory of its own. */
let worktree: string;

beforeEach(async () => {
  worktree = await realWorktree();
});

afterEach(async () => {
  await rm(worktree, { recursive: true, force: true });
});

/** A worktree of the tests — a real directory, so the symlinks are real. */
async function realWorktree(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), '10x-chat-sandbox-'));
  // The macOS temporary directory is a link; the sandbox resolves it.
  return directory;
}

describe('the sandbox of the coding agent', () => {
  it('runs the command of the model under the account, in the worktree', async () => {
    const { runner, calls } = fakeRunner([{ stdout: 'hello\n', code: 0 }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('echo hello');
    expect(answer.exitCode).toBe(0);
    expect(answer.output).toContain('hello');
    // The command is an argument of the shell of the sandbox — never a part
    // of a command line of the host.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe('/bin/sh');
    expect(calls[0]?.args).toEqual(['-c', 'echo hello']);
    expect(calls[0]?.options?.cwd).toBe(await realpath(worktree));
  });

  it('answers with the diagnostics of the command and its exit code', async () => {
    const { runner } = fakeRunner([{ stdout: 'out\n', stderr: 'boom\n', code: 3 }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('false');
    expect(answer.exitCode).toBe(3);
    expect(answer.output).toContain('out');
    expect(answer.output).toContain('[stderr] boom');
    expect(answer.output).toContain('Exit code: 3');
  });

  it('says that the output was cut off', async () => {
    const { runner } = fakeRunner([{ stdout: 'x'.repeat(10), truncated: true }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('yes');
    expect(answer.truncated).toBe(true);
    expect(answer.output).toContain('cut off');
  });

  it('refuses a command that is not one', async () => {
    const { runner, calls } = fakeRunner();
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const empty = await sandbox.execute('   ');
    expect(empty.exitCode).toBe(1);
    expect(empty.output).toContain('non-empty');
    const malformed = await sandbox.execute('echo a\0b');
    expect(malformed.exitCode).toBe(1);
    // Nothing ran: a command that is not one never reaches the account.
    expect(calls).toHaveLength(0);
  });

  it('reports a command that exceeded its bound', async () => {
    const { runner } = fakeRunner([{ timedOut: true, code: null }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree, timeoutMs: 1500 });
    const answer = await sandbox.execute('sleep 100');
    expect(answer.exitCode).toBe(124);
    expect(answer.output).toContain('timed out after 1.5 seconds');
  });

  it('reports a command that was cancelled', async () => {
    const { runner } = fakeRunner([{ cancelled: true, code: null }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('sleep 100');
    expect(answer.exitCode).toBeNull();
    expect(answer.output).toContain('cancelled');
  });

  it('reports a cleanup that was not confirmed', async () => {
    const { runner } = fakeRunner([{ orphaned: true, code: null, cancelled: true }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('sleep 100');
    expect(answer.exitCode).toBeNull();
    expect(answer.output).toContain('cleanup of the command is not confirmed');
  });

  it('lets the refusal of the launcher travel up', async () => {
    // A launcher that is missing, a policy that is not in force or a
    // worktree that is not approved refuses the run — the command of the
    // agent never runs on the host.
    const runner: AgentAccountRunner = {
      isolation: 'project',
      lifecycle: 'session',
      run: () => Promise.reject(new Error('The launcher of the agent account is not usable')),
    };
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('echo hello');
    expect(answer.exitCode).toBeNull();
    expect(answer.output).toContain('not usable');
  });

  it('writes a file of the worktree under the account', async () => {
    const { runner, calls } = fakeRunner([{ code: 0 }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answers = await sandbox.uploadFiles([['notes/tick.log', new Uint8Array([1, 2, 3])]]);
    expect(answers).toEqual([{ path: 'notes/tick.log', error: null }]);
    // The content is written to a file of the same directory and that file
    // is MOVED onto the path: a move replaces the path itself and never
    // writes through a link that points out of the tree.
    expect(calls[0]?.args[1]).toContain('mv -fT');
    expect(calls[0]?.args[1]).toContain(`base64 -d >`);
    // The content travels on the stdin of the command.
    expect(calls[0]?.options?.input).toBe(Buffer.from([1, 2, 3]).toString('base64'));
  });

  it('refuses a path that leaves the worktree', async () => {
    const { runner, calls } = fakeRunner();
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answers = await sandbox.uploadFiles([['/etc/passwd', new Uint8Array([1])]]);
    expect(answers).toEqual([{ path: '/etc/passwd', error: 'invalid_path' }]);
    const downloads = await sandbox.downloadFiles(['/etc/passwd']);
    expect(downloads).toEqual([{ path: '/etc/passwd', content: null, error: 'invalid_path' }]);
    expect(calls).toHaveLength(0);
  });

  it('refuses a traversal out of the worktree', async () => {
    const { runner, calls } = fakeRunner();
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answers = await sandbox.uploadFiles([['../escape.txt', new Uint8Array([1])]]);
    expect(answers[0]?.error).toBe('invalid_path');
    expect(calls).toHaveLength(0);
  });

  it('refuses a symlink that points out of the worktree', async () => {
    await symlink('/etc/passwd', path.join(worktree, 'escape.txt'));
    const { runner, calls } = fakeRunner();
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const downloads = await sandbox.downloadFiles(['escape.txt']);
    expect(downloads).toEqual([{ path: 'escape.txt', content: null, error: 'invalid_path' }]);
    expect(calls).toHaveLength(0);
  });

  it('downloads a file of the worktree', async () => {
    const content = Buffer.from('the tick of the notes\n');
    const { runner, calls } = fakeRunner([{ stdout: content.toString('base64'), code: 0 }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const downloads = await sandbox.downloadFiles(['notes/tick.log']);
    expect(downloads[0]?.error).toBeNull();
    expect(Buffer.from(downloads[0]?.content ?? []).toString()).toBe(content.toString());
    // The base64 of the file is the answer of the shell — there is no
    // pipeline after it: a pipeline answers with the exit code of its last
    // command, and a file that is not there would look like an empty file.
    expect(calls[0]?.args[1]).toContain(`base64 < "$p"`);
    expect(calls[0]?.args[1]).toContain(`p='${worktree}/notes/tick.log'`);
    expect(calls[0]?.args[1]).not.toContain('tr -d');
  });

  it('reports a file that is not there', async () => {
    const { runner } = fakeRunner([{ code: 0, stdout: '__10x_kind__:file_not_found\n' }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const downloads = await sandbox.downloadFiles(['notes/missing.log']);
    expect(downloads).toEqual([
      { path: 'notes/missing.log', content: null, error: 'file_not_found' },
    ]);
  });

  it('does not hand over a file that does not fit its bound', async () => {
    const { runner } = fakeRunner([{ stdout: 'AAAA', code: 0, truncated: true }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const downloads = await sandbox.downloadFiles(['big.bin']);
    expect(downloads[0]?.content).toBeNull();
    expect(downloads[0]?.error).toBe('permission_denied');
  });

  it('binds itself to one worktree', async () => {
    const { runner } = fakeRunner();
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    expect(sandbox.id).toBe(`agent-account:${await realpath(worktree)}`);
  });
});

describe('the boundary of the sandbox', () => {
  it('refuses a runner that does not have the isolation of a project', async () => {
    // The account of the agent alone does not confine the agent to the tree
    // of the worktree: a command of the model would read whatever the
    // account may read, and the checks of the paths of the adapter do not
    // confine a shell.
    const { runner } = fakeRunner([], { isolation: 'uid-only' });
    await expect(createAgentAccountSandbox({ runner, worktree })).rejects.toThrow(
      /isolation of a project/,
    );
  });

  it('refuses a runner whose stop does not reach the whole tree of a run', async () => {
    const { runner } = fakeRunner([], { lifecycle: 'group' });
    await expect(createAgentAccountSandbox({ runner, worktree })).rejects.toThrow(
      /lifecycle of a session/,
    );
  });

  it('refuses the answer of a run that did not have the policy of a project', async () => {
    // The declaration of the runner is the intent; the level of the result
    // is the proof. A run that comes back without the policy of a project
    // answers nothing that the sandbox may hand over.
    const { runner } = fakeRunner([{ code: 0, stdout: 'secret\n', isolationLevel: 'uid-only' }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('cat /etc/shadow');
    expect(answer.exitCode).toBeNull();
    expect(answer.output).toContain('isolation of a project');
    expect(answer.output).not.toContain('secret');
  });

  it('refuses the answer of a run that was not bound to a scope of a session', async () => {
    const { runner } = fakeRunner([{ code: 0, stdout: 'secret\n', lifecycleLevel: 'group' }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('cat /etc/shadow');
    expect(answer.exitCode).toBeNull();
    expect(answer.output).toContain('scope of a session');
    expect(answer.output).not.toContain('secret');
  });
});

describe('the transfers of the sandbox', () => {
  it('reports a missing file with a real shell', async () => {
    // The pipeline of the base64 answers with the exit code of its last
    // command: a file that is not there looked like an empty file that was
    // read. The kind of the path is asked first, and the file that is not
    // there is reported as such.
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const downloads = await sandbox.downloadFiles(['notes/missing.log']);
    expect(downloads).toEqual([
      { path: 'notes/missing.log', content: null, error: 'file_not_found' },
    ]);
  });

  it('reads an empty file as an empty file', async () => {
    await writeFile(path.join(worktree, 'empty.txt'), '');
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const downloads = await sandbox.downloadFiles(['empty.txt']);
    expect(downloads[0]?.error).toBeNull();
    expect(downloads[0]?.content).toEqual(new Uint8Array());
  });

  it('reads a file of bytes as it is', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    await writeFile(path.join(worktree, 'blob.bin'), bytes);
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const downloads = await sandbox.downloadFiles(['blob.bin']);
    expect(downloads[0]?.error).toBeNull();
    expect(Buffer.from(downloads[0]?.content ?? [])).toEqual(Buffer.from(bytes));
  });

  it('reports a directory as a directory', async () => {
    await mkdir(path.join(worktree, 'notes'), { recursive: true });
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const downloads = await sandbox.downloadFiles(['notes']);
    expect(downloads[0]?.error).toBe('is_directory');
  });

  it('never writes through a link', async () => {
    // The content goes to a file of the same directory and that file is
    // MOVED onto the path: the move replaces the path itself. A `>` on the
    // path would follow the link and write into the file it points at.
    await writeFile(path.join(worktree, 'inside.txt'), 'original\n');
    await symlink(path.join(worktree, 'inside.txt'), path.join(worktree, 'link.txt'));
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const answers = await sandbox.uploadFiles([['link.txt', new Uint8Array([1, 2, 3])]]);
    expect(answers[0]?.error).toBeNull();
    // The file the link pointed at is untouched: the link was replaced.
    expect(await readFile(path.join(worktree, 'inside.txt'), 'utf8')).toBe('original\n');
    expect(await readFile(path.join(worktree, 'link.txt'), 'utf8')).toBe('\x01\x02\x03');
  });

  it('does not report a transfer that did not finish as a transfer', async () => {
    for (const answer of [
      { code: null, timedOut: true },
      { code: null, cancelled: true },
      { code: 0, orphaned: true },
      { code: 0, leftBehind: true },
      { code: 0, cleanupError: 'the scope of the session is not confirmed' },
    ]) {
      // The answer is the answer of every run: the download and the
      // upload are two runs, and both of them are unfinished.
      const { runner } = fakeRunner([answer, answer]);
      const sandbox = await createAgentAccountSandbox({ runner, worktree });
      const downloads = await sandbox.downloadFiles(['notes/tick.log']);
      expect(downloads[0]?.error).toBe('permission_denied');
      expect(downloads[0]?.content).toBeNull();
      const uploads = await sandbox.uploadFiles([['notes/tick.log', new Uint8Array([1])]]);
      expect(uploads[0]?.error).toBe('permission_denied');
    }
  });

  it('does not disguise a timeout as a missing file', async () => {
    const { runner } = fakeRunner([
      { code: null, timedOut: true, stdout: '__10x_kind__:file_not_found\n' },
    ]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const downloads = await sandbox.downloadFiles(['notes/tick.log']);
    expect(downloads[0]?.error).toBe('permission_denied');
  });
});
