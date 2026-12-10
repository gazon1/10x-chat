import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  agentOptionOf,
  exitCodeOf,
  followEvents,
  resumeBackendOf,
  startOptionsOf,
} from '../src/cli/workflow.js';
import { hashRequirements } from '../src/pipeline/requirements.js';
import {
  appendEvent,
  listWorkflows,
  loadWorkflow,
  readEvents,
  saveWorkflow,
} from '../src/workflow/store.js';
import type { WorkflowRecord } from '../src/workflow/types.js';
import { CLI_ENTRY, runCli, TSX_LOADER } from './e2e/helpers.js';

const exec = promisify(execFile);

/**
 * The tests of the command of the workflow.
 *
 * The command drives the real CLI: the agent and the review are not reached
 * here — the workflow of an Issue needs all of them, and the loop itself is
 * covered by the unit tests of the workflow. The git and the `gh` CLI of the
 * test are real ones: the worktree of a workflow belongs to the git of the
 * checkout, and that is proved here.
 */

/** A record of a workflow — the state of a run that has ended. */
function aRecord(id: string): WorkflowRecord {
  return {
    version: 2,
    id,
    state: 'completed',
    repository: 'gazon1/10x-chat',
    issue: {
      number: 59,
      url: 'https://github.com/gazon1/10x-chat/issues/59',
      title: 'The issue of the workflow',
      body: 'The body of the issue.',
      hash: 'hash-of-the-issue',
      observedAt: '2026-01-01T00:00:00.000Z',
    },
    worktree: {
      path: '/wt/issue-59',
      branch: `10x-chat/${id}`,
      baseRef: 'main',
      baseSha: 'base-sha',
    },
    agent: 'deepagents',
    backend: 'chatgpt-use',
    maxIterations: 3,
    iterations: [],
    operations: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('the command of the workflow (CLI)', () => {
  it('offers the steps of the workflow', async () => {
    const res = await runCli(['workflow', '--help']);

    expect(res.code).toBe(0);
    expect(res.stdout).toContain('start');
    expect(res.stdout).toContain('status');
    expect(res.stdout).toContain('resume');
    expect(res.stdout).toContain('stop');
    expect(res.stdout).toContain('report');
    expect(res.stdout).toContain('worktree');
  });

  it('offers the new review of a review that may have reached the backend', async () => {
    const res = await runCli(['workflow', 'resume', '--help']);

    expect(res.code).toBe(0);
    expect(res.stdout).toContain('--new-review');
    expect(res.stdout).toContain('--new-thread');
  });

  it('shows the history of a workflow in order, and as JSON on demand', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow(aRecord('issue-59-20260101000000-abcd1234'));
      await appendEvent('issue-59-20260101000000-abcd1234', {
        at: '2026-01-01T00:00:00.000Z',
        state: 'created',
        detail: 'the workflow was started',
      });
      await appendEvent('issue-59-20260101000000-abcd1234', {
        at: '2026-01-01T00:01:00.000Z',
        state: 'completed',
        detail: 'the review approved the change',
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const text = await runCli(['workflow', 'logs', 'issue-59-20260101000000-abcd1234'], {
      TEN_X_CHAT_HOME: home,
    });
    expect(text.code).toBe(0);
    const started = text.stdout.indexOf('the workflow was started');
    const approved = text.stdout.indexOf('the review approved the change');
    expect(started).toBeGreaterThanOrEqual(0);
    expect(approved).toBeGreaterThan(started);

    const json = await runCli(['workflow', 'logs', 'issue-59-20260101000000-abcd1234', '--json'], {
      TEN_X_CHAT_HOME: home,
    });
    expect(json.code).toBe(0);
    const lines = json.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(lines.map((event: { detail: string }) => event.detail)).toEqual([
      'the workflow was started',
      'the review approved the change',
    ]);
  });

  it('follows the history of a workflow until it is over', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      // The workflow is over already: the follow prints everything and ends.
      await saveWorkflow(aRecord('issue-59-20260101000000-abcd1234'));
      await appendEvent('issue-59-20260101000000-abcd1234', {
        at: '2026-01-01T00:00:00.000Z',
        state: 'completed',
        detail: 'the review approved the change',
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const res = await runCli(['workflow', 'logs', 'issue-59-20260101000000-abcd1234', '--follow'], {
      TEN_X_CHAT_HOME: home,
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain('the review approved the change');
  });

  it('reports a workflow that is not there when it is asked for its history', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));

    const res = await runCli(['workflow', 'logs', 'issue-59-nothing'], { TEN_X_CHAT_HOME: home });

    expect(res.code).toBe(1);
    expect(res.output).toContain('Workflow not found');
  });

  it('ends a follow of an empty history after a bounded wait', async () => {
    // The history is best effort: a terminal workflow whose history is empty
    // waits a bounded time for the event of the terminal state and then ends.
    // It never waits without a bound.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    const printed: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      printed.push(String(line));
    });
    try {
      // A legacy terminal record: no events.jsonl yet.
      await saveWorkflow(aRecord(id));
      const started = Date.now();
      await followEvents(id, { json: true, pollMs: 10, endGraceMs: 100 });
      // It ended by itself, after the grace and not before it.
      expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    } finally {
      log.mockRestore();
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
    expect(printed).toEqual([]);
  });

  it('prints the terminal event of an empty history when it arrives', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    const printed: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      printed.push(String(line));
    });
    try {
      await saveWorkflow(aRecord(id));
      const follow = followEvents(id, { json: true, pollMs: 10 });
      // The event arrives after several empty polls.
      await new Promise((resolve) => setTimeout(resolve, 50));
      await appendEvent(id, {
        at: '2026-01-01T00:00:00.000Z',
        state: 'completed',
        detail: 'the review approved the change',
      });
      await follow;
    } finally {
      log.mockRestore();
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
    expect(printed.join('\n')).toContain('the review approved the change');
  });

  it('prints an event that is written within the grace after the terminal state', async () => {
    // The real protocol: the record turns terminal first, the event of it is
    // appended after. The end has a grace of one poll in which the event is
    // still read.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    const printed: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      printed.push(String(line));
      // The event lands right after the follow read the terminal record:
      // within the grace, and before the end.
      if (printed.length === 1) {
        setTimeout(() => {
          void appendEvent(id, {
            at: '2026-01-01T00:01:00.000Z',
            state: 'completed',
            detail: 'the review approved the change',
          });
        }, 5);
      }
    });
    try {
      await saveWorkflow(aRecord(id));
      await appendEvent(id, {
        at: '2026-01-01T00:00:00.000Z',
        state: 'implementation-running',
        detail: 'the agent of the iteration 1 was started',
      });
      await followEvents(id, { json: true, pollMs: 10, endGraceMs: 100 });
    } finally {
      log.mockRestore();
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
    expect(printed.join('\n')).toContain('the review approved the change');
  }, 20_000);

  it('ends a follow of a terminal workflow as soon as the history is complete', async () => {
    // The guaranteed completion: a terminal workflow whose history is whole
    // ends the follow instead of waiting for ever.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await saveWorkflow(aRecord(id));
      await appendEvent(id, {
        at: '2026-01-01T00:00:00.000Z',
        state: 'completed',
        detail: 'the review approved the change',
      });
      // It resolves on its own: no abort, no timeout.
      await followEvents(id, { json: true, pollMs: 1 });
    } finally {
      log.mockRestore();
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
  }, 10_000);

  it('prints every event of a finished workflow and then ends', async () => {
    // A workflow that is over: the follow prints the whole history, in order,
    // and ends on its own.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    const printed: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      printed.push(String(line));
    });
    try {
      await saveWorkflow(aRecord(id));
      await appendEvent(id, {
        at: '2026-01-01T00:00:00.000Z',
        state: 'implementation-running',
        detail: 'the agent of the iteration 1 was started',
      });
      await appendEvent(id, {
        at: '2026-01-01T00:01:00.000Z',
        state: 'completed',
        detail: 'the review approved the change',
      });
      await followEvents(id, { json: true, pollMs: 10 });
    } finally {
      log.mockRestore();
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
    const details = printed.map((line) => JSON.parse(line).detail);
    expect(details).toEqual([
      'the agent of the iteration 1 was started',
      'the review approved the change',
    ]);
  });

  it('stays alive in a real process while the workflow is not over, then ends', async () => {
    // The follow runs in a real CLI process: a timer that does not hold the
    // event loop would let the process exit between two polls, and nothing in
    // the test runner would show it.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    try {
      await saveWorkflow({ ...aRecord(id), state: 'implementation-running' });
      await appendEvent(id, {
        at: '2026-01-01T00:00:00.000Z',
        state: 'implementation-running',
        detail: 'the agent of the iteration 1 was started',
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    // The child has no handle of its own that would keep it alive: stdin is
    // closed, and its stdout and stderr are pipes of the test. With an unref'd
    // timer the event loop is empty between two polls, and the follow exits
    // before the next read.
    const child = spawn(
      process.env.NODE_BINARY ?? 'node',
      ['--import', TSX_LOADER, CLI_ENTRY, 'workflow', 'logs', id, '--follow', '--json'],
      { env: { ...process.env, TEN_X_CHAT_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', () => undefined);
    try {
      // The workflow is not over: the process is still there after several
      // poll intervals (the default one is 500 ms).
      await new Promise((resolve) => setTimeout(resolve, 2000));
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();

      // The terminal state and its event are written: the follow prints the
      // event and the process ends by itself.
      const stored = await (async () => {
        const previous = process.env.TEN_X_CHAT_HOME;
        process.env.TEN_X_CHAT_HOME = home;
        try {
          return await loadWorkflow(id);
        } finally {
          if (previous === undefined) delete process.env.TEN_X_CHAT_HOME;
          else process.env.TEN_X_CHAT_HOME = previous;
        }
      })();
      await (async () => {
        const previous = process.env.TEN_X_CHAT_HOME;
        process.env.TEN_X_CHAT_HOME = home;
        try {
          await saveWorkflow({ ...stored, state: 'completed' });
          await appendEvent(id, {
            at: '2026-01-01T00:01:00.000Z',
            state: 'completed',
            detail: 'the review approved the change',
          });
        } finally {
          if (previous === undefined) delete process.env.TEN_X_CHAT_HOME;
          else process.env.TEN_X_CHAT_HOME = previous;
        }
      })();
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
      expect(code).toBe(0);
      expect(stdout).toContain('the review approved the change');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 30_000);

  it('ends a real follow interrupted by Ctrl+C with the code 130', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    try {
      // A workflow that never ends on its own: the follow waits for a signal.
      await saveWorkflow({ ...aRecord(id), state: 'implementation-running' });
      await appendEvent(id, {
        at: '2026-01-01T00:00:00.000Z',
        state: 'implementation-running',
        detail: 'the agent of the iteration 1 was started',
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const child = spawn(
      process.env.NODE_BINARY ?? 'node',
      ['--import', TSX_LOADER, CLI_ENTRY, 'workflow', 'logs', id, '--follow'],
      { env: { ...process.env, TEN_X_CHAT_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', () => undefined);
    try {
      // The signal lands while the follow is waiting, not before it started:
      // the first event is printed, and the follow polls after it.
      const deadline = Date.now() + 20_000;
      while (
        !stdout.includes('the agent of the iteration 1 was started') &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
      child.kill('SIGINT');
      const code = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve(null);
        }, 30_000);
        child.on('close', (value) => {
          clearTimeout(timer);
          resolve(value);
        });
      });
      // The manual cancellation is not a success, and the process did not hang.
      expect(code).toBe(130);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 60_000);

  it('repairs a torn history before the next event and keeps the old ones', async () => {
    // A process that died in the middle of an append leaves a line without its
    // newline. The next append must not land in that same line, or the two
    // events are lost for the reader.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    try {
      await saveWorkflow(aRecord(id));
      await appendEvent(id, {
        at: '2026-01-01T00:00:00.000Z',
        state: 'created',
        detail: 'the first event',
      });
      const file = path.join(home, 'workflows', id, 'events.jsonl');
      // The torn tail of a dead writer.
      await writeFile(
        file,
        `${await readFile(file, 'utf-8')}{"at":"2026-01-01T00:00:01.000Z","sta`,
        'utf-8',
      );

      await appendEvent(id, {
        at: '2026-01-01T00:00:02.000Z',
        state: 'implementation-running',
        detail: 'the second event',
      });

      const events = await readEvents(id);
      expect(events.map((event) => event.detail)).toEqual(['the first event', 'the second event']);
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
  });

  it('repairs a torn history that holds Unicode without losing a byte', async () => {
    // The repair works in bytes: the position of a line is a byte offset, the
    // same unit truncate() takes. A line with Cyrillic or an emoji has more
    // bytes than characters, and a character-based offset would cut into the
    // previous event.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    try {
      await saveWorkflow(aRecord(id));
      await appendEvent(id, {
        at: '2026-01-01T00:00:00.000Z',
        state: 'created',
        detail: 'готово 🚀',
      });
      const file = path.join(home, 'workflows', id, 'events.jsonl');
      const whole = await readFile(file, 'utf-8');
      // A torn tail after the whole Unicode event.
      await writeFile(file, `${whole}{"at":"2026-01-01T00:00:01.000Z","detail":"обор`, 'utf-8');

      await appendEvent(id, {
        at: '2026-01-01T00:00:02.000Z',
        state: 'completed',
        detail: 'done',
      });

      // The first event is byte-for-byte the one that was written, and both
      // events are read apart.
      const content = await readFile(file, 'utf-8');
      expect(content.startsWith(`${whole}{"at":"2026-01-01T00:00:02.000Z"`)).toBe(true);
      const events = await readEvents(id);
      expect(events.map((event) => event.detail)).toEqual(['готово 🚀', 'done']);
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
  });

  it('repairs a history that tore again while it was being repaired', async () => {
    // The repair is idempotent: a history that was cut twice is cut back to its
    // last whole line, and the append that follows is whole.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    try {
      await saveWorkflow(aRecord(id));
      await appendEvent(id, { at: '2026-01-01T00:00:00.000Z', state: 'created', detail: 'one' });
      const file = path.join(home, 'workflows', id, 'events.jsonl');
      const whole = await readFile(file, 'utf-8');
      // A torn line, then another torn line after it.
      await writeFile(file, `${whole}{"at":"x","sta${whole}{"at":"y","det`, 'utf-8');

      await appendEvent(id, {
        at: '2026-01-01T00:00:02.000Z',
        state: 'completed',
        detail: 'two',
      });

      const events = await readEvents(id);
      expect(events.map((event) => event.detail)).toEqual(['one', 'two']);
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
  });

  it('repairs a torn history of a large journal without reading it whole', async () => {
    // The repair finds the last newline from the end: it must not read the
    // whole history, or the cost of every append grows with the journal.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    const file = path.join(home, 'workflows', id, 'events.jsonl');
    // The store of the workflow is there before the probe of the handle.
    await mkdir(path.dirname(file), { recursive: true });
    // One event, then a large whole journal, then a torn tail.
    const event = JSON.stringify({
      at: '2026-01-01T00:00:00.000Z',
      state: 'created',
      detail: 'the first event',
    });
    const filler = `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', state: 'created', detail: 'x'.repeat(200) })}\n`;
    const big = filler.repeat(5000); // ~1 MB
    let bytesRead = 0;
    // The real method is kept and called with the handle as its receiver: the
    // spy only counts what the repair really reads. `FileHandle` is not a
    // runtime value of fs/promises, so the prototype comes from a throwaway
    // handle of another file.
    const probe = await open(path.join(home, 'probe'), 'w');
    const handlePrototype = Object.getPrototypeOf(probe) as { read: unknown };
    const realRead = handlePrototype.read as (
      this: unknown,
      ...inner: unknown[]
    ) => Promise<{ bytesRead: number }>;
    await probe.close();
    const spy = vi
      .spyOn(handlePrototype as { read: (...args: never[]) => Promise<never> }, 'read')
      .mockImplementation(async function (this: unknown, ...args: unknown[]) {
        const result = await realRead.apply(this, args);
        bytesRead += result?.bytesRead ?? 0;
        return result as never;
      });
    let events: Awaited<ReturnType<typeof readEvents>> = [];
    try {
      await saveWorkflow(aRecord(id));
      await writeFile(file, `${event}\n${big}{"at":"2026-01-01T00:00:01.000Z","sta`, 'utf-8');
      await appendEvent(id, {
        at: '2026-01-01T00:00:02.000Z',
        state: 'completed',
        detail: 'the second event',
      });
      events = await readEvents(id);
    } finally {
      spy.mockRestore();
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
    // The repair read a block of the tail through read(), not the megabyte of
    // the journal: a repair that loaded the whole file would count nothing (it
    // uses readFile) or count everything.
    expect(bytesRead).toBeGreaterThan(0);
    expect(bytesRead).toBeLessThan(big.length / 2);
    expect(events[0]?.detail).toBe('the first event');
    expect(events[events.length - 1]?.detail).toBe('the second event');
  });

  it('refuses the controls that the runtime does not offer instead of emulating them', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));

    for (const control of ['steer', 'pause']) {
      const res = await runCli(
        ['workflow', control, 'issue-59-20260101000000-abcd1234', '--anything'],
        { TEN_X_CHAT_HOME: home },
      );
      expect(res.code).toBe(1);
      expect(res.output).toContain('is not supported');
    }
  });

  it('reports a workflow that is not there', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));

    const res = await runCli(['workflow', 'status', 'issue-59-nothing'], {
      TEN_X_CHAT_HOME: home,
    });

    expect(res.code).toBe(1);
    expect(res.output).toContain('Workflow not found');
  });

  it('shows the state and the report of a workflow', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow(aRecord('issue-59-20260101000000-abcd1234'));
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const status = await runCli(['workflow', 'status', 'issue-59-20260101000000-abcd1234'], {
      TEN_X_CHAT_HOME: home,
    });
    const report = await runCli(['workflow', 'report', 'issue-59-20260101000000-abcd1234'], {
      TEN_X_CHAT_HOME: home,
    });

    expect(status.code).toBe(0);
    expect(status.stdout).toContain('issue-59-20260101000000-abcd1234: completed');
    expect(status.stdout).toContain('The issue of the workflow');
    expect(report.code).toBe(0);
    expect(report.stdout).toContain('# Development workflow — issue #59');
    expect(report.stdout).toContain('/wt/issue-59');
  });

  it('refuses an Issue that is not a number', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));

    const res = await runCli(['workflow', 'start', '--issue', 'fifty-nine'], {
      TEN_X_CHAT_HOME: home,
    });

    expect(res.code).toBe(1);
    expect(res.output).toContain('Invalid --issue value');
  });

  it('refuses a limit of the iterations and a wait that are not numbers', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));

    // A zero, a negative number and a word are not a limit: the iteration
    // bound is the gate that turns a loop into a `blocked` workflow, and a
    // negative one would approve nothing.
    for (const value of ['0', '-1', 'three']) {
      const limit = await runCli(
        ['workflow', 'start', '--issue', '59', '--max-iterations', value],
        { TEN_X_CHAT_HOME: home },
      );
      expect(limit.code).toBe(1);
      expect(limit.output).toContain('Invalid --max-iterations value');

      const wait = await runCli(['workflow', 'start', '--issue', '59', '--wait', value], {
        TEN_X_CHAT_HOME: home,
      });
      expect(wait.code).toBe(1);
      expect(wait.output).toContain('Invalid --wait value');
    }
    // The test starts the command line six times: it needs more than the
    // usual budget of a test that runs one process.
  }, 30_000);

  it('stops a workflow that waits for its agent', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      const record = aRecord('issue-59-20260101000000-abcd1234');
      await saveWorkflow({ ...record, state: 'implementation-running' });

      const res = await runCli(['workflow', 'stop', 'issue-59-20260101000000-abcd1234'], {
        TEN_X_CHAT_HOME: home,
      });

      expect(res.code).toBe(0);
      expect(res.stdout).toContain('issue-59-20260101000000-abcd1234: cancelled');
      // The state of the workflow is written down.
      const stored = await loadWorkflow('issue-59-20260101000000-abcd1234');
      expect(stored.state).toBe('cancelled');
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
  });

  it('exits with a failure when the stop leaves the workflow blocked', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      // A workflow that is over does not move — and a stop of it is not a
      // cancellation of it.
      await saveWorkflow({
        ...aRecord('issue-59-20260101000000-abcd1234'),
        state: 'blocked',
        blocked: 'the review did not pass',
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const res = await runCli(['workflow', 'stop', 'issue-59-20260101000000-abcd1234'], {
      TEN_X_CHAT_HOME: home,
    });

    // A blocked workflow is not a clean exit: the same rule the start and the
    // resume follow.
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('issue-59-20260101000000-abcd1234: blocked');
  });

  it('never changes the state of a workflow when it is asked about it', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow(aRecord('issue-59-20260101000000-abcd1234'));
      await appendEvent('issue-59-20260101000000-abcd1234', {
        at: '2026-01-01T00:00:00.000Z',
        state: 'completed',
        detail: 'the workflow was started',
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
    const dir = path.join(home, 'workflows', 'issue-59-20260101000000-abcd1234');
    const record = path.join(dir, 'workflow.json');
    const before = await readFile(record, 'utf-8');
    const events = path.join(dir, 'events.jsonl');
    const historyBefore = await readFile(events, 'utf-8');

    const res = await runCli(['workflow', 'status', 'issue-59-20260101000000-abcd1234'], {
      TEN_X_CHAT_HOME: home,
    });

    expect(res.code).toBe(0);
    // The status of a workflow is a read: the record and the history of the
    // workflow are the evidence of it, and they do not move.
    expect(await readFile(record, 'utf-8')).toBe(before);
    expect(await readFile(events, 'utf-8')).toBe(historyBefore);
  });

  it('reports that a workflow cannot be continued', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));

    const res = await runCli(['workflow', 'resume', 'issue-59-nothing'], {
      TEN_X_CHAT_HOME: home,
    });

    expect(res.code).toBe(1);
    expect(res.output).toContain('Workflow not found');
  });

  it('refuses to start a workflow of a checkout that is not a repository', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const cwd = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-cwd-'));

    const res = await runCli(
      ['workflow', 'start', '--issue', '59'],
      {
        TEN_X_CHAT_HOME: home,
      },
      undefined,
      { cwd },
    );

    expect(res.code).toBe(1);
    expect(res.output).toContain('no origin remote');
  });

  it('resumes a workflow with the backend and the model it was started with', () => {
    // The backend of the record is the backend of the review — the next
    // iteration is judged by the same one.
    expect(resumeBackendOf({ backendName: 'chatgpt-use', model: 'gpt-5' }, {})).toEqual({
      backend: 'chatgpt-use',
      model: 'gpt-5',
    });
    // The command line wins: the user may change the model on purpose.
    expect(resumeBackendOf({ backendName: 'chatgpt-use' }, { backend: 'chatgpt-use' })).toEqual({
      backend: 'chatgpt-use',
    });
    expect(resumeBackendOf({ backendName: 'chatgpt-use' }, { model: 'gpt-4' })).toEqual({
      backend: 'chatgpt-use',
      model: 'gpt-4',
    });
    // A backend that is not there is a refusal and not a silent fallback.
    expect(() => resumeBackendOf({ backendName: 'not-a-backend' }, {})).toThrow(/not available/);
  });

  it('exits with a failure when the workflow it continues is blocked', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow({
        ...aRecord('issue-59-20260101000000-abcd1234'),
        state: 'blocked',
        blocked: 'the review did not pass',
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const res = await runCli(['workflow', 'resume', 'issue-59-20260101000000-abcd1234'], {
      TEN_X_CHAT_HOME: home,
    });

    // A blocked workflow is not a clean exit: the change was not judged.
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('issue-59-20260101000000-abcd1234: blocked');
  });

  it('exits cleanly when the workflow waits for its agent', () => {
    // A workflow that waits for its agent continues with a `resume`, and a
    // workflow that was stopped on purpose is the will of the user.
    expect(exitCodeOf('implementation-running')).toBe(0);
    expect(exitCodeOf('cancelled')).toBe(0);
    expect(exitCodeOf('completed')).toBe(0);
    // A blocked workflow is not a clean exit: the change was not judged.
    expect(exitCodeOf('blocked')).toBe(1);
  });

  it('resumes a workflow with the backend of the record when it has no name', () => {
    // The label of the record is the backend it was started with: a record
    // that has no name is continued with it.
    expect(resumeBackendOf({ backend: 'chatgpt-use' }, {})).toEqual({ backend: 'chatgpt-use' });
    // A backend that is not there is a refusal and not a silent fallback.
    expect(() => resumeBackendOf({ backend: 'not-a-backend' }, {})).toThrow(/not available/);
  });

  it('translates the options of the command line into the options of the workflow', () => {
    expect(
      startOptionsOf({
        issue: 59,
        backend: 'chatgpt-use',
        model: 'gpt-5',
        maxIterations: 5,
        base: 'main',
        wait: 30_000,
      }),
    ).toEqual({
      issue: 59,
      backendName: 'chatgpt-use',
      model: 'gpt-5',
      maxIterations: 5,
      baseRef: 'main',
      waitTimeoutMs: 30_000,
    });
    // What is not named stays unnamed — the workflow has its own defaults.
    expect(startOptionsOf({ issue: 59, backend: 'chatgpt-use' })).toEqual({
      issue: 59,
      backendName: 'chatgpt-use',
    });
  });

  it('keeps the option of the agent that named a dispatcher of Orca', () => {
    // The option is old, and a script that passes one must not break: the
    // old names are aliases of the runtime that is there.
    expect(agentOptionOf(undefined)).toEqual({});
    expect(agentOptionOf('deepagents')).toEqual({ agent: 'deepagents' });
    expect(agentOptionOf('codex')).toEqual({ agent: 'deepagents', legacy: 'codex' });
    // A name that is not the runtime is refused with the name of the runtime
    // that is there: an arbitrary value is never taken silently.
    expect(() => agentOptionOf('gpt')).toThrow(/deepagents/);
    expect(() => agentOptionOf('')).toThrow(/missing/);
  });

  it('refuses a name of the agent that is not the runtime of the workflow', async () => {
    // The option is not removed, and a name that is not the runtime is a
    // refusal that names the runtime — not an unknown option that breaks the
    // script before it says anything.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));

    const res = await runCli(['workflow', 'start', '--issue', '59', '--agent', 'gpt'], {
      TEN_X_CHAT_HOME: home,
    });

    expect(res.code).toBe(1);
    expect(res.output).toContain("The agent 'gpt' is gone");
    expect(res.output).toContain('deepagents');
  });

  it('continues a workflow that has ended', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow(aRecord('issue-59-20260101000000-abcd1234'));
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const res = await runCli(['workflow', 'resume', 'issue-59-20260101000000-abcd1234'], {
      TEN_X_CHAT_HOME: home,
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain('issue-59-20260101000000-abcd1234: completed');
  });

  it('refuses to continue a workflow whose backend is not there', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow({
        ...aRecord('issue-59-20260101000000-abcd1234'),
        backendName: 'not-a-backend',
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const res = await runCli(['workflow', 'resume', 'issue-59-20260101000000-abcd1234'], {
      TEN_X_CHAT_HOME: home,
    });

    expect(res.code).toBe(1);
    expect(res.output).toContain('not available');
  });

  it('starts the workflow of an Issue through the command line', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const bin = path.join(home, 'bin');
    const checkout = path.join(home, 'checkout');
    const workspace = path.join(home, 'workspace');
    await mkdir(bin, { recursive: true });
    await mkdir(checkout, { recursive: true });

    // A checkout of the repository: the worktree of the Issue is a worktree
    // of its git, and there is no other registry of the worktrees.
    await exec('git', ['init', '-b', 'main', checkout]);
    await exec('git', ['-C', checkout, 'commit', '--allow-empty', '-m', 'the first commit'], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
    await exec('git', [
      '-C',
      checkout,
      'remote',
      'add',
      'origin',
      'https://github.com/gazon1/10x-chat.git',
    ]);

    // The `gh` CLI of the test — it answers with the Issue of the workflow.
    await writeFile(
      path.join(bin, 'gh'),
      `#!/bin/sh
case "$1 $2" in
"auth status") exit 0;;
"issue view") cat "${path.join(home, 'issue.json')}";;
esac
`,
      'utf-8',
    );
    await chmod(path.join(bin, 'gh'), 0o755);
    await writeFile(
      path.join(home, 'issue.json'),
      JSON.stringify({
        number: 59,
        url: 'https://github.com/gazon1/10x-chat/issues/59',
        title: 'The issue of the workflow',
        body: 'The body of the issue.',
      }),
      'utf-8',
    );

    const res = await runCli(
      ['workflow', 'start', '--issue', '59', '--base', 'main', '--wait', '200'],
      {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_WORKSPACE: workspace,
        PATH: `${bin}:${process.env.PATH ?? ''}`,
      },
      undefined,
      { cwd: checkout },
    );

    // The workflow read the Issue and created the worktree of the Issue, and
    // then it could not start the agent: this machine has no model of the
    // agent, and the workflow says so instead of claiming that it worked.
    expect(res.code).toBe(1);
    expect(res.output).toContain('The model of the coding agent is not named');

    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      const [id] = await listWorkflows();
      const stored = await loadWorkflow(id);
      expect(stored.state).toBe('blocked');
      expect(stored.worktree?.branch).toBe(`10x-chat/${id}`);
      // The worktree lives under the root of the worktrees and it is named
      // after the workflow that owns it.
      expect(stored.worktree?.path).toBe(path.join(workspace, id));
      // The git of the checkout owns it: it is a worktree of the repository.
      const { stdout } = await exec('git', ['-C', checkout, 'worktree', 'list', '--porcelain']);
      expect(stdout).toContain(stored.worktree?.path);
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
  });

  it('continues an interrupted workflow through the command line', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const bin = path.join(home, 'bin');
    const checkout = path.join(home, 'checkout');
    const workspace = path.join(home, 'workspace');
    await mkdir(bin, { recursive: true });
    await mkdir(checkout, { recursive: true });

    // The checkout of the repository and the worktree of the branch of the
    // Issue: the workflow of an interrupted run continues in it, and the git
    // of the checkout has to say that it is its own.
    await exec('git', ['init', '-b', 'main', checkout]);
    await exec('git', ['-C', checkout, 'commit', '--allow-empty', '-m', 'the first commit'], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
    await exec('git', [
      '-C',
      checkout,
      'remote',
      'add',
      'origin',
      'https://github.com/gazon1/10x-chat.git',
    ]);
    const id = 'issue-59-20260101000000-abcd1234';
    const worktree = path.join(workspace, id);
    await exec('git', [
      '-C',
      checkout,
      'worktree',
      'add',
      '-b',
      `10x-chat/${id}`,
      worktree,
      'main',
    ]);
    const { stdout } = await exec('git', ['-C', worktree, 'rev-parse', 'HEAD']);
    const sha = stdout.trim();

    // The `gh` CLI of the test — it answers with the Issue of the workflow.
    await writeFile(
      path.join(bin, 'gh'),
      `#!/bin/sh
case "$1 $2" in
"auth status") exit 0;;
"issue view") cat "${path.join(home, 'issue.json')}";;
esac
`,
      'utf-8',
    );
    await chmod(path.join(bin, 'gh'), 0o755);
    await writeFile(
      path.join(home, 'issue.json'),
      JSON.stringify({
        number: 59,
        url: 'https://github.com/gazon1/10x-chat/issues/59',
        title: 'The issue of the workflow',
        body: 'The body of the issue.',
      }),
      'utf-8',
    );

    // The record of the interrupted run: the agent works and the workflow
    // waits for it.
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow({
        ...aRecord(id),
        state: 'implementation-running',
        backendName: 'chatgpt-use',
        model: 'gpt-5',
        issue: {
          ...aRecord(id).issue,
          hash: hashRequirements('The issue of the workflow', 'The body of the issue.'),
        },
        worktree: {
          path: worktree,
          branch: `10x-chat/${id}`,
          baseRef: 'main',
          baseSha: sha,
        },
        iterations: [{ index: 1, startedAt: '2026-01-01T00:00:00.000Z', baseSha: sha }],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'intent',
          },
        ],
      });

      const res = await runCli(
        ['workflow', 'resume', id, '--wait', '200'],
        {
          TEN_X_CHAT_HOME: home,
          TEN_X_CHAT_WORKSPACE: workspace,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
        },
        undefined,
        { cwd: checkout },
      );

      // The workflow of the interrupted run proves that the worktree is its
      // own and asks the agent for the turn again — and there is no model of
      // the agent on this machine.
      expect(res.code).toBe(1);
      expect(res.output).toContain('The model of the coding agent is not named');
      const stored = await loadWorkflow(id);
      expect(stored.state).toBe('blocked');
      // The turn was asked again with the same identity: it never reached the
      // model, and nothing of it ran.
      expect(stored.iterations[0]?.invocationId).toBe(`${id}-i1`);
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
  });

  it('continues a workflow blocked for its thread only with --new-thread', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const bin = path.join(home, 'bin');
    const checkout = path.join(home, 'checkout');
    const workspace = path.join(home, 'workspace');
    await mkdir(bin, { recursive: true });
    await mkdir(checkout, { recursive: true });
    await exec('git', ['init', '-b', 'main', checkout]);
    await exec('git', ['-C', checkout, 'commit', '--allow-empty', '-m', 'the first commit'], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
    await exec('git', [
      '-C',
      checkout,
      'remote',
      'add',
      'origin',
      'https://github.com/gazon1/10x-chat.git',
    ]);
    const id = 'issue-59-20260101000000-abcd1234';
    const worktree = path.join(workspace, id);
    await exec('git', [
      '-C',
      checkout,
      'worktree',
      'add',
      '-b',
      `10x-chat/${id}`,
      worktree,
      'main',
    ]);
    const { stdout } = await exec('git', ['-C', worktree, 'rev-parse', 'HEAD']);
    const sha = stdout.trim();

    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      // The record of a workflow that was blocked because a turn may have run
      // while its thread was missing.
      await saveWorkflow({
        ...aRecord(id),
        state: 'blocked',
        blockedStep: 'thread',
        blocked: 'The workflow has no thread of the agent, but its ledger holds a turn.',
        issue: {
          ...aRecord(id).issue,
          hash: hashRequirements('The issue of the workflow', 'The body of the issue.'),
        },
        worktree: { path: worktree, branch: `10x-chat/${id}`, baseRef: 'main', baseSha: sha },
        iterations: [{ index: 1, startedAt: '2026-01-01T00:00:00.000Z', baseSha: sha }],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'started',
          },
        ],
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const env = {
      TEN_X_CHAT_HOME: home,
      TEN_X_CHAT_WORKSPACE: workspace,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    };
    // Without the flag the block stays: the workflow is not continued.
    const refused = await runCli(['workflow', 'resume', id, '--wait', '200'], env, undefined, {
      cwd: checkout,
    });
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain(`${id}: blocked`);

    // With the flag the block of the thread is lifted and the workflow
    // continues: it reaches the next check, the scope of the turn that may have
    // run and that nobody can confirm on this machine, and blocks there with
    // THAT reason instead of the missing thread.
    const continued = await runCli(
      ['workflow', 'resume', id, '--new-thread', '--wait', '200'],
      env,
      undefined,
      { cwd: checkout },
    );
    expect(continued.code).toBe(1);
    expect(continued.output).not.toMatch(/no thread of the agent/);
    expect(continued.output).toMatch(/may still be running and wrote no scope down/);

    // The flag does not lift another block: a workflow blocked at the review
    // stays blocked.
    const originalHome = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow({
        ...(await loadWorkflow(id)),
        state: 'blocked',
        blocked: 'the review did not pass',
        blockedStep: 'review',
      });
    } finally {
      if (originalHome === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = originalHome;
    }
    const other = await runCli(
      ['workflow', 'resume', id, '--new-thread', '--wait', '200'],
      env,
      undefined,
      {
        cwd: checkout,
      },
    );
    expect(other.code).toBe(1);
    expect(other.stdout).toContain(`${id}: blocked`);
  }, 60_000);

  it('removes a worktree when the user asks for it', async () => {
    // The workflow never removes a worktree on its own accord — the removal
    // is a request of a human, and the command of the worktree does it.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const checkout = path.join(home, 'checkout');
    await mkdir(checkout, { recursive: true });
    await exec('git', ['init', '-b', 'main', checkout]);
    await exec('git', ['-C', checkout, 'commit', '--allow-empty', '-m', 'the first commit'], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
    const worktree = path.join(home, 'the-worktree');
    await exec('git', ['-C', checkout, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree]);

    const res = await runCli(
      ['workflow', 'worktree', 'remove', worktree],
      { TEN_X_CHAT_HOME: home },
      undefined,
      {
        cwd: checkout,
      },
    );

    expect(res.code).toBe(0);
    expect(res.stdout).toContain('was removed');
    expect(existsSync(worktree)).toBe(false);
    // The git does not hold the worktree any more.
    const { stdout } = await exec('git', ['-C', checkout, 'worktree', 'list', '--porcelain']);
    expect(stdout).not.toContain(worktree);
  });

  it('leaves a worktree that holds something as it is', async () => {
    // The removal of a worktree is the removal of a directory: the work of
    // the developer is never taken with it, and the command says where the
    // files are kept instead of deleting them.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const checkout = path.join(home, 'checkout');
    await mkdir(checkout, { recursive: true });
    await exec('git', ['init', '-b', 'main', checkout]);
    await exec('git', ['-C', checkout, 'commit', '--allow-empty', '-m', 'the first commit'], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
    const worktree = path.join(home, 'the-worktree');
    await exec('git', ['-C', checkout, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree]);
    await writeFile(path.join(worktree, 'notes.md'), 'the notes of the developer\n', 'utf-8');

    const res = await runCli(
      ['workflow', 'worktree', 'remove', worktree],
      { TEN_X_CHAT_HOME: home },
      undefined,
      {
        cwd: checkout,
      },
    );

    expect(res.code).toBe(1);
    expect(res.output).toContain('holds something that a removal would take with it');
    // The work of the developer is still there.
    expect(existsSync(path.join(worktree, 'notes.md'))).toBe(true);
  });

  it('does not remove the worktree of a workflow that works in it', async () => {
    // The tree of an agent is clean between the commands of the model: a
    // clean tree is not a proof that the agent is stopped. The worktree of a
    // workflow is removed only when the workflow is over.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const checkout = path.join(home, 'checkout');
    await mkdir(checkout, { recursive: true });
    await exec('git', ['init', '-b', 'main', checkout]);
    await exec('git', ['-C', checkout, 'commit', '--allow-empty', '-m', 'the first commit'], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
    const worktree = path.join(home, 'the-worktree');
    await exec('git', ['-C', checkout, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree]);
    const id = 'issue-59-20260101000000-abcd1234';
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow({
        ...aRecord(id),
        state: 'implementation-running',
        worktree: {
          path: worktree,
          branch: 'the-branch',
          baseRef: 'main',
          baseSha: 'base-sha',
        },
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const res = await runCli(
      ['workflow', 'worktree', 'remove', worktree],
      { TEN_X_CHAT_HOME: home },
      undefined,
      { cwd: checkout },
    );

    expect(res.code).toBe(1);
    expect(res.output).toContain('is not over');
    // The worktree of the workflow is where it is — the files and the
    // registration of the git are untouched.
    expect(existsSync(worktree)).toBe(true);
    const { stdout } = await exec('git', ['-C', checkout, 'worktree', 'list', '--porcelain']);
    expect(stdout).toContain(worktree);
  });

  it('does not remove the worktree of a blocked workflow whose agent is not confirmed', async () => {
    // A blocked workflow is not a proof that its agent is stopped: the scope
    // of the run of the agent is asked, and a scope that nobody can confirm
    // is a refusal.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const checkout = path.join(home, 'checkout');
    await mkdir(checkout, { recursive: true });
    await exec('git', ['init', '-b', 'main', checkout]);
    await exec('git', ['-C', checkout, 'commit', '--allow-empty', '-m', 'the first commit'], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
    const worktree = path.join(home, 'the-worktree');
    await exec('git', ['-C', checkout, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree]);
    const id = 'issue-59-20260101000000-abcd1234';
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    try {
      await saveWorkflow({
        ...aRecord(id),
        state: 'blocked',
        worktree: {
          path: worktree,
          branch: 'the-branch',
          baseRef: 'main',
          baseSha: 'base-sha',
        },
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'started',
            scopes: ['scope-of-the-blocked-turn'],
          },
        ],
      });
    } finally {
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }

    const res = await runCli(
      ['workflow', 'worktree', 'remove', worktree],
      { TEN_X_CHAT_HOME: home },
      undefined,
      { cwd: checkout },
    );

    expect(res.code).toBe(1);
    expect(res.output).toContain('is not removed');
    expect(existsSync(worktree)).toBe(true);
    const { stdout } = await exec('git', ['-C', checkout, 'worktree', 'list', '--porcelain']);
    expect(stdout).toContain(worktree);
  });
});
