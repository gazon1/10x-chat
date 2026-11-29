import { createHash } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHATGPT_CANCEL_TIMEOUT_MS,
  CHATGPT_STATUS_TIMEOUT_MS,
  CHATGPT_USE_BACKEND_NAME,
  createChatgptUseBackend,
  nodeProcessRunner,
  type ProcessResult,
  type ProcessRunner,
  readChatgptUseProjects,
  resolveChatgptProject,
} from '../src/backend/chatgpt-use.js';
import { createRequestQueue, resetSharedRequestQueues } from '../src/backend/queue.js';
import { providerOfBackend } from '../src/backend/registry.js';

interface Call {
  command: string;
  args: string[];
  timeoutMs?: number;
  input?: string;
}

/** A runner that answers with canned envelopes and records the calls. */
function fakeRunner(answers: (ProcessResult | Error)[]): { runner: ProcessRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: ProcessRunner = {
    run: async (command, args, options) => {
      calls.push({ command, args, timeoutMs: options?.timeoutMs, input: options?.input });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer ?? { code: 0, stdout: '', stderr: '', timedOut: false };
    },
  };
  return { runner, calls };
}

/** The envelope of a completed answer. */
function completed(text: string, requestId = 'req-1'): string {
  return JSON.stringify({
    status: 'completed',
    request_id: requestId,
    conversation_id: 'conv-1',
    result: { text },
  });
}

/** The envelope of a failure. */
function failed(kind: string, submitted: string, message = 'boom'): string {
  return JSON.stringify({
    status: kind,
    request_id: 'req-1',
    error: { kind, message, submitted },
  });
}

const request = {
  requestId: 'req-1',
  prompt: 'hello',
};

describe('the ChatGPT backend of chatgpt-use', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });
  it('parses a completed answer', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.text).toBe('the answer');
    expect(outcome.value.conversationId).toBe('conv-1');
    expect(outcome.value.submission).toBe('submitted');
    expect(outcome.value.truncated).toBe(false);
    expect(outcome.value.requestId).toBe('req-1');
    // The CLI is called without a shell: the prompt is a plain argument.
    expect(calls[0]?.command).toBe('chatgpt-use');
    expect(calls[0]?.args).toContain('--json');
    expect(calls[0]?.args).toContain('req-1');
    expect(calls[0]?.args.at(-1)).toBe('hello');
  });

  it('maps a busy answer to a busy failure', async () => {
    const { runner } = fakeRunner([
      { code: 7, stdout: failed('busy', 'no'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('busy');
    expect(outcome.failure.submission).toBe('not_submitted');
  });

  it('maps an unavailable answer to an unavailable failure', async () => {
    const { runner } = fakeRunner([
      { code: 1, stdout: failed('login_required', 'no'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('unavailable');
    expect(outcome.failure.submission).toBe('not_submitted');
  });

  it('maps an interrupted answer to a timeout failure', async () => {
    const { runner } = fakeRunner([
      { code: 5, stdout: failed('incomplete', 'yes'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('timeout');
    expect(outcome.failure.submission).toBe('submitted');
  });

  it('never sends a request twice when the CLI reports a duplicate', async () => {
    const { runner, calls } = fakeRunner([
      { code: 9, stdout: failed('duplicate_request', 'yes'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
    expect(calls).toHaveLength(1);
  });

  it('surfaces an unknown submission state and does not retry it', async () => {
    const { runner, calls } = fakeRunner([
      { code: 1, stdout: failed('submit_unknown', 'unknown'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('unknown_submission');
    expect(outcome.failure.submission).toBe('unknown');
    expect(calls).toHaveLength(1);
  });

  it('rejects an answer that is not an envelope', async () => {
    const { runner } = fakeRunner([
      { code: 0, stdout: 'not json', stderr: 'it broke', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('rejects an envelope without a status and without an error', async () => {
    const { runner } = fakeRunner([
      { code: 0, stdout: JSON.stringify({ request_id: 'req-1' }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('rejects a completed answer without a text', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ status: 'completed', request_id: 'req-1', result: {} }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('rejects the answer of another request', async () => {
    const { runner } = fakeRunner([
      { code: 0, stdout: completed('the answer', 'other-request'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('reports a CLI that cannot be started as unavailable', async () => {
    const { runner } = fakeRunner([new Error('spawn chatgpt-use ENOENT')]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('unavailable');
    expect(outcome.failure.submission).toBe('not_submitted');
  });

  it('sends the attachments as context and the images as images', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.ask({
      ...request,
      attachments: ['/tmp/notes.md', '/tmp/shot.png'],
      model: 'Pro',
      timeoutMs: 90_000,
    });

    const args = calls[0]?.args ?? [];
    expect(args).toContain('--file');
    expect(args).toContain('/tmp/notes.md');
    expect(args).toContain('--image');
    expect(args).toContain('/tmp/shot.png');
    // The level of the composer, not the name of the model of the browser.
    expect(args[args.indexOf('--model') + 1]).toBe('pro');
    expect(args[args.indexOf('--timeout') + 1]).toBe('90');
  });

  it('resumes a request without sending the prompt again', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the rest'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.resume(request);

    expect(outcome.ok).toBe(true);
    expect(calls[0]?.args[0]).toBe('resume');
    expect(calls[0]?.args).toContain('req-1');
    expect(calls[0]?.args).not.toContain('hello');
  });

  it('never waits for the window of ChatGPT', async () => {
    // The concurrency of ChatGPT is 1 for the account: another process must
    // be refused at once, never queued behind the first one. The flag is the
    // only proof of the policy — the CLI refuses with a `busy` failure.
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
      { code: 0, stdout: completed('the rest'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.ask(request);
    await backend.resume(request);

    for (const call of calls) {
      expect(call.args).toContain('--busy');
      expect(call.args[call.args.indexOf('--busy') + 1]).toBe('fail');
    }
  });

  it('does not pass --project when chatgptProject is unconfigured', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(true);
    expect(calls[0]?.args ?? []).not.toContain('--project');
  });

  it('passes --project for a configured project', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-projects-'));
    const projectsPath = path.join(dir, 'projects.json');
    await writeFile(
      projectsPath,
      JSON.stringify({ 'chatgpt-use': 'g-p-6afee1f89d048191922c5b25247b5a95' }),
      'utf8',
    );
    const { runner, calls } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { text: 'ok' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, projectsPath });

    const outcome = await backend.ask({ ...request, chatgptProject: 'chatgpt-use' });

    expect(outcome.ok).toBe(true);
    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--project') + 1]).toBe('chatgpt-use');
  });

  it('fails explicitly and does not run the CLI when the configured project is unresolved', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-projects-'));
    const projectsPath = path.join(dir, 'projects.json');
    await writeFile(
      projectsPath,
      JSON.stringify({ 'chatgpt-use': 'g-p-6afee1f89d048191922c5b25247b5a95' }),
      'utf8',
    );
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, projectsPath });

    const outcome = await backend.ask({ ...request, chatgptProject: 'typo-project' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(outcome.failure.message).toContain('typo-project');
    expect(outcome.failure.message).toContain(projectsPath);
    expect(outcome.failure.message).toContain('would make chatgpt-use create a project');
    expect(calls).toHaveLength(0);
  });

  it('reads projects.json and resolves a configured project name', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-projects-'));
    const projectsPath = path.join(dir, 'projects.json');
    await writeFile(projectsPath, JSON.stringify({ 'chatgpt-use': 'g-p-1' }), 'utf8');

    await expect(readChatgptUseProjects(projectsPath)).resolves.toEqual({
      'chatgpt-use': 'g-p-1',
    });
    await expect(resolveChatgptProject('chatgpt-use', projectsPath)).resolves.toEqual({
      ok: true,
      value: { name: 'chatgpt-use', id: 'g-p-1' },
    });
  });

  it('reports the state of a request from its receipt', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          request_id: 'req-1',
          state: 'completed',
          submitted: 'yes',
          conversation_id: 'conv-1',
          outcome: 'completed',
          error: null,
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const state = await backend.status('req-1');

    expect(state.submission).toBe('submitted');
    expect(state.conversationId).toBe('conv-1');
    expect(state.cancelled).toBeUndefined();
  });

  it('reports a request without a receipt as not submitted', async () => {
    const { runner } = fakeRunner([
      {
        code: 1,
        stdout: '',
        stderr: 'error: no receipt for request "req-1"',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const state = await backend.status('req-1');

    expect(state.submission).toBe('not_submitted');
  });

  it('cancels a running request and leaves a finished one alone', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ status: 'cancelled', request_id: 'req-1', submitted: 'yes' }),
        stderr: '',
        timedOut: false,
      },
      {
        code: 0,
        stdout: JSON.stringify({ status: 'already_finished', request_id: 'req-1' }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const cancelled = await backend.cancel('req-1');
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) expect(cancelled.value.cancelled).toBe(true);

    const finished = await backend.cancel('req-1');
    expect(finished.ok).toBe(true);
    if (finished.ok) expect(finished.value.cancelled).toBe(false);
  });

  it('resumes a request in the session it was sent in', async () => {
    // The resume waits for the reply of the request on the server: it has to
    // look into the session of the request, not into the shared default one.
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the rest'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.resume({ ...request, chatgptSession: 'issue-127' });

    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--session') + 1]).toBe('issue-127');
  });

  it('cancels a request in the session it was sent in', async () => {
    // The cancel looks for the conversation of the request: without the
    // session it would stop the generation of the wrong browser session.
    const { runner, calls } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ status: 'cancelled', request_id: 'req-1', submitted: 'yes' }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.cancel('req-1', { ...request, chatgptSession: 'issue-127' });

    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--session') + 1]).toBe('issue-127');
  });

  it('runs one ask at a time', async () => {
    let running = 0;
    let peak = 0;
    const runner: ProcessRunner = {
      run: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return { code: 0, stdout: completed('ok'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner });

    await Promise.all([backend.ask(request), backend.ask({ ...request, requestId: 'req-2' })]);

    expect(peak).toBe(1);
  });

  it('serializes two backend instances that share the same configured session boundary', async () => {
    let active = 0;
    let maxActive = 0;
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const events: string[] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        const id = args[args.indexOf('--request-id') + 1] ?? 'req';
        active += 1;
        maxActive = Math.max(maxActive, active);
        events.push(`start:${id}`);
        if (id === 'req-1') await held;
        active -= 1;
        events.push(`end:${id}`);
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    // Same command/session boundary, different instances, same injected queue.
    const queue = createRequestQueue(1);
    const a = createChatgptUseBackend({ runner, queue, command: 'chatgpt-use' });
    const b = createChatgptUseBackend({ runner, queue, command: 'chatgpt-use' });

    const first = a.ask(request);
    const second = b.ask({ ...request, requestId: 'req-2' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(['start:req-1']);
    release?.();
    await Promise.all([first, second]);

    expect(maxActive).toBe(1);
    expect(events.indexOf('start:req-2')).toBeGreaterThan(events.indexOf('end:req-1'));
  });

  it('keeps the session and the answer of a request when two compete', async () => {
    // Two requests are submitted at the same time: the queue runs them one
    // after the other, every request keeps its own session, and the answer of
    // one request never becomes the answer of the other.
    const events: string[] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        const id = args[args.indexOf('--request-id') + 1] ?? 'req';
        const session = args[args.indexOf('--session') + 1] ?? 'none';
        const prompt = args.at(-1) ?? '';
        events.push(`start:${id}:${session}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push(`end:${id}:${session}`);
        // The CLI answers with the prompt it was given.
        return { code: 0, stdout: completed(prompt, id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner });

    const [first, second] = await Promise.all([
      backend.ask({
        requestId: 'req-1',
        prompt: 'marker-one',
        chatgptSession: 'session-one',
      }),
      backend.ask({
        requestId: 'req-2',
        prompt: 'marker-two',
        chatgptSession: 'session-two',
      }),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first.value.text).toBe('marker-one');
    expect(second.value.text).toBe('marker-two');
    expect(first.value.requestId).toBe('req-1');
    expect(second.value.requestId).toBe('req-2');
    // The first request is served before the second one, and every request
    // carries its own session.
    expect(events).toEqual([
      'start:req-1:session-one',
      'end:req-1:session-one',
      'start:req-2:session-two',
      'end:req-2:session-two',
    ]);
  });

  it('reports how long an ask waited for the queue', async () => {
    // The first process is held open by the test itself: no wall-clock sleep,
    // and the second ask provably waits behind it.
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        // The answer names the request it answers, the way the CLI does.
        const answer = { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
        if (id === 'req-1') await held;
        return answer;
      },
    };
    const backend = createChatgptUseBackend({ runner });

    const first = backend.ask(request);
    const second = backend.ask({ ...request, requestId: 'req-2' });
    // The second ask cannot start before the first one is released.
    release?.();
    const [one, two] = await Promise.all([first, second]);

    // The first ask found the queue empty; the second served a wait behind it
    // — and both say so, because only the queue knows when a request reached
    // the front. The wait is a measurement of the wall clock, so its size is
    // not asserted here: `withQueueWait` below is the arithmetic of it.
    expect(one.ok && one.value.queueWaitMs).toBe(0);
    expect(two.ok && typeof (two.ok ? two.value.queueWaitMs : undefined)).toBe('number');
    expect(two.ok && (two.value.queueWaitMs ?? -1)).toBeGreaterThanOrEqual(0);
  });

  it('builds the whole command line of a request', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.ask({
      requestId: 'req-1',
      prompt: '-a prompt that starts with a dash',
      model: 'Pro',
      attachments: ['/tmp/notes.md', '/tmp/shot.png'],
      timeoutMs: 90_000,
    });

    expect(calls[0]?.args).toEqual([
      'ask',
      '--json',
      '--request-id',
      'req-1',
      '--busy',
      'fail',
      '--no-stdin',
      '--model',
      'pro',
      '--timeout',
      '90',
      '--file',
      '/tmp/notes.md',
      '--image',
      '/tmp/shot.png',
      '--',
      '-a prompt that starts with a dash',
    ]);
    // The deadline of the CLI is the deadline of the chat, plus the backstop
    // for the parts around it.
    expect(calls[0]?.timeoutMs).toBe(150_000);
  });

  it('sends a prompt that does not fit into an argument through the stdin', async () => {
    // The kernel of Linux limits one argument of a process to 128 KiB and the
    // command line of Windows to 32 767 characters: a bigger prompt is refused
    // before the CLI sees it. The bundle of a review of a big change is bigger
    // than that.
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });
    const prompt = 'x'.repeat(200_000);

    const outcome = await backend.ask({ requestId: 'req-1', prompt });

    expect(outcome.ok).toBe(true);
    expect(calls[0]?.args).toContain('--stdin');
    expect(calls[0]?.args).not.toContain(prompt);
    expect(calls[0]?.input).toBe(prompt);
  });

  it('keeps a prompt that fits into an argument an argument', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });
    const prompt = 'x'.repeat(29_000);

    await backend.ask({ requestId: 'req-1', prompt });

    expect(calls[0]?.args).toContain('--no-stdin');
    expect(calls[0]?.args).toContain(prompt);
    expect(calls[0]?.input).toBeUndefined();
  });

  it('does not crash when the process dies before it reads the input', async () => {
    // The broken pipe of a process that died is an error of the stream: it
    // must not become an unhandled error of the run.
    const result = await nodeProcessRunner.run(process.execPath, ['-e', 'process.exit(0);'], {
      input: 'x'.repeat(1_000_000),
    });

    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(false);
  }, 15_000);

  it('gives two different requests two different receipts', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
      { code: 0, stdout: completed('ok', 'task_3Fa'), stderr: '', timedOut: false },
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.ask({ requestId: 'task/a', prompt: 'hello' });
    await backend.ask({ requestId: 'task?a', prompt: 'hello' });
    await backend.ask({ requestId: 'task_3Fa', prompt: 'hello' });

    const ids = calls.map((call) => call.args[call.args.indexOf('--request-id') + 1]);
    expect(new Set(ids).size).toBe(3);
  });

  it('rejects a completed answer without the id of the request', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ status: 'completed', result: { text: 'the answer' } }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('rejects a completed answer whose id is not a string', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ status: 'completed', request_id: 7, result: { text: 'ok' } }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('rejects the cancellation of another request', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ status: 'cancelled', request_id: 'other-request' }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.cancel('req-1');

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('rejects a cancellation without the id of the request', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ status: 'cancelled', submitted: 'yes' }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.cancel('req-1');

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('rejects the receipt of another request', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          request_id: 'other-request',
          state: 'completed',
          submitted: 'yes',
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const state = await backend.status('req-1');

    expect(state.submission).toBe('unknown');
  });

  it('reports a request the CLI never heard of as not submitted', async () => {
    const { runner } = fakeRunner([
      {
        code: 1,
        stdout: '',
        stderr: 'error: no receipt for request "req-1"',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.resume(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    // The request was never submitted: it is safe to send it again.
    expect(outcome.failure.submission).toBe('not_submitted');
  });

  it('gives an empty request id a receipt of its own', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.ask({ requestId: '', prompt: 'hello' });
    await backend.ask({ requestId: 'request', prompt: 'hello' });

    const ids = calls.map((call) => call.args[call.args.indexOf('--request-id') + 1]);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('reports a CLI that does not finish in time as an unknown submission', async () => {
    const { runner, calls } = fakeRunner([{ code: null, stdout: '', stderr: '', timedOut: true }]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('unknown_submission');
    expect(outcome.failure.submission).toBe('unknown');
    // The request may have reached ChatGPT: it is never sent again.
    expect(calls).toHaveLength(1);
  });

  it('maps an unknown kind of the CLI to an invalid output', async () => {
    const { runner } = fakeRunner([
      { code: 1, stdout: failed('something_new', 'yes'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('kills a process that ignores the termination', async () => {
    const started = Date.now();
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      { timeoutMs: 200 },
    );

    expect(result.timedOut).toBe(true);
    // The grace period is short: the run must not stay pending.
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);

  it('collects the output of a process and its exit code', async () => {
    const result = await nodeProcessRunner.run(process.execPath, [
      '-e',
      'process.stdout.write("out"); process.stderr.write("err"); process.exit(3);',
    ]);

    // The stdout of the CLI stays machine-readable: the diagnostics come
    // from the stderr.
    expect(result.stdout).toBe('out');
    expect(result.stderr).toBe('err');
    expect(result.code).toBe(3);
    expect(result.timedOut).toBe(false);
  });

  it('rejects inherited project names instead of resolving Object.prototype members', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-projects-'));
    const projectsPath = path.join(dir, 'projects.json');
    await writeFile(projectsPath, JSON.stringify({ 'chatgpt-use': 'g-p-1' }), 'utf8');

    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      const outcome = await resolveChatgptProject(name, projectsPath);
      expect(outcome.ok, name).toBe(false);
      if (outcome.ok) continue;
      expect(outcome.failure.kind).toBe('rejected');
      expect(outcome.failure.submission).toBe('not_submitted');
      expect(outcome.failure.message).toContain(name);
    }
  });

  it('rejects an unresolved configured project even when the name exists on Object.prototype', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-projects-'));
    const projectsPath = path.join(dir, 'projects.json');
    await writeFile(projectsPath, JSON.stringify({}), 'utf8');
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, projectsPath });

    const outcome = await backend.ask({ ...request, chatgptProject: 'constructor' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toHaveLength(0);
  });

  it('declares serial ChatGPT capacity at the backend boundary', () => {
    const backend = createChatgptUseBackend();
    expect(backend.capabilities.maxConcurrentRequests).toBe(1);
  });

  it('serializes concurrent callers and reports active slot diagnostics', async () => {
    let active = 0;
    let maxActive = 0;
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (id === 'req-1') await held;
        active -= 1;
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner });

    const first = backend.ask(request);
    const second = backend.ask({ ...request, requestId: 'req-2' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    release?.();
    const [one, two] = await Promise.all([first, second]);

    expect(maxActive).toBe(1);
    expect(one.ok && one.value.queueWaitMs).toBe(0);
    expect(one.ok && one.value.activeSlots).toBe(1);
    expect(two.ok && (two.value.queueWaitMs ?? -1)).toBeGreaterThanOrEqual(0);
    expect(two.ok && two.value.activeSlots).toBe(1);
  });

  it('cancels a queued request before it starts without submitting it', async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        calls.push(args);
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        if (id === 'req-1') await held;
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner });
    const controller = new AbortController();

    const first = backend.ask(request);
    const second = backend.ask({ ...request, requestId: 'req-2', signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    release?.();

    const [one, two] = await Promise.all([first, second]);
    expect(one.ok).toBe(true);
    expect(two.ok).toBe(false);
    if (two.ok) return;
    expect(two.failure.kind).toBe('cancelled');
    expect(two.failure.submission).toBe('not_submitted');
    expect(calls.some((args) => args.includes('req-2') && args[0] === 'ask')).toBe(false);
  });

  it('requests backend cancellation for an active aborted request and does not retry unknown submission', async () => {
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        calls.push(args);
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        if (args[0] === 'cancel') {
          return {
            code: 0,
            stdout: JSON.stringify({ status: 'cancelled', request_id: id }),
            stderr: '',
            timedOut: false,
          };
        }
        await held;
        return {
          code: 7,
          stdout: failed('busy', 'yes', 'cancelled by user'),
          stderr: '',
          timedOut: false,
        };
      },
    };
    const backend = createChatgptUseBackend({ runner });
    const controller = new AbortController();

    const pending = backend.ask({ ...request, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    release?.();
    const outcome = await pending;

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('cancelled');
    expect(outcome.failure.submission).toBe('submitted');
    expect(calls.filter((args) => args[0] === 'ask')).toHaveLength(1);
    expect(calls.some((args) => args[0] === 'cancel' && args.includes('req-1'))).toBe(true);
  });

  it('waits for the cancel of an aborted request before it reports the outcome', async () => {
    // The process may leave right after the outcome: a cancel that is still
    // running would leave the request of the external CLI alive — it holds
    // the account of ChatGPT against every other run.
    let cancelFinished = false;
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        if (args[0] === 'cancel') {
          await new Promise((resolve) => setTimeout(resolve, 50));
          cancelFinished = true;
          return {
            code: 0,
            stdout: JSON.stringify({ status: 'cancelled', request_id: id }),
            stderr: '',
            timedOut: false,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner });
    const controller = new AbortController();

    const pending = backend.ask({ ...request, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const outcome = await pending;

    expect(cancelFinished).toBe(true);
    expect(outcome.ok).toBe(false);
  });

  it('bounds the calls of the CLI that do not wait for a turn', async () => {
    // The receipt and the cancel are short calls: a call that never answers
    // would keep the process alive for nothing.
    const timeouts: Record<string, number | undefined> = {};
    const runner: ProcessRunner = {
      run: async (_command, args, options) => {
        timeouts[args[0]] = options?.timeoutMs;
        return {
          code: 0,
          stdout: JSON.stringify({ status: 'completed', request_id: 'req-1' }),
          stderr: '',
          timedOut: false,
        };
      },
    };
    const backend = createChatgptUseBackend({ runner });

    await backend.status('req-1');
    await backend.cancel('req-1', request);

    expect(timeouts.status).toBe(CHATGPT_STATUS_TIMEOUT_MS);
    expect(timeouts.cancel).toBe(CHATGPT_CANCEL_TIMEOUT_MS);
  });

  it('bounds the cancel of an aborted request with a timeout', async () => {
    // The queue waits for the cancel before it reports the outcome: a cancel
    // that hangs forever would keep the process alive forever.
    let cancelTimeoutMs: number | undefined;
    const runner: ProcessRunner = {
      run: async (_command, args, options) => {
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        if (args[0] === 'cancel') {
          cancelTimeoutMs = options?.timeoutMs;
          return {
            code: 0,
            stdout: JSON.stringify({ status: 'cancelled', request_id: id }),
            stderr: '',
            timedOut: false,
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner });
    const controller = new AbortController();

    const pending = backend.ask({ ...request, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await pending;

    expect(cancelTimeoutMs).toBeGreaterThan(0);
  });

  it('reports a cancel that did not answer in time as a timeout', async () => {
    const { runner } = fakeRunner([{ code: 0, stdout: '', stderr: '', timedOut: true }]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.cancel('req-1', request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('timeout');
    expect(outcome.failure.submission).toBe('submitted');
  });

  it('keeps the hash of an id out of the namespace of the ordinary ids', async () => {
    // The receipt of the empty id is the hash of it — an ordinary id that is
    // the hash itself must not land on the same receipt.
    const digest = createHash('sha256').update('').digest('hex');
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.ask({ requestId: '', prompt: 'hello' });
    await backend.ask({ requestId: digest, prompt: 'hello' });

    const ids = calls.map((call) => call.args[call.args.indexOf('--request-id') + 1]);
    expect(ids[0]).not.toBe(ids[1]);
    // The CLI accepts letters, digits, `.`, `_` and `-` (up to 128).
    for (const id of ids) {
      expect(id).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
    }
  });

  it('is registered with the provider it drives', () => {
    expect(providerOfBackend(CHATGPT_USE_BACKEND_NAME)).toBe('chatgpt');
  });
});

describe('the ChatGPT session and the output schema of chatgpt-use', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('runs a request in the session of the caller', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask({ ...request, chatgptSession: '10x-review-abc-i42' });

    expect(outcome.ok).toBe(true);
    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--session') + 1]).toBe('10x-review-abc-i42');
  });

  it('leaves the session out when the caller asks for none', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.ask(request);

    expect(calls[0]?.args).not.toContain('--session');
  });

  it('refuses a session name the CLI cannot take without spending a turn', async () => {
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask({ ...request, chatgptSession: '--not-a-session' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    // The CLI was never started: no turn of the model was spent.
    expect(calls).toHaveLength(0);
  });

  it('keeps the session of a resume and of a cancel', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the rest'), stderr: '', timedOut: false },
      {
        code: 0,
        stdout: JSON.stringify({ status: 'cancelled', request_id: 'req-1' }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    await backend.resume({ ...request, chatgptSession: 'session-a' });
    await backend.cancel('req-1', { ...request, chatgptSession: 'session-a' });

    const resumeArgs = calls[0]?.args ?? [];
    expect(resumeArgs[resumeArgs.indexOf('--session') + 1]).toBe('session-a');
    const cancelArgs = calls[1]?.args ?? [];
    expect(cancelArgs[cancelArgs.indexOf('--session') + 1]).toBe('session-a');
  });

  it('asks the CLI for a validated value and reports it as the answer', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-schema-'));
    const schema = path.join(dir, 'schema.json');
    await writeFile(schema, JSON.stringify({ type: 'object' }));
    const { runner, calls } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          // With a schema the result is the value itself.
          result: { ok: true, marker: 'probe1' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schema });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--output-schema') + 1]).toBe(schema);
    // The value is never scraped out of free text: the answer is its JSON.
    expect(JSON.parse(outcome.value.text)).toEqual({ ok: true, marker: 'probe1' });
  });

  it('accepts a structured value of null as an answer', async () => {
    // A JSON Schema may allow `null` — it is a value of the schema, not an
    // empty answer.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-schema-null-'));
    const schema = path.join(dir, 'schema.json');
    await writeFile(schema, JSON.stringify({ type: 'null' }));
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ status: 'completed', request_id: 'req-1', result: null }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schema });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.text).toBe('null');
  });

  it('refuses an answer that was cut off', async () => {
    // The output of a process is bounded: a cut output is not a whole
    // envelope, and a half of an envelope is no answer.
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completed('the answer'),
        stderr: '',
        timedOut: false,
        truncated: true,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
    expect(outcome.failure.submission).toBe('submitted');
  });

  it('keeps an answer whose diagnostics were cut', async () => {
    // The stderr is a diagnostic: a cut stderr says nothing about the answer,
    // so the answer of the CLI stays whole.
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completed('the answer'),
        stderr: 'x'.repeat(1024),
        timedOut: false,
        stderrTruncated: true,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.text).toBe('the answer');
  });

  it('refuses a prompt that the CLI of ChatGPT cannot read from its stdin', async () => {
    // The CLI reads at most 512 KiB from its stdin and refuses anything
    // bigger before it sends it: the request is refused here, with the
    // reason, and no turn is spent.
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask({ ...request, prompt: 'x'.repeat(512 * 1024 + 1) });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(outcome.failure.message).toMatch(/512/);
    expect(calls).toHaveLength(0);
  });

  it('does not read a cut receipt and a cut cancel as an answer', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ request_id: 'req-1', state: 'cancelled' }),
        stderr: '',
        timedOut: false,
        truncated: true,
      },
      {
        code: 0,
        stdout: JSON.stringify({ status: 'cancelled', request_id: 'req-1' }),
        stderr: '',
        timedOut: false,
        truncated: true,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const state = await backend.status('req-1');
    expect(state.submission).toBe('unknown');

    const cancelled = await backend.cancel('req-1');
    expect(cancelled.ok).toBe(false);
    if (cancelled.ok) return;
    expect(cancelled.failure.kind).toBe('invalid_output');
  });

  it('refuses a schema that cannot be read without spending a turn', async () => {
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask({
      ...request,
      outputSchemaPath: path.join(os.tmpdir(), '10x-chat-missing-schema.json'),
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toHaveLength(0);
  });

  it('maps a schema violation to an unusable answer', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'schema_violation',
          request_id: 'req-1',
          error: {
            kind: 'schema_violation',
            message: 'the answer does not satisfy the schema',
            submitted: 'yes',
          },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('maps a broken schema to a refused request', async () => {
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'schema_error',
          request_id: 'req-1',
          error: {
            kind: 'schema_error',
            message: 'the schema is not a JSON Schema',
            submitted: 'no',
          },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
  });
});
