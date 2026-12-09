import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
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

  it('waits for the scope of the run to be written down', async () => {
    // The scope of a run is the unit of its cleanup: a command of the agent
    // that runs while its scope is not written down is a command that nobody
    // could stop. The sandbox waits for the answer of the caller.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-sandbox-'));
    const order: string[] = [];
    const { runner } = fakeRunner([{ sessionId: 'scope-1' }]);
    const sandbox = await createAgentAccountSandbox({
      runner,
      worktree,
      onScope: async (scopeId: string) => {
        order.push(`scope:${scopeId}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('written');
      },
    });

    await sandbox.execute('the command of the model');

    expect(order).toEqual(['scope:scope-1', 'written']);
    await rm(worktree, { recursive: true, force: true });
  });

  it('refuses the next command when the scope of the run could not be written down', async () => {
    // A scope that is not on the disk is a tree of processes that nobody
    // could stop: the run is refused, the failure is not a success, and the
    // agent does not run another command in the worktree.
    const { runner, calls } = fakeRunner([{ sessionId: 'scope-1' }]);
    const sandbox = await createAgentAccountSandbox({
      runner,
      worktree,
      onScope: async () => {
        throw new Error('the disk is full');
      },
    });

    const first = await sandbox.execute('the command of the model');

    expect(first.exitCode).toBeNull();
    expect(first.output).toMatch(/could not be written down/);
    expect(first.output).toMatch(/the disk is full/);

    // The second command does not run at all: the runner is not called.
    const second = await sandbox.execute('another command of the model');
    expect(second.exitCode).toBeNull();
    expect(second.output).toMatch(/could not be written down/);
    expect(calls).toHaveLength(1);
  });

  it('refuses the run when the scope could not be written down before the runner ended', async () => {
    // The window of the review: the launcher publishes the scope while the
    // command of the model is still running, and the durable write of it
    // fails at once. The end of the runner is not the proof that the scope is
    // on the disk — a failure that is forgotten with its promise is a
    // failure that nobody sees, and the agent would go on working in a tree
    // of processes that nobody could stop.
    const scope = 'a'.repeat(32);
    let runs = 0;
    const runner: AgentAccountRunner = {
      isolation: 'project',
      lifecycle: 'session',
      async run(_command, _args, options) {
        runs += 1;
        options.stderrObserver?.(`agent-account: session: ${scope}\n`);
        // The command of the model runs on: the failure of the handoff comes
        // before the end of the runner.
        await new Promise((resolve) => setTimeout(resolve, 30));
        return {
          code: 0,
          stdout: '',
          stderr: '',
          timedOut: false,
          isolationLevel: 'project',
          lifecycleLevel: 'session',
        };
      },
    };
    const sandbox = await createAgentAccountSandbox({
      runner,
      worktree,
      onScope: () => Promise.reject(new Error('the disk is full')),
    });

    const first = await sandbox.execute('the command of the model');

    expect(first.exitCode).toBeNull();
    expect(first.output).toMatch(/could not be written down/);
    expect(first.output).toMatch(/the disk is full/);

    // The second command does not run at all: the runner is not called.
    const second = await sandbox.execute('another command of the model');
    expect(second.exitCode).toBeNull();
    expect(second.output).toMatch(/could not be written down/);
    expect(runs).toBe(1);
  });

  it('writes the state of a command down before it runs and after it ends', async () => {
    // A command of the agent can have an effect outside of the worktree: a
    // push, a call of an API. The worktree holds no trace of it, and the
    // state of the command is the only trace there is: `intent` before the
    // command runs, `completed` when it ends.
    const { runner, calls } = fakeRunner();
    const states: string[] = [];
    const sandbox = await createAgentAccountSandbox({
      runner,
      worktree,
      onCommand: async (command: string, phase: 'intent' | 'completed') => {
        states.push(`${phase}:${command}:${calls.length}`);
      },
    });

    await sandbox.execute('echo hello');

    // The intent of the command is written down while the runner has not
    // been called yet, and the end of it after the call.
    expect(states).toEqual(['intent:echo hello:0', 'completed:echo hello:1']);
    expect(calls).toHaveLength(1);
  });

  it('refuses the command when its state could not be written down', async () => {
    // A command that nobody can account for is a command that nobody may
    // repeat: the command does not run, and the next command does not run
    // either.
    const { runner, calls } = fakeRunner();
    const sandbox = await createAgentAccountSandbox({
      runner,
      worktree,
      onCommand: async () => {
        throw new Error('the disk is full');
      },
    });

    const first = await sandbox.execute('the command of the model');

    expect(first.exitCode).toBeNull();
    expect(first.output).toMatch(/could not be written down/);
    expect(first.output).toMatch(/the disk is full/);
    // The command did not run at all: the runner is not called.
    expect(calls).toHaveLength(0);

    // The second command does not run either.
    const second = await sandbox.execute('another command of the model');
    expect(second.exitCode).toBeNull();
    expect(second.output).toMatch(/could not be written down/);
    expect(calls).toHaveLength(0);
  });

  it('does not count the end of a command that was killed', async () => {
    // A command that was killed — a timeout, a cancellation — did not end:
    // it may have had its effect outside of the worktree, and nobody can
    // say that it is over. The end of it is NOT written down, so the ledger
    // keeps it, and the turn is not a turn that succeeded.
    const { runner, calls } = fakeRunner([{ timedOut: true, code: null }]);
    const states: string[] = [];
    const doubts: string[] = [];
    const sandbox = await createAgentAccountSandbox({
      runner,
      worktree,
      onCommand: async (command: string, phase: 'intent' | 'completed') => {
        states.push(`${phase}:${command}`);
      },
      onUnconfirmed: (reason: string) => {
        doubts.push(reason);
      },
    });

    await sandbox.execute('the command of the model');

    // The command started, and its end is not counted.
    expect(states).toEqual(['intent:the command of the model']);
    expect(calls).toHaveLength(1);
    // And the turn is told that the end of it is not known.
    expect(doubts.join(' ')).toMatch(/was killed/);
  });

  it('does not count the end of a command whose cleanup was not confirmed', async () => {
    // A run whose cleanup was not confirmed may have left a tree of
    // processes behind: nobody can say that the command is over. Its end is
    // NOT written down — the ledger keeps the command, and a recovery that
    // asks the turn again does not repeat it — and the sandbox refuses every
    // command after it: a command that runs beside a tree that nobody could
    // stop is a command that nobody may account for.
    const { runner, calls } = fakeRunner([{ code: 0, orphaned: true }]);
    const states: string[] = [];
    const doubts: string[] = [];
    const sandbox = await createAgentAccountSandbox({
      runner,
      worktree,
      onCommand: async (command: string, phase: 'intent' | 'completed') => {
        states.push(`${phase}:${command}`);
      },
      onUnconfirmed: (reason: string) => {
        doubts.push(reason);
      },
    });

    const first = await sandbox.execute('the command of the model');

    // The command started, and its end is not counted.
    expect(states).toEqual(['intent:the command of the model']);
    expect(calls).toHaveLength(1);
    expect(doubts.join(' ')).toMatch(/not confirmed/);
    expect(first.output).toContain('cleanup of the command is not confirmed');

    // The second command does not reach the runner: the tree of the first
    // one may still be there.
    const second = await sandbox.execute('another command of the model');
    expect(second.exitCode).toBeNull();
    expect(second.output).toMatch(/not confirmed/);
    expect(calls).toHaveLength(1);
  });

  it('does not count the end of a command whose cleanup failed', async () => {
    // The cleanup of the run failed: the tree of it may be there as well.
    // The end of the command is not counted, and the next command does not
    // run.
    const { runner, calls } = fakeRunner([
      { code: 0, cleanupError: 'the tree of the run did not take the signal KILL' },
    ]);
    const states: string[] = [];
    const sandbox = await createAgentAccountSandbox({
      runner,
      worktree,
      onCommand: async (command: string, phase: 'intent' | 'completed') => {
        states.push(`${phase}:${command}`);
      },
    });

    await sandbox.execute('the command of the model');

    expect(states).toEqual(['intent:the command of the model']);
    const second = await sandbox.execute('another command of the model');
    expect(second.exitCode).toBeNull();
    expect(second.output).toMatch(/not confirmed/);
    expect(calls).toHaveLength(1);
  });

  it('says that the diagnostics were cut off', async () => {
    // The diagnostics of the command are part of the answer: a command that
    // wrote more diagnostics than the capture holds has an answer that is
    // cut off. The run is a real one — the capture of the runner is what
    // cuts the output.
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const answer = await sandbox.execute('dd if=/dev/zero bs=1048576 count=9 1>&2');
    expect(answer.truncated).toBe(true);
    expect(answer.output).toContain('diagnostics of the command were cut off');
  });

  it('says that the output and the diagnostics were cut off', async () => {
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const answer = await sandbox.execute(
      'dd if=/dev/zero bs=1048576 count=9 1>&2; dd if=/dev/zero bs=1048576 count=9',
    );
    expect(answer.truncated).toBe(true);
    expect(answer.output).toContain('output of the command was cut off');
    expect(answer.output).toContain('diagnostics of the command were cut off');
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

  it('reports a cleanup that failed as a failure of the command', async () => {
    // The cleanup of the run failed and the group of the processes is not
    // there any more: the command is not a success either — a process of it
    // may still be running, and the model has to know it.
    const { runner } = fakeRunner([
      { code: 0, cleanupError: 'the tree of the run did not take the signal KILL' },
    ]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('echo hello');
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
    // The content is the copy that the shell made, and the copy is bounded.
    expect(calls[0]?.args[1]).toContain(`base64 < "$t"`);
    expect(calls[0]?.args[1]).toContain('head -c');
    expect(calls[0]?.args[1]).toContain(`p='${worktree}/notes/tick.log'`);
    // The base64 is not in a pipeline: a pipeline answers with the exit code
    // of its last command, and a file that is not there would look like an
    // empty file that was read.
    expect(calls[0]?.args[1]).not.toMatch(/base64[^\n]*\|/);
  });

  it('never lets a command of the model wait forever', async () => {
    // The bound of a run is always there: a command that never ends holds
    // the account of the agent against every other run.
    const { runner, calls } = fakeRunner();
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    await sandbox.execute('sleep 1');
    expect(typeof calls[0]?.options?.timeoutMs).toBe('number');
    expect(calls[0]?.options?.timeoutMs).toBeGreaterThan(0);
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
  it('refuses a FIFO instead of waiting for a writer', async () => {
    // A FIFO without a writer holds the read forever: the path is not a
    // regular file, so it is refused instead of being read.
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const made = await sandbox.execute('mkfifo pipe');
    expect(made.exitCode).toBe(0);
    const downloads = await sandbox.downloadFiles(['pipe']);
    expect(downloads).toEqual([{ path: 'pipe', content: null, error: 'permission_denied' }]);
  });

  it('refuses a file that is bigger than the bound of a transfer', async () => {
    await writeFile(path.join(worktree, 'big.bin'), Buffer.alloc(4096, 7));
    await writeFile(path.join(worktree, 'exact.bin'), Buffer.alloc(1024, 8));
    const sandbox = await createAgentAccountSandbox({
      runner: shellRunner(),
      worktree,
      maxTransferBytes: 1024,
    });
    const downloads = await sandbox.downloadFiles(['big.bin', 'exact.bin']);
    // The file that does not fit the bound is refused — and it is not read
    // to its end: the copy of the shell stops at the bound plus one byte.
    expect(downloads[0]).toEqual({ path: 'big.bin', content: null, error: 'permission_denied' });
    // The file that fits the bound travels as it is.
    expect(downloads[1]?.error).toBeNull();
    expect(downloads[1]?.content).toHaveLength(1024);
  });

  it('gives every transfer a bound of its own', async () => {
    // The bound of a transfer is not the bound of a command: a sandbox
    // without a bound of a command would let a download wait forever.
    const { runner, calls } = fakeRunner();
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    await sandbox.downloadFiles(['notes/tick.log']);
    expect(typeof calls[0]?.options?.timeoutMs).toBe('number');
    expect(calls[0]?.options?.timeoutMs).toBeGreaterThan(0);

    const bounded = fakeRunner();
    const withBound = await createAgentAccountSandbox({
      runner: bounded.runner,
      worktree,
      transferTimeoutMs: 250,
    });
    await withBound.downloadFiles(['notes/tick.log']);
    expect(bounded.calls[0]?.options?.timeoutMs).toBe(250);
  });

  it('reads a file whose name holds spaces', async () => {
    // A space at the beginning or at the end of a name is a part of the
    // name in POSIX: trimming the path would read one file and write
    // another.
    const name = ' spaced .txt';
    await writeFile(path.join(worktree, name), 'exact\n');
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const downloads = await sandbox.downloadFiles([name]);
    expect(downloads[0]?.error).toBeNull();
    expect(Buffer.from(downloads[0]?.content ?? []).toString()).toBe('exact\n');
    // The name without its spaces is another name, and there is nothing at
    // it.
    const other = await sandbox.downloadFiles(['spaced.txt']);
    expect(other[0]?.error).toBe('file_not_found');
  });

  it('refuses a path that cannot be resolved, and keeps the rest of the batch', async () => {
    await writeFile(path.join(worktree, 'notes.txt'), 'text\n');
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    // A component that is not a directory, a null byte and a path that is
    // empty: three paths that are not valid, and three answers of their
    // own — the other paths of the batch are not lost by them.
    const downloads = await sandbox.downloadFiles([
      'notes.txt/child',
      'notes\0.txt',
      '',
      'notes.txt',
    ]);
    expect(downloads[0]?.error).toBe('invalid_path');
    expect(downloads[1]?.error).toBe('invalid_path');
    expect(downloads[2]?.error).toBe('invalid_path');
    expect(downloads[3]?.error).toBeNull();
    expect(Buffer.from(downloads[3]?.content ?? []).toString()).toBe('text\n');
  });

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

  it('creates the parents of a file that is uploaded', async () => {
    // The file tools of the runtime write into a directory that may not be
    // there yet: the parents are created under the account of the agent, and
    // the file lands in them.
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    const answers = await sandbox.uploadFiles([
      ['src/generated/report.txt', new Uint8Array([1, 2, 3])],
    ]);
    expect(answers).toEqual([{ path: 'src/generated/report.txt', error: null }]);
    expect(await readFile(path.join(worktree, 'src/generated/report.txt'))).toEqual(
      Buffer.from([1, 2, 3]),
    );
    // The temporary file of the transfer is gone, and the directories it
    // made are the ones of the file.
    const left = (await readdir(path.join(worktree, 'src/generated'))).filter((name) =>
      name.startsWith('.10x-chat-'),
    );
    expect(left).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)(
    'keeps the rest of the batch when a file cannot be written',
    async () => {
      // A file that may not be written is the error of THAT file: the other
      // files of the batch are written.
      await mkdir(path.join(worktree, 'locked'), { recursive: true });
      await chmod(path.join(worktree, 'locked'), 0o500);
      const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
      const answers = await sandbox.uploadFiles([
        ['locked/note.txt', new Uint8Array([1])],
        ['open.txt', new Uint8Array([2])],
      ]);
      expect(answers[0]?.error).toBe('permission_denied');
      expect(answers[1]?.error).toBeNull();
      expect(await readFile(path.join(worktree, 'open.txt'))).toEqual(Buffer.from([2]));
      await chmod(path.join(worktree, 'locked'), 0o700);
    },
  );

  it('keeps the temporary file of an upload in the directory of the file', async () => {
    // The move onto the path has to be a rename on ONE filesystem: a file of
    // another one would be copied, and a copy is not atomic. The temporary
    // file is therefore created in the directory of the file and nowhere
    // else — a directory that cannot hold it is a refusal.
    const { runner, calls } = fakeRunner([{ code: 0 }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    await sandbox.uploadFiles([['notes/tick.log', new Uint8Array([1])]]);
    const command = calls[0]?.args[1] ?? '';
    expect(command).toContain('mkdir -p "$d"');
    expect(command).toContain('mktemp "$d/.10x-chat-upload.XXXXXX"');
    expect(command).not.toContain('TMPDIR');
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

describe('the bounds and the failures of the sandbox', () => {
  it('refuses a bound that is not a positive whole number', async () => {
    // A bound goes into a command of the shell: a bound that is not a
    // positive whole number is refused where the caller can see it, and
    // not inside a shell.
    const { runner } = fakeRunner();
    for (const bound of [0, -1, 1.5, Number.POSITIVE_INFINITY, Number.NaN]) {
      await expect(
        createAgentAccountSandbox({ runner, worktree, timeoutMs: bound }),
      ).rejects.toThrow(/positive whole number/);
      await expect(
        createAgentAccountSandbox({ runner, worktree, transferTimeoutMs: bound }),
      ).rejects.toThrow(/positive whole number/);
      await expect(
        createAgentAccountSandbox({ runner, worktree, maxTransferBytes: bound }),
      ).rejects.toThrow(/positive whole number/);
    }
  });

  it('reports a failed encoding as a failed transfer', async () => {
    // The status of the encoding is the status of the command: a cleanup
    // that succeeded must not hide a failed base64 behind its own zero.
    // The base64 of the test fails on purpose — the rest of the shell is
    // the real one.
    await writeFile(path.join(worktree, 'notes.txt'), 'text\n');
    const fake = await mkdtemp(path.join(os.tmpdir(), '10x-chat-fake-bin-'));
    await writeFile(path.join(fake, 'base64'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${fake}:${before ?? ''}`;
    try {
      const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
      const downloads = await sandbox.downloadFiles(['notes.txt']);
      // The transfer did not finish: the file is not handed over, and the
      // answer is not an empty file that was read.
      expect(downloads[0]?.error).toBe('permission_denied');
      expect(downloads[0]?.content).toBeNull();
    } finally {
      process.env.PATH = before;
      await rm(fake, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    'reports a file that cannot be read as a failure, not as a missing file',
    async () => {
      // The file IS there: a failed read is not a missing file, and the
      // answer says that the path could not be read.
      await writeFile(path.join(worktree, 'secret.txt'), 'text\n', { mode: 0o000 });
      const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
      const downloads = await sandbox.downloadFiles(['secret.txt']);
      expect(downloads[0]?.error).toBe('permission_denied');
      expect(downloads[0]?.error).not.toBe('file_not_found');
    },
  );

  it('leaves no temporary file behind', async () => {
    // The temporary files of a transfer are removed on every way out: a
    // transfer that failed leaves nothing in the tree of the agent.
    await writeFile(path.join(worktree, 'notes.txt'), 'text\n');
    const sandbox = await createAgentAccountSandbox({ runner: shellRunner(), worktree });
    await sandbox.downloadFiles(['notes.txt']);
    await sandbox.uploadFiles([['uploaded.txt', new Uint8Array([1, 2])]]);
    const left = (await readdir(worktree)).filter((name) => name.startsWith('.10x-chat-'));
    expect(left).toEqual([]);
  });

  it('reports a group that outlived its leader as a failure', async () => {
    // The command ended with the code zero, and its group is still there:
    // the answer is not a success, because a process of the run may still
    // be running.
    const { runner } = fakeRunner([{ code: 0, leftBehind: true }]);
    const sandbox = await createAgentAccountSandbox({ runner, worktree });
    const answer = await sandbox.execute('echo hello');
    expect(answer.exitCode).toBeNull();
    expect(answer.output).toContain('cleanup of the command is not confirmed');
  });
});
