import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessResult, ProcessRunner } from '../src/backend/process-runner.js';
import { createAgentAccountSandbox } from '../src/coding-agent/sandbox.js';

/** A call of the runner of the account of the agent. */
interface Call {
  command: string;
  args: string[];
  options: Parameters<ProcessRunner['run']>[2];
}

/** The runner of the tests — it answers what the test tells it to answer. */
function fakeRunner(answers: Partial<ProcessResult>[] = []): {
  runner: ProcessRunner;
  calls: Call[];
} {
  const calls: Call[] = [];
  let index = 0;
  return {
    calls,
    runner: {
      run(command: string, args: string[], options = {}) {
        calls.push({ command, args, options });
        const answer = answers[index] ?? {};
        index += 1;
        return Promise.resolve({
          code: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          ...answer,
        });
      },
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
    const runner: ProcessRunner = {
      run: () => Promise.reject(new Error('The launcher of the agent account is not usable')),
    };
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    await expect(sandbox.execute('echo hello')).rejects.toThrow(/not usable/);
  });

  it('writes a file of the worktree under the account', async () => {
    const { runner, calls } = fakeRunner([{ code: 0 }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answers = await sandbox.uploadFiles([['notes/tick.log', new Uint8Array([1, 2, 3])]]);
    expect(answers).toEqual([{ path: 'notes/tick.log', error: null }]);
    expect(calls[0]?.args[1]).toContain(`base64 -d > '${worktree}/notes/tick.log'`);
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
    expect(calls[0]?.args[1]).toContain(`base64 < '${worktree}/notes/tick.log'`);
  });

  it('reports a file that is not there', async () => {
    const { runner } = fakeRunner([{ code: 1, stderr: 'No such file\n' }]);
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
