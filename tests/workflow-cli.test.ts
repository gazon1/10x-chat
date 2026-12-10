import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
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
  saveWorkflow,
  writeEventCount,
} from '../src/workflow/store.js';
import type { WorkflowRecord } from '../src/workflow/types.js';
import { runCli } from './e2e/helpers.js';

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

  it('does not end a follow of an empty history on the terminal state alone', async () => {
    // The record of the state and the event of it are two writes: a follow that
    // ends on the terminal state alone would miss the event that follows it.
    // It waits instead, and a Ctrl+C is the way out when nothing comes.
    const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-cli-'));
    const original = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
    const id = 'issue-59-20260101000000-abcd1234';
    const printed: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      printed.push(String(line));
    });
    const controller = new AbortController();
    try {
      // The workflow is over, and its history is empty.
      await saveWorkflow(aRecord(id));
      const follow = followEvents(id, { json: true, pollMs: 10, signal: controller.signal });
      // Many polls see the terminal state and no event, and the follow is
      // still waiting.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(follow).toBeInstanceOf(Promise);
      let ended = false;
      void follow.then(() => {
        ended = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(ended).toBe(false);
      controller.abort();
      await follow;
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

  it('does not end a non-empty follow before the last event the count names', async () => {
    // The crash window: the terminal state is on the disk and the event of it
    // is not. Two quiet polls are not a proof of completeness, but the count
    // is: the follow waits until the history holds every event it names.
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
      // The terminal state is written, and the event of it is not: the count
      // already names it, as a writer that reserved it would. The follow
      // cannot end here, so the append below always lands while it waits.
      await writeEventCount(id, 2);
      const follow = followEvents(id, { json: true, pollMs: 1 });
      setTimeout(() => {
        void appendEvent(id, {
          at: '2026-01-01T00:01:00.000Z',
          state: 'completed',
          detail: 'the review approved the change',
        });
      }, 100);
      await follow;
    } finally {
      log.mockRestore();
      if (original === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = original;
    }
    expect(printed.join('\n')).toContain('the review approved the change');
  }, 20_000);

  it('ends a follow of a terminal workflow as soon as the history is complete', async () => {
    // The guaranteed completion: a terminal workflow whose count covers its
    // history ends the follow instead of waiting for ever.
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
