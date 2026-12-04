import { describe, expect, it } from 'vitest';
import type { ProcessResult, ProcessRunner } from '../src/backend/process-runner.js';
import { createAgentAccountSandbox, resolveInWorktree } from '../src/backend/sandbox.js';

/** A call of the runner of the sandbox. */
interface Call {
  command: string;
  args: string[];
  options: Parameters<ProcessRunner['run']>[2];
}

/**
 * The runner of the sandbox, as a fake.
 *
 * The answers of the programs are the ones of the test: the adapter is
 * checked, not the account.
 */
function fakeRunner(
  answer: (
    command: string,
    args: string[],
    options: Parameters<ProcessRunner['run']>[2],
  ) => ProcessResult,
): { runner: ProcessRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: ProcessRunner = {
    async run(command, args, options) {
      calls.push({ command, args, options });
      return answer(command, args, options);
    },
  };
  return { runner, calls };
}

/** The answer of a program that wrote something and exited. */
const ok = (stdout: string, code = 0): ProcessResult => ({
  code,
  stdout,
  stderr: '',
  timedOut: false,
});

describe('the sandbox of the agent account', () => {
  it('runs a command in the worktree of the run', async () => {
    const host = fakeRunner(() => ok('the output\n'));
    const sandbox = createAgentAccountSandbox({ worktree: '/work/tree', runner: host.runner });

    const result = await sandbox.execute('ls -la');

    expect(result.output).toBe('the output\n');
    expect(result.exitCode).toBe(0);
    expect(host.calls[0]?.command).toBe('/bin/sh');
    // The command of the agent is one argument of the shell: no host shell
    // builds a command line out of it.
    expect(host.calls[0]?.args).toEqual(['-c', 'ls -la']);
    expect(host.calls[0]?.options?.cwd).toBe('/work/tree');
  });

  it('reports the exit code and the cut output of a command', async () => {
    const host = fakeRunner(() => ({ ...ok('half'), code: 3, truncated: true }));
    const sandbox = createAgentAccountSandbox({ worktree: '/work/tree', runner: host.runner });

    const result = await sandbox.execute('false');

    expect(result.exitCode).toBe(3);
    expect(result.truncated).toBe(true);
  });

  it('writes a file into the worktree', async () => {
    const host = fakeRunner(() => ok(''));
    const sandbox = createAgentAccountSandbox({ worktree: '/work/tree', runner: host.runner });

    const responses = await sandbox.uploadFiles([{ path: 'notes.md', content: 'the content' }]);

    expect(responses).toEqual([{ path: 'notes.md', error: null }]);
    expect(host.calls[0]?.command).toBe('/usr/bin/dd');
    expect(host.calls[0]?.args).toEqual(['of=/work/tree/notes.md', 'status=none']);
    expect(host.calls[0]?.options?.input).toBe('the content');
  });

  it('refuses a file outside the worktree', async () => {
    const host = fakeRunner(() => ok(''));
    const sandbox = createAgentAccountSandbox({ worktree: '/work/tree', runner: host.runner });

    const uploads = await sandbox.uploadFiles([{ path: '../escape.md', content: 'x' }]);
    const downloads = await sandbox.downloadFiles(['/etc/passwd']);

    expect(uploads[0]?.error).toBe('invalid_path');
    expect(downloads[0]?.error).toBe('invalid_path');
    expect(host.calls).toHaveLength(0);
  });

  it('reads a file out of the worktree', async () => {
    const host = fakeRunner(() => ok(Buffer.from('the bytes').toString('base64')));
    const sandbox = createAgentAccountSandbox({ worktree: '/work/tree', runner: host.runner });

    const responses = await sandbox.downloadFiles(['notes.md']);

    expect(host.calls[0]?.command).toBe('/usr/bin/base64');
    expect(host.calls[0]?.args).toEqual(['-w0', '--', '/work/tree/notes.md']);
    expect(Buffer.from(responses[0]?.content ?? []).toString()).toBe('the bytes');
    expect(responses[0]?.error).toBeNull();
  });

  it('says that a file that is not there cannot be read', async () => {
    const host = fakeRunner(() => ok('', 1));
    const sandbox = createAgentAccountSandbox({ worktree: '/work/tree', runner: host.runner });

    const responses = await sandbox.downloadFiles(['missing.md']);

    expect(responses[0]?.error).toBe('file_not_found');
    expect(responses[0]?.content).toBeNull();
  });
});

describe('the paths of the sandbox', () => {
  it('resolves a path inside the worktree', () => {
    expect(resolveInWorktree('/work/tree', 'notes.md')).toBe('/work/tree/notes.md');
    expect(resolveInWorktree('/work/tree', 'src/notes.md')).toBe('/work/tree/src/notes.md');
  });

  it('refuses a path that leaves the worktree', () => {
    expect(() => resolveInWorktree('/work/tree', '../escape')).toThrow(/leaves the worktree/);
    expect(() => resolveInWorktree('/work/tree', '/etc/passwd')).toThrow(/leaves the worktree/);
  });
});
