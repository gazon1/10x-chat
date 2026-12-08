import { createHash } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHATGPT_CANCEL_TIMEOUT_MS,
  CHATGPT_STATUS_TIMEOUT_MS,
  CHATGPT_USE_ACCOUNT_KEY,
  CHATGPT_USE_BACKEND_NAME,
  createChatgptUseBackend,
  nodeProcessRunner,
  type ProcessResult,
  type ProcessRunner,
  readChatgptUseProjects,
  resolveChatgptProject,
  resolveToolchainProgram,
} from '../src/backend/chatgpt-use.js';
import type { BackendFailureKind, BackendSubmission } from '../src/backend/contract.js';
import {
  createRequestQueue,
  getSharedRequestQueue,
  resetSharedRequestQueues,
} from '../src/backend/queue.js';
import { providerOfBackend } from '../src/backend/registry.js';
import { fixtureDir, fixtureProgram, removeFixtureDirs } from './trusted-fixtures.js';

interface Call {
  command: string;
  args: string[];
  timeoutMs?: number;
  input?: string;
  cwd?: string;
}

/** Whether the call is a compatibility probe of the backend. */
function isProbe(args: string[]): boolean {
  if (args.length === 1 && args[0] === '--version') return true;
  return args.length === 2 && ['ask', 'resume', 'cancel'].includes(args[0]) && args[1] === '--help';
}

/** The answer of a probe of a CLI that supports the flags of the adapter. */
function probeAnswer(args: string[]): ProcessResult {
  if (args[0] === '--version') {
    return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
  }
  return {
    code: 0,
    stdout: helpFor(args[0], ['--session', '--output-schema', '--json']),
    stderr: '',
    timedOut: false,
  };
}

/**
 * A runner that answers with canned envelopes and records the calls.
 *
 * The probes of the compatibility check (`--help`, `--version`) are answered
 * by the runner itself: a test that is about the request and not about the
 * probes must not spell the answers of the probes out. A test that is about a
 * probe asks for the answers itself with `probes: 'manual'` and spells them
 * out in the order the probes run.
 */
function fakeRunner(
  answers: (ProcessResult | Error)[],
  settings: { probes?: 'auto' | 'manual' } = {},
): { runner: ProcessRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: ProcessRunner = {
    run: async (command, args, options) => {
      if (settings.probes !== 'manual' && isProbe(args)) return probeAnswer(args);
      calls.push({
        command,
        args,
        timeoutMs: options?.timeoutMs,
        input: options?.input,
        cwd: options?.cwd,
      });
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer ?? { code: 0, stdout: '', stderr: '', timedOut: false };
    },
  };
  return { runner, calls };
}

afterEach(async () => {
  await removeFixtureDirs();
});

/** The envelope of a completed answer. */
function completed(text: string, requestId = 'req-1'): string {
  return JSON.stringify({
    status: 'completed',
    request_id: requestId,
    conversation_id: 'conv-1',
    result: { text },
  });
}

/** The envelope of a completed structured answer. */
function completedStructured(value: unknown, requestId = 'req-1'): string {
  return JSON.stringify({
    status: 'completed',
    request_id: requestId,
    conversation_id: 'conv-1',
    result: { structured: value },
  });
}

/**
 * The envelope of a completed answer with a schema — the live envelope of
 * 0.1.0: the validated value is the `result` itself.
 */
function completedValue(value: unknown, requestId = 'req-1'): string {
  return JSON.stringify({
    status: 'completed',
    request_id: requestId,
    conversation_id: 'conv-1',
    result: value,
  });
}

function helpFor(subcommand: string, flags: string[]): string {
  return `Usage: chatgpt-use ${subcommand} [OPTIONS]\n\nOptions:\n${flags
    .map((flag) => `  ${flag} <VALUE>`)
    .join('\n')}\n`;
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

/**
 * Write a JSON Schema of a request into a private directory and return its
 * path — the schema the request carries is the file the CLI is given.
 */
async function writeTempSchema(schema: Record<string, unknown>): Promise<string> {
  const dir = await fixtureDir('ten-x-chat-schema-');
  const schemaPath = path.join(dir, 'schema.json');
  await writeFile(schemaPath, JSON.stringify(schema));
  return schemaPath;
}

/**
 * Wait until a condition holds.
 *
 * The wait is a barrier, not a sleep: the test proceeds when the state it
 * waits for is reached, and it fails when the state never arrives. A fixed
 * delay would be a guess about the scheduler of the machine the test runs
 * on — and a guess that breaks under load.
 *
 * The bound of the barrier is a **time**, not a count of turns: the turn of
 * the model may wait for a file of the disk (the identity of the program of
 * the CLI is read before every operation), and how many turns of the event
 * loop a file round trip needs depends on the load of the machine. A count of
 * turns is a guess about that machine; a time is a limit of the wait. The
 * bound is a limit, not a delay: the wait ends as soon as the condition
 * holds.
 */
async function until(condition: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  expect(condition()).toBe(true);
}

describe('the ChatGPT backend of chatgpt-use', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });
  it('parses a completed answer', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.text).toBe('the answer');
    expect(outcome.value.conversationId).toBe('conv-1');
    expect(outcome.value.submission).toBe('submitted');
    expect(outcome.value.truncated).toBe(false);
    expect(outcome.value.requestId).toBe('req-1');
    // The CLI is called without a shell: the prompt is a plain argument.
    // The program that answers is the file the backend resolved from `PATH`
    // — the name alone is never handed to the runner.
    expect(calls[0]?.command).toMatch(/(^|\/)chatgpt-use$/);
    expect(calls[0]?.args).toContain('--json');
    expect(calls[0]?.args).toContain('req-1');
    // The default request names neither a session nor a schema: a request
    // without them must not invent one.
    expect(calls[0]?.args).not.toContain('--session');
    expect(calls[0]?.args).not.toContain('--output-schema');
    expect(calls[0]?.args.at(-1)).toBe('hello');
  });

  it('maps a busy answer to a busy failure', async () => {
    const { runner } = fakeRunner([
      { code: 7, stdout: failed('busy', 'no'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('busy');
    expect(outcome.failure.submission).toBe('not_submitted');
  });

  it('keeps no conversation for a request that never reached the model', async () => {
    // The conversation of a failure is the conversation of its answer: a
    // request that was never submitted has no answer and no conversation. A
    // failure that named one anyway must not put it into the audit of the
    // isolation — the stage never answered.
    const { runner } = fakeRunner([
      {
        code: 7,
        stdout: JSON.stringify({
          status: 'busy',
          request_id: 'req-1',
          conversation_id: 'conv-9',
          error: { kind: 'busy', message: 'busy', submitted: 'no' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(outcome.failure.conversationId).toBeUndefined();
  });

  it('names the conversation of a failure that reached the model', async () => {
    // The opposite case: the request reached the model and came back with an
    // answer the backend could not use. That answer lived in a conversation,
    // and the audit of the isolation has to see it.
    const { runner } = fakeRunner([
      {
        code: 5,
        stdout: JSON.stringify({
          status: 'incomplete',
          request_id: 'req-1',
          conversation_id: 'conv-9',
          error: { kind: 'incomplete', message: 'cut off', submitted: 'yes' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('timeout');
    expect(outcome.failure.submission).toBe('submitted');
    expect(outcome.failure.conversationId).toBe('conv-9');
  });

  it('maps an unavailable answer to an unavailable failure', async () => {
    const { runner } = fakeRunner([
      { code: 1, stdout: failed('login_required', 'no'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('rejects an envelope without a status and without an error', async () => {
    const { runner } = fakeRunner([
      { code: 0, stdout: JSON.stringify({ request_id: 'req-1' }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('rejects the answer of another request', async () => {
    const { runner } = fakeRunner([
      { code: 0, stdout: completed('the answer', 'other-request'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('reports a CLI that cannot be started as unavailable', async () => {
    const { runner } = fakeRunner([new Error('spawn chatgpt-use ENOENT')]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.resume(request);

    expect(outcome.ok).toBe(true);
    expect(calls[0]?.args[0]).toBe('resume');
    expect(calls[0]?.args).toContain('req-1');
    expect(calls[0]?.args).not.toContain('hello');
  });

  it('passes --session and --output-schema on resume', async () => {
    const schemaPath = await writeTempSchema({ type: 'object' });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.resume({
      ...request,
      chatgptSession: 's1',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
    const resumeCall = calls.find((c) => c.args[0] === 'resume' && !c.args.includes('--help'));
    expect(resumeCall?.args).toContain('--session');
    expect(resumeCall?.args).toContain('s1');
    expect(resumeCall?.args).toContain('--output-schema');
    expect(resumeCall?.args).toContain(schemaPath);
  });

  it('never waits for the window of ChatGPT', async () => {
    // The concurrency of ChatGPT is 1 for the account: another process must
    // be refused at once, never queued behind the first one. The flag is the
    // only proof of the policy — the CLI refuses with a `busy` failure.
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
      { code: 0, stdout: completed('the rest'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(true);
    expect(calls[0]?.args ?? []).not.toContain('--project');
  });

  it('passes --session and --output-schema as argv and returns structured result', async () => {
    const schemaPath = await writeTempSchema({ type: 'object' });
    const { runner, calls } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({ verdict: 'ok' }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({
      ...request,
      chatgptSession: '10x-review-run-i125',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ verdict: 'ok' });
    const askCall = calls.find((c) => c.args[0] === 'ask' && !c.args.includes('--help'));
    expect(askCall?.args).toContain('--session');
    expect(askCall?.args[askCall!.args.indexOf('--session') + 1]).toBe('10x-review-run-i125');
    expect(askCall?.args).toContain('--output-schema');
    expect(askCall?.args[askCall!.args.indexOf('--output-schema') + 1]).toBe(schemaPath);
  });

  it('passes --session alone, without an output schema', async () => {
    // The two options are independent: a session does not require a schema
    // and a schema does not require a session.
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('ok'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, chatgptSession: 's1' });

    expect(outcome.ok).toBe(true);
    const askCall = calls.find((c) => c.args[0] === 'ask' && !c.args.includes('--help'));
    expect(askCall?.args).toContain('--session');
    expect(askCall?.args[askCall!.args.indexOf('--session') + 1]).toBe('s1');
    expect(askCall?.args).not.toContain('--output-schema');
  });

  it('keeps a structured value of a request without a schema out of the contract', async () => {
    // The contract of the response carries `structured` only when the request
    // asked for a schema: a value that nobody validated against a contract is
    // not a validated structured result. The value stays usable as the text of
    // the answer.
    const { runner } = fakeRunner([
      { code: 0, stdout: completedStructured({ verdict: 'ok' }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toBeUndefined();
    expect(outcome.value.text).toContain('ok');
  });

  it('passes --output-schema alone, without a session', async () => {
    const schemaPath = await writeTempSchema({ type: 'object' });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ verdict: 'ok' }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    const askCall = calls.find((c) => c.args[0] === 'ask' && !c.args.includes('--help'));
    expect(askCall?.args).toContain('--output-schema');
    expect(askCall?.args[askCall!.args.indexOf('--output-schema') + 1]).toBe(schemaPath);
    expect(askCall?.args).not.toContain('--session');
  });

  it('accepts the validated value delivered under a wrapper key', async () => {
    // The wrapper keys are accepted defensively: the plain `--json` mode of
    // the CLI answers with `result.text`. A schema that names the keys of the
    // value tells the wrapper from the value — the record does not carry the
    // schema, so the value is read out of the wrapper key.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          result: { text: '{"ok":true}' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({
      ...request,
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
  });

  it('keeps the whole record of a schema that declares no key', async () => {
    // A schema that names no key says nothing about the shape of the value:
    // the record the CLI validated is the value itself, and a key it carries
    // is a property of that value — not a wrapper around it. Reading a
    // wrapper out of it would change the answer of the model without a word.
    for (const wrapper of ['value', 'text', 'structured']) {
      const schemaPath = await writeTempSchema({ type: 'object' });
      const { runner } = fakeRunner([
        {
          code: 0,
          stdout: JSON.stringify({
            status: 'completed',
            request_id: 'req-1',
            result: { [wrapper]: { ok: true } },
          }),
          stderr: '',
          timedOut: false,
        },
      ]);
      const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

      const outcome = await backend.ask({
        ...request,
        outputSchemaPath: schemaPath,
      });

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.value.structured).toEqual({ [wrapper]: { ok: true } });
    }
  });

  it('recognizes a value of a schema that describes it only through a conjunction', async () => {
    // A schema that describes the value only through `allOf` has no root of
    // its own: every part of it holds at the same time, so the shape of the
    // value is the shape of the parts of it.
    const schemaPath = await writeTempSchema({
      allOf: [
        {
          type: 'object',
          required: ['text'],
          properties: { text: { type: 'string' } },
        },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          result: { text: 'actual validated value' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({
      ...request,
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The value is the record of the envelope — not the string under it.
    expect(outcome.value.structured).toEqual({ text: 'actual validated value' });
  });

  it('accepts the validated value inlined into the result (the live envelope of 0.1.0)', async () => {
    const schemaPath = await writeTempSchema({
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { ok: true },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
  });

  it('reads the wrapper of the envelope when the schema asks for other keys', async () => {
    const schemaPath = await writeTempSchema({
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { text: '{"ok":true}' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
  });

  it('accepts a schema whose value is a primitive', async () => {
    // A schema may describe a primitive: the value the CLI validated against
    // it is the answer, not a record that has to carry a shape.
    const schemaPath = await writeTempSchema({ type: 'string' });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: 'ok',
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toBe('ok');
  });

  it('accepts a schema whose value is an empty object', async () => {
    // An object without required keys is a value of its own: the record that
    // carries no key is not "no value".
    const schemaPath = await writeTempSchema({ type: 'object' });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: {},
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({});
  });

  it('refuses a value of a kind the schema does not declare', async () => {
    // The CLI validates the value against the schema: a value of another kind
    // is not the value of that schema, and the answer is not usable.
    const schemaPath = await writeTempSchema({ type: 'string' });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { verdict: 'ok' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('accepts an integer for a schema that declares an integer', async () => {
    // An integer is a number of its own kind: a schema that declares an
    // integer accepts it, and the answer is the value of that schema.
    const schemaPath = await writeTempSchema({ type: 'integer' });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: 42,
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toBe(42);
  });

  it('accepts an integer for a schema that declares a number', async () => {
    // An integer is a number: a schema that declares a number accepts it.
    const schemaPath = await writeTempSchema({ type: 'number' });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: 42,
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toBe(42);
  });

  it('refuses a number that is not an integer for a schema that declares an integer', async () => {
    // A number with a fraction is not an integer: a schema that declares an
    // integer refuses it.
    const schemaPath = await writeTempSchema({ type: 'integer' });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: 42.5,
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('keeps a value that leaves an optional property out', async () => {
    // A property that the schema does not require is optional: the record
    // carries the value of the schema even when it is missing, and the value
    // is not rewritten — a property that holds a JSON document stays a
    // string.
    const schemaPath = await writeTempSchema({
      type: 'object',
      properties: { text: { type: 'string' }, other: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { text: '{"foo":true}' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ text: '{"foo":true}' });
  });

  it('refuses a kind the root of the schema and its alternatives do not share', async () => {
    // The type of the root and the alternatives hold at the same time: a
    // schema that describes an object does not accept an array, not even when
    // one of its alternatives describes an array.
    const schemaPath = await writeTempSchema({
      type: 'object',
      anyOf: [{ type: 'array' }, { type: 'object' }],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: [],
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('carries the root of the schema and one of its alternatives at the same time', async () => {
    // The constraints of the root and the constraints of the alternative hold
    // at the same time: the value carries the root *and* one of the
    // alternatives.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string' } },
      anyOf: [
        {
          type: 'object',
          required: ['payload'],
          properties: { payload: { type: 'object' } },
        },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          // The CLI wrapped the value: the value under the wrapper key carries
          // the root of the schema and the alternative at the same time.
          result: { value: { kind: 'answer', payload: { ok: true } } },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ kind: 'answer', payload: { ok: true } });
  });

  it('refuses a value that carries the root of the schema and none of its alternatives', async () => {
    // The value under a wrapper key is judged by the whole schema: a value
    // that carries the root alone does not carry the schema, and it is not
    // the value of the request.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string' } },
      anyOf: [
        {
          type: 'object',
          required: ['payload'],
          properties: { payload: { type: 'object' } },
        },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { value: { kind: 'answer' } },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('keeps a value that carries the root of the schema and one of its alternatives', async () => {
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string' } },
      anyOf: [
        {
          type: 'object',
          required: ['payload'],
          properties: { payload: { type: 'object' } },
        },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { kind: 'answer', payload: { ok: true } },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ kind: 'answer', payload: { ok: true } });
  });

  it('holds every part of a conjunction at the same time', async () => {
    // A part of `allOf` holds at the same time as the root: the value carries
    // the root and every part of the conjunction.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string' } },
      allOf: [
        {
          type: 'object',
          required: ['payload'],
          properties: { payload: { type: 'object' } },
        },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { value: { kind: 'answer', payload: { ok: true } } },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ kind: 'answer', payload: { ok: true } });
  });

  it('refuses a value that carries the root of the schema and not every part of the conjunction', async () => {
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string' } },
      allOf: [
        {
          type: 'object',
          required: ['payload'],
          properties: { payload: { type: 'object' } },
        },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { value: { kind: 'answer' } },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('accepts the kind an alternative of the schema declares', async () => {
    // A schema that offers alternatives and names no type of its own: the
    // kinds of the alternatives are the kinds of the value.
    const schemaPath = await writeTempSchema({ oneOf: [{ type: 'string' }, { type: 'null' }] });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: 'ok',
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toBe('ok');
  });

  it('keeps a string that the schema declares a string', async () => {
    // A string that holds a JSON document is the value of a schema that asks
    // for a string: it is never rewritten into a document.
    const schemaPath = await writeTempSchema({ type: 'string' });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: '{"a":1}',
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toBe('{"a":1}');
  });

  it('accepts a schema whose value is an array', async () => {
    const schemaPath = await writeTempSchema({ type: 'array', items: { type: 'string' } });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: ['one', 'two'],
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual(['one', 'two']);
  });

  it('refuses an array the schema does not declare', async () => {
    // The schema of the stage describes an object: an array is not the value
    // of that schema, and the answer that carries one is not usable. The
    // check is the same one the primitive values get.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['findings'],
      properties: { findings: { type: 'array' } },
      additionalProperties: false,
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: [],
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('refuses a document under the wrapper key the schema does not declare', async () => {
    // The value of the envelope is the wrapper of the value: the document
    // under it answers only when the schema allows its kind.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['findings'],
      properties: { findings: { type: 'array' } },
      additionalProperties: false,
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { text: '[1,2,3]' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  for (const wrapperName of ['text', 'value', 'structured']) {
    it(`keeps an inline value whose only property is the wrapper name '${wrapperName}'`, async () => {
      // The schema asks for a property called like a wrapper key — the value
      // is the record itself, not the value under the wrapper key.
      const schemaPath = await writeTempSchema({
        required: [wrapperName],
        properties: { [wrapperName]: { type: 'string' } },
      });
      const { runner } = fakeRunner([
        {
          code: 0,
          stdout: JSON.stringify({
            status: 'completed',
            request_id: 'req-1',
            conversation_id: 'conv-1',
            result: { [wrapperName]: 'validated answer' },
          }),
          stderr: '',
          timedOut: false,
        },
      ]);
      const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

      const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.value.structured).toEqual({ [wrapperName]: 'validated answer' });
    });
  }

  it('keeps a JSON-encoded string property when the schema asks for a string', async () => {
    // The schema asks for a property called `text` that holds a string: the
    // record is the value itself, even when the string is a JSON document.
    // The validated answer is never rewritten.
    const schemaPath = await writeTempSchema({
      required: ['text'],
      properties: { text: { type: 'string' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { text: '{"text":"validated answer"}' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ text: '{"text":"validated answer"}' });
  });

  it('reads the value of a schema that requires nothing', async () => {
    // The schema requires nothing and declares its properties: the properties
    // are the keys the value carries, and a record that carries them is the
    // value — even when one of them is called `text`.
    const schemaPath = await writeTempSchema({
      type: 'object',
      properties: { text: { type: 'string' }, ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { text: 'a value', ok: true },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ text: 'a value', ok: true });
  });

  it('refuses a record that carries a declared property of another kind', async () => {
    // The property is optional in its presence, never in its kind: a record
    // that carries `bar` as a string does not carry the schema — the schema
    // declares a number there. The record is then the wrapper of the value.
    const schemaPath = await writeTempSchema({
      allOf: [
        { type: 'object', required: ['foo'], properties: { foo: { type: 'string' } } },
        { type: 'object', properties: { bar: { type: 'number' } } },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({ foo: 'ok', bar: 'not a number', text: { foo: 'valid' } }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The record is not the value of the schema — the value is under the
    // wrapper key.
    expect(outcome.value.structured).toEqual({ foo: 'valid' });
  });

  it('keeps a record whose declared properties have the declared kinds', async () => {
    // The same schema, with a record that keeps the kinds the schema
    // declares: the record is the value, and it is never rewritten.
    const schemaPath = await writeTempSchema({
      allOf: [
        { type: 'object', required: ['foo'], properties: { foo: { type: 'string' } } },
        { type: 'object', properties: { bar: { type: 'number' } } },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({ foo: 'ok', bar: 1 }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ foo: 'ok', bar: 1 });
  });

  it('keeps the record of a schema that forbids nothing', async () => {
    // The schema requires nothing and forbids nothing: the record the CLI
    // validated is the value, and the key it carries is a property of that
    // value — even when the key is named like a wrapper key.
    const schemaPath = await writeTempSchema({
      type: 'object',
      properties: { ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({ text: { other: true } }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The answer of the model is never rewritten: the value is the record.
    expect(outcome.value.structured).toEqual({ text: { other: true } });
  });

  it('keeps the record of a schema with a composition inside a composition', async () => {
    // The interpreter reads the compositions of the top level only: a schema
    // whose branch holds a composition of its own says nothing about the shape
    // of the value — the record of the envelope is the value itself, and no
    // wrapper is read out of it. The plain branch of the schema does not
    // decide alone: a shape that is only half read is no shape at all.
    const schemaPath = await writeTempSchema({
      anyOf: [
        {
          allOf: [
            { type: 'object', required: ['other'], properties: { other: { type: 'boolean' } } },
          ],
        },
        { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({ text: { ok: true } }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ text: { ok: true } });
  });

  it('reads the value of a schema that offers alternatives', async () => {
    // The schema describes the value with any of its alternatives: a record
    // that carries one of them is the value.
    const schemaPath = await writeTempSchema({
      oneOf: [
        { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
        { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { ok: true },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
  });

  it('reads the value of a schema that offers any of its alternatives', async () => {
    // `anyOf` describes the value like `oneOf` does: a record that carries one
    // of the alternatives is the value.
    const schemaPath = await writeTempSchema({
      anyOf: [
        { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
        { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
      ],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { ok: true },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
  });

  it('holds oneOf and anyOf of one schema at the same time', async () => {
    // `oneOf` and `anyOf` are two independent constraints: a value has to
    // carry a branch of each of them. A record that carries a branch of one
    // of them only does not carry the schema — and without a wrapper key
    // there is nothing to read the value out of.
    const schemaPath = await writeTempSchema({
      oneOf: [{ required: ['kind'], properties: { kind: { type: 'string' } } }],
      anyOf: [{ required: ['payload'], properties: { payload: { type: 'object' } } }],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { kind: 'finding' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('keeps a value that carries a branch of every composition of the schema', async () => {
    const schemaPath = await writeTempSchema({
      oneOf: [{ required: ['kind'], properties: { kind: { type: 'string' } } }],
      anyOf: [{ required: ['payload'], properties: { payload: { type: 'object' } } }],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { kind: 'finding', payload: { file: 'src/a.ts' } },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ kind: 'finding', payload: { file: 'src/a.ts' } });
  });

  it('keeps the kinds the parts of a conjunction declare', async () => {
    // A part of `allOf` that declares a kind and no key still holds at the
    // same time as the other parts: a record is not the value of a schema
    // whose parts demand a string.
    const schemaPath = await writeTempSchema({ allOf: [{ type: 'string' }] });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { text: 'the validated value' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The value is the string under the wrapper key, not the record of it.
    expect(outcome.value.structured).toBe('the validated value');
  });

  it('refuses a record the schema forbids when it carries no wrapper key', async () => {
    // The schema requires a key the record does not carry: the record is not
    // the value of the schema, and without a wrapper key there is nothing to
    // read the value out of — the answer is not usable.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { other: true },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('refuses a record that carries a declared property of another kind and no wrapper key', async () => {
    // The property is optional, but a property the record carries holds only
    // when it has the declared kind.
    const schemaPath = await writeTempSchema({
      type: 'object',
      properties: { note: { type: 'string' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { note: 42 },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('reads the wrapper of a key whose type the schema contradicts', async () => {
    // The schema asks for an object under `text`: a string there is the
    // wrapper of the value, not the value itself.
    const schemaPath = await writeTempSchema({
      required: ['text'],
      properties: { text: { type: 'object' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { text: '{"text":{"answer":"validated answer"}}' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ text: { answer: 'validated answer' } });
  });

  const CANCELLATION_STATES: {
    submitted: string;
    kind: BackendFailureKind;
    submission: BackendSubmission;
  }[] = [
    // The request never reached ChatGPT: it may be sent again.
    { submitted: 'no', kind: 'cancelled', submission: 'not_submitted' },
    // The request reached ChatGPT: it must not be sent again.
    { submitted: 'yes', kind: 'cancelled', submission: 'submitted' },
    // The state of the request is unknown: it may have reached ChatGPT, so it
    // is a failure of its own and it must not be sent again.
    { submitted: 'unknown', kind: 'unknown_submission', submission: 'unknown' },
  ];

  for (const state of CANCELLATION_STATES) {
    it(`keeps the reported state of a cancellation (submitted: '${state.submitted}')`, async () => {
      const { runner } = fakeRunner([
        {
          code: 0,
          stdout: JSON.stringify({
            status: 'cancelled',
            request_id: 'req-1',
            error: {
              kind: 'cancelled',
              message: 'cancelled before submission',
              submitted: state.submitted,
            },
          }),
          stderr: '',
          timedOut: false,
        },
      ]);
      const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

      const outcome = await backend.ask(request);

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe(state.kind);
      expect(outcome.failure.submission).toBe(state.submission);
    });
  }

  it('rejects invalid session values before spawning ask', async () => {
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, chatgptSession: '--evil' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toHaveLength(0);
  });

  it('reports actionable compatibility diagnostics when output-schema flag is missing', async () => {
    const schemaPath = await writeTempSchema({ type: 'object' });
    const { runner, calls } = fakeRunner(
      [
        {
          code: 0,
          stdout: 'Usage: chatgpt-use ask [OPTIONS]\n  --json <BOOL>\n',
          stderr: '',
          timedOut: false,
        },
      ],
      { probes: 'manual' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.message).toContain('--output-schema');
    expect(outcome.failure.message).toContain('chatgpt-use --version');
    expect(calls).toHaveLength(1);
  });

  it('refuses a request when the version probe fails, and probes again next time', async () => {
    // A probe that failed is not the version of the CLI: the output of a
    // program that did not answer is not read as one. The failed probe is not
    // remembered either — the next request probes the CLI again.
    const { runner, calls } = fakeRunner(
      [
        {
          code: 0,
          stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
          stderr: '',
          timedOut: false,
        },
        { code: 1, stdout: 'chatgpt-use 0.1.0\n', stderr: 'boom', timedOut: false },
        // The help probe succeeded, so it is not repeated; the version probe is.
        { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false },
        { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
      ],
      { probes: 'manual' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const first = await backend.ask({ ...request, chatgptSession: 's1' });

    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.failure.kind).toBe('rejected');
    expect(first.failure.submission).toBe('not_submitted');
    expect(first.failure.message).toContain('chatgpt-use --version');
    // The request itself was never sent.
    expect(calls.some((c) => c.args[0] === 'ask' && !c.args.includes('--help'))).toBe(false);

    // The second request probes again: the failed version was not cached.
    const second = await backend.ask({ ...request, chatgptSession: 's1' });

    expect(second.ok).toBe(true);
    const versionCalls = calls.filter((c) => c.args.includes('--version'));
    expect(versionCalls).toHaveLength(2);
  });

  it('refuses a request when the help probe times out', async () => {
    // A probe that hung did not answer: its output is not the help of the
    // CLI, and the request is refused instead of being sent to a program
    // whose flags were never verified.
    const { runner, calls } = fakeRunner(
      [
        {
          code: 0,
          stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
          stderr: '',
          timedOut: true,
        },
        { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false },
      ],
      { probes: 'manual' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, chatgptSession: 's1' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(outcome.failure.message).toContain('--help');
    expect(calls.some((c) => c.args[0] === 'ask' && !c.args.includes('--help'))).toBe(false);
  });

  it('rejects clearly unsupported chatgpt-use version when schema flags are used', async () => {
    const schemaPath = await writeTempSchema({ type: 'object' });
    const { runner, calls } = fakeRunner(
      [
        {
          code: 0,
          stdout: helpFor('ask', ['--output-schema', '--session']),
          stderr: '',
          timedOut: false,
        },
        { code: 0, stdout: 'chatgpt-use 0.0.9\n', stderr: '', timedOut: false },
      ],
      { probes: 'manual' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(outcome.failure.message).toContain('0.1.x');
    expect(outcome.failure.message).toContain('0.0.9');
    expect(calls.some((c) => c.args[0] === 'ask' && !c.args.includes('--help'))).toBe(false);
  });

  it('refuses a request without flags when the version of the CLI is not supported', async () => {
    // The envelope of the adapter is written against the line of the CLI: a
    // request that names no flag of it still reads that envelope, so the
    // version is checked for every operation.
    const { runner, calls } = fakeRunner(
      [{ code: 0, stdout: 'chatgpt-use 0.0.9\n', stderr: '', timedOut: false }],
      { probes: 'manual' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(outcome.failure.message).toContain('0.1.x');
    expect(outcome.failure.message).toContain('0.0.9');
    expect(calls.some((c) => c.args[0] === 'ask')).toBe(false);
  });

  it('checks the version of the CLI for a request without flags', async () => {
    // The version probe is not skipped when the request names no flag: the
    // probe itself is the check, and it is not remembered between requests.
    const { runner, calls } = fakeRunner(
      [
        { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false },
        { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
      ],
      { probes: 'manual' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(true);
    expect(calls.filter((c) => c.args.includes('--version'))).toHaveLength(1);
    // No flag of the CLI is needed, so its help is not read.
    expect(calls.some((c) => c.args.includes('--help'))).toBe(false);
  });

  it('maps schema_violation to invalid_output with upstreamKind and submitted state', async () => {
    const schemaPath = await writeTempSchema({ type: 'object' });
    const { runner } = fakeRunner([
      {
        code: 1,
        stdout: JSON.stringify({
          status: 'schema_violation',
          request_id: 'req-1',
          error: { kind: 'schema_violation', message: 'bad', submitted: 'yes' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
    expect(outcome.failure.upstreamKind).toBe('schema_violation');
    expect(outcome.failure.submission).toBe('submitted');
  });

  it('maps schema_error before submission to a refused request', async () => {
    const schemaPath = await writeTempSchema({ type: 'object' });
    const { runner } = fakeRunner([
      {
        code: 1,
        stdout: JSON.stringify({
          status: 'schema_error',
          request_id: 'req-1',
          error: { kind: 'schema_error', message: 'missing schema', submitted: 'no' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    // A schema the CLI could not read is refused before the request runs:
    // nothing was submitted, so the request may be sent again.
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.upstreamKind).toBe('schema_error');
    expect(outcome.failure.submission).toBe('not_submitted');
  });

  it('maps unparseable to invalid_output with upstreamKind and submitted state', async () => {
    const schemaPath = await writeTempSchema({ type: 'object' });
    const { runner } = fakeRunner([
      {
        code: 1,
        stdout: JSON.stringify({
          status: 'unparseable',
          request_id: 'req-1',
          error: { kind: 'unparseable', message: 'the answer is not JSON', submitted: 'yes' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
    expect(outcome.failure.upstreamKind).toBe('unparseable');
    expect(outcome.failure.submission).toBe('submitted');
  });

  it('passes --project for a configured project', async () => {
    const dir = await fixtureDir('ten-x-chat-projects-');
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
    const backend = createChatgptUseBackend({
      runner,
      projectsPath,
      command: await fixtureProgram(),
    });

    const outcome = await backend.ask({ ...request, chatgptProject: 'chatgpt-use' });

    expect(outcome.ok).toBe(true);
    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--project') + 1]).toBe('chatgpt-use');
  });

  it('fails explicitly and does not run the CLI when the configured project is unresolved', async () => {
    const dir = await fixtureDir('ten-x-chat-projects-');
    const projectsPath = path.join(dir, 'projects.json');
    await writeFile(
      projectsPath,
      JSON.stringify({ 'chatgpt-use': 'g-p-6afee1f89d048191922c5b25247b5a95' }),
      'utf8',
    );
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({
      runner,
      projectsPath,
      command: await fixtureProgram(),
    });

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
    const dir = await fixtureDir('ten-x-chat-projects-');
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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const cancelled = await backend.cancel('req-1');
    expect(cancelled.ok).toBe(true);
    if (cancelled.ok) expect(cancelled.value.cancelled).toBe(true);

    const finished = await backend.cancel('req-1');
    expect(finished.ok).toBe(true);
    if (finished.ok) expect(finished.value.cancelled).toBe(false);
  });

  it('passes --session on cancel when provided', async () => {
    const { runner, calls } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({ status: 'cancelled', request_id: 'req-1', submitted: 'yes' }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    const outcome = await backend.cancel('req-1', { ...request, chatgptSession: 's1' });
    expect(outcome.ok).toBe(true);
    const cancelCall = calls.find((c) => c.args[0] === 'cancel' && !c.args.includes('--help'));
    expect(cancelCall?.args).toContain('--session');
    expect(cancelCall?.args).toContain('s1');
  });

  it('resumes a request in the session it was sent in', async () => {
    // The resume waits for the reply of the request on the server: it has to
    // look into the session of the request, not into the shared default one.
    const { runner, calls } = fakeRunner(
      [{ code: 0, stdout: completed('the rest'), stderr: '', timedOut: false }],
      { probes: 'auto' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    await backend.resume({ ...request, chatgptSession: 'issue-127' });

    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--session') + 1]).toBe('issue-127');
  });

  it('cancels a request in the session it was sent in', async () => {
    // The cancel looks for the conversation of the request: without the
    // session it would stop the generation of the wrong browser session.
    const { runner, calls } = fakeRunner(
      [
        {
          code: 0,
          stdout: JSON.stringify({ status: 'cancelled', request_id: 'req-1', submitted: 'yes' }),
          stderr: '',
          timedOut: false,
        },
      ],
      { probes: 'auto' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    await backend.cancel('req-1', { ...request, chatgptSession: 'issue-127' });

    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--session') + 1]).toBe('issue-127');
  });

  it('runs one ask at a time', async () => {
    let running = 0;
    let peak = 0;
    const events: string[] = [];
    // The first turn is held open by the test itself, so the second request
    // is provably waiting while the first one runs — no wall-clock sleep: a
    // fixed delay is a guess about the scheduler of the machine the test runs
    // on, and a guess that breaks under load.
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        const id = args[args.indexOf('--request-id') + 1] ?? 'req';
        running += 1;
        peak = Math.max(peak, running);
        events.push(`start:${id}`);
        if (id === 'req-1') await held;
        running -= 1;
        events.push(`end:${id}`);
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const queue = createRequestQueue(1);
    const backend = createChatgptUseBackend({ runner, queue, command: await fixtureProgram() });

    const first = backend.ask(request);
    const second = backend.ask({ ...request, requestId: 'req-2' });
    // The second ask is behind the first one: the queue says so, and the
    // second turn has not started while the first one is held open.
    await until(() => queue.waiting === 1);
    // The compatibility probe runs before the turn of the request: the turn
    // starts once the probe answered.
    await until(() => events.includes('start:req-1'));
    expect(events).toEqual(['start:req-1']);
    release?.();
    await Promise.all([first, second]);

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
        if (isProbe(args)) return probeAnswer(args);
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
    const a = createChatgptUseBackend({ runner, queue, command: await fixtureProgram() });
    const b = createChatgptUseBackend({ runner, queue, command: await fixtureProgram() });

    const first = a.ask(request);
    const second = b.ask({ ...request, requestId: 'req-2' });
    // The second ask is behind the first one: the queue says so, and the
    // second turn has not started while the first one is held open.
    await until(() => queue.waiting === 1);
    // The compatibility probe runs before the turn of the request: the turn
    // starts once the probe answered.
    await until(() => events.includes('start:req-1'));
    expect(events).toEqual(['start:req-1']);
    release?.();
    await Promise.all([first, second]);

    expect(maxActive).toBe(1);
    expect(events.indexOf('start:req-2')).toBeGreaterThan(events.indexOf('end:req-1'));
  });

  it('runs one ask at a time even when the requests name different sessions', async () => {
    // The sessions are tab isolation, not a throughput pool: two asks of one
    // account share one slot, whatever session they name.
    //
    // The queue here is injected, so it stands for the queue of the account:
    // the path of the production backend — two default backends that fall
    // back to the shared queue of the account — is covered further down.
    let running = 0;
    let peak = 0;
    const sessions: string[] = [];
    // The first turn is held open by the test itself, so the second request
    // is provably waiting while the first one runs — no wall-clock sleep.
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        running += 1;
        peak = Math.max(peak, running);
        // The compatibility probe of the CLI runs before the request: only the
        // call that carries the session is a turn.
        if (args.includes('--session')) {
          sessions.push(args[args.indexOf('--session') + 1] ?? 'none');
          if (args[args.indexOf('--request-id') + 1] === 'req-1') await held;
        }
        running -= 1;
        if (args.includes('--help')) {
          return { code: 0, stdout: helpFor('ask', ['--session']), stderr: '', timedOut: false };
        }
        if (args.includes('--version')) {
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        return { code: 0, stdout: completed('ok'), stderr: '', timedOut: false };
      },
    };
    const queue = createRequestQueue(1);
    const backend = createChatgptUseBackend({ runner, queue, command: await fixtureProgram() });

    const first = backend.ask({ ...request, chatgptSession: 'session-a' });
    const second = backend.ask({ ...request, requestId: 'req-2', chatgptSession: 'session-b' });
    // The second request waits behind the first turn: while the first one is
    // held open, nothing else runs. The barrier waits for the turn itself and
    // not for the queue alone: the program of the CLI is resolved before the
    // turn starts, and a barrier that stopped earlier would measure nothing.
    await until(() => queue.waiting === 1 && peak >= 1);
    expect(peak).toBe(1);
    release?.();
    await Promise.all([first, second]);

    expect(peak).toBe(1);
    // The sessions travel to the CLI, and they do not open a second slot.
    expect(sessions.sort()).toEqual(['session-a', 'session-b']);
  });

  it('keeps the session and the answer of a request when two compete', async () => {
    // Two requests are submitted at the same time: the queue runs them one
    // after the other, every request keeps its own session, and the answer of
    // one request never becomes the answer of the other.
    //
    // The wait between the two turns is a barrier, not a sleep: the first
    // turn is held open until the second request provably waits in the queue
    // of the account. A fixed delay would be a guess about the scheduler of
    // the machine the test runs on — and a guess that breaks under load.
    const events: string[] = [];
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        // The probes of the compatibility check are not the traffic of the
        // requests: they are answered by the CLI, not by the request.
        if (isProbe(args)) return probeAnswer(args);
        const id = args[args.indexOf('--request-id') + 1] ?? 'req';
        const session = args[args.indexOf('--session') + 1] ?? 'none';
        const prompt = args.at(-1) ?? '';
        events.push(`start:${id}:${session}`);
        if (id === 'req-1') await held;
        events.push(`end:${id}:${session}`);
        // The CLI answers with the prompt it was given.
        return { code: 0, stdout: completed(prompt, id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    // The default backend falls back to the queue of the account: it is the
    // boundary of the concurrency, not the instance of the backend.
    const account = getSharedRequestQueue(CHATGPT_USE_ACCOUNT_KEY);

    const first = backend.ask({
      requestId: 'req-1',
      prompt: 'marker-one',
      chatgptSession: 'session-one',
    });
    const second = backend.ask({
      requestId: 'req-2',
      prompt: 'marker-two',
      chatgptSession: 'session-two',
    });
    // The second request waits for the slot of the account while the first
    // turn is held open.
    await until(() => account.waiting === 1);
    release?.();
    const [one, two] = await Promise.all([first, second]);

    expect(one.ok).toBe(true);
    expect(two.ok).toBe(true);
    if (!one.ok || !two.ok) return;
    expect(one.value.text).toBe('marker-one');
    expect(two.value.text).toBe('marker-two');
    expect(one.value.requestId).toBe('req-1');
    expect(two.value.requestId).toBe('req-2');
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
        if (isProbe(args)) return probeAnswer(args);
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        // The answer names the request it answers, the way the CLI does.
        const answer = { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
        if (id === 'req-1') await held;
        return answer;
      },
    };
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    await backend.ask({ requestId: '', prompt: 'hello' });
    await backend.ask({ requestId: 'request', prompt: 'hello' });

    const ids = calls.map((call) => call.args[call.args.indexOf('--request-id') + 1]);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it('reports a CLI that does not finish in time as an unknown submission', async () => {
    const { runner, calls } = fakeRunner([{ code: null, stdout: '', stderr: '', timedOut: true }]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const dir = await fixtureDir('ten-x-chat-projects-');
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
    const dir = await fixtureDir('ten-x-chat-projects-');
    const projectsPath = path.join(dir, 'projects.json');
    await writeFile(projectsPath, JSON.stringify({}), 'utf8');
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({
      runner,
      projectsPath,
      command: await fixtureProgram(),
    });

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
    let started: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const queue = createRequestQueue(1);
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (id === 'req-1') {
          started?.();
          await held;
        }
        active -= 1;
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, queue, command: await fixtureProgram() });

    const first = backend.ask(request);
    const second = backend.ask({ ...request, requestId: 'req-2' });
    // Barriers, not sleeps: the first request holds the slot and the second
    // one waits for it. The test proceeds when the state it waits for is
    // reached — a fixed delay would be a guess about the scheduler.
    await firstStarted;
    await until(() => queue.waiting === 1);
    release?.();
    const [one, two] = await Promise.all([first, second]);

    expect(maxActive).toBe(1);
    // The first caller does not wait in the queue: its wait is the time the
    // scheduler took between the request and the start of the run, and that
    // time is not zero on a machine that is busy. The wait of a caller that
    // waits for a slot is the one that is measured below.
    expect(one.ok && one.value.queueWaitMs).toBeLessThan(100);
    expect(one.ok && one.value.activeSlots).toBe(1);
    expect(two.ok && (two.value.queueWaitMs ?? -1)).toBeGreaterThanOrEqual(0);
    expect(two.ok && two.value.activeSlots).toBe(1);
  });

  it('keeps the concurrency of one account at one across different sessions', async () => {
    // The capacity of an account is the capacity of the account, not of a
    // session: two requests of two different sessions of the same account run
    // one after the other.
    let active = 0;
    let maxActive = 0;
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const calls: string[][] = [];
    const queue = createRequestQueue(1);
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        calls.push(args);
        // The probes of the CLI are not requests: only the asks of the account
        // share its single slot.
        if (args.includes('--help')) {
          return {
            code: 0,
            stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === '--version') {
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (id === 'req-1') {
          started?.();
          await held;
        }
        active -= 1;
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, queue, command: await fixtureProgram() });

    const first = backend.ask({ ...request, chatgptSession: 'session-a' });
    const second = backend.ask({
      ...request,
      requestId: 'req-2',
      chatgptSession: 'session-b',
    });
    await firstStarted;
    await until(() => queue.waiting === 1);
    release?.();
    const [one, two] = await Promise.all([first, second]);

    expect(one.ok).toBe(true);
    expect(two.ok).toBe(true);
    // The two requests carry two different sessions, and they still ran one
    // after the other.
    expect(maxActive).toBe(1);
    const sessions = calls
      .filter((args) => args[0] === 'ask')
      .map((args) => args[args.indexOf('--session') + 1]);
    expect(sessions).toContain('session-a');
    expect(sessions).toContain('session-b');
  });

  it('keeps the concurrency of one account at one, whatever the command is called', async () => {
    // The account is the boundary of the concurrency, not the spelling of the
    // command: two backends that drive one account run one turn at a time, even
    // when the CLI is called by two different names — and even when they do
    // not share an explicit queue.
    let active = 0;
    let maxActive = 0;
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args.includes('--help')) {
          return {
            code: 0,
            stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === '--version') {
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (id === 'req-1') {
          started?.();
          await held;
        }
        active -= 1;
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    // Two real files: the program of the CLI is opened and its contents are
    // pinned, so a command that resolves to no file is refused before the
    // queue is reached — and the test would prove nothing about the queue.
    const dir = await fixtureDir('ten-x-chat-account-');
    const programA = path.join(dir, 'chatgpt-use');
    const programB = path.join(dir, 'chatgpt-use-copy');
    await writeFile(programA, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    await writeFile(programB, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    const a = createChatgptUseBackend({ runner, command: programA });
    const b = createChatgptUseBackend({ runner, command: programB });
    const account = getSharedRequestQueue(CHATGPT_USE_ACCOUNT_KEY);

    try {
      const first = a.ask(request);
      const second = b.ask({ ...request, requestId: 'req-2' });
      await firstStarted;
      // The second turn had its own turn to start, and it did not: the slot of
      // the account is held by the first one.
      expect(maxActive).toBe(1);
      // The second turn waits for the slot of the account.
      await until(() => account.waiting === 1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(maxActive).toBe(1);
      release?.();
      const [one, two] = await Promise.all([first, second]);

      expect(one.ok).toBe(true);
      expect(two.ok).toBe(true);
      expect(maxActive).toBe(1);
    } finally {
      release?.();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the concurrency of one account at one across two default backends that name different sessions', async () => {
    // Two backends that drive one account share its queue without being told
    // to: the account is the boundary of the concurrency, and the queue of the
    // account is the one the backends fall back to. The sessions are tab
    // isolation, not a throughput pool — two backends of one account run one
    // turn at a time, whatever session they name.
    let active = 0;
    let maxActive = 0;
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const sessions: string[] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args.includes('--help')) {
          return {
            code: 0,
            stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
            stderr: '',
            timedOut: false,
          };
        }
        if (args[0] === '--version') {
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        if (args.includes('--session')) {
          sessions.push(args[args.indexOf('--session') + 1] ?? 'none');
        }
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (id === 'req-1') {
          started?.();
          await held;
        }
        active -= 1;
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const a = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    const b = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    const account = getSharedRequestQueue(CHATGPT_USE_ACCOUNT_KEY);

    const first = a.ask({ ...request, chatgptSession: 'session-a' });
    const second = b.ask({ ...request, requestId: 'req-2', chatgptSession: 'session-b' });
    await firstStarted;
    // The second turn waits for the slot of the account.
    await until(() => account.waiting === 1);
    release?.();
    const [one, two] = await Promise.all([first, second]);

    expect(one.ok).toBe(true);
    expect(two.ok).toBe(true);
    // One account, one turn at a time — across two backends that were never
    // told about one another.
    expect(maxActive).toBe(1);
    // The sessions travel to the CLI, and they do not open a second slot.
    expect(sessions.sort()).toEqual(['session-a', 'session-b']);
  });

  it('cancels a queued request before it starts without submitting it', async () => {
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const calls: string[][] = [];
    const queue = createRequestQueue(1);
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        calls.push(args);
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        if (id === 'req-1') {
          started?.();
          await held;
        }
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, queue, command: await fixtureProgram() });
    const controller = new AbortController();

    const first = backend.ask(request);
    const second = backend.ask({ ...request, requestId: 'req-2', signal: controller.signal });
    await firstStarted;
    await until(() => queue.waiting === 1);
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
    let started: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const calls: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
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
        started?.();
        await held;
        return {
          code: 7,
          stdout: failed('busy', 'yes', 'cancelled by user'),
          stderr: '',
          timedOut: false,
        };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    const controller = new AbortController();

    const pending = backend.ask({ ...request, signal: controller.signal });
    await firstStarted;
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
        if (isProbe(args)) return probeAnswer(args);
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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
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
        if (isProbe(args)) return probeAnswer(args);
        timeouts[args[0]] = options?.timeoutMs;
        return {
          code: 0,
          stdout: JSON.stringify({ status: 'completed', request_id: 'req-1' }),
          stderr: '',
          timedOut: false,
        };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
        if (isProbe(args)) return probeAnswer(args);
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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    const controller = new AbortController();

    const pending = backend.ask({ ...request, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await pending;

    expect(cancelTimeoutMs).toBeGreaterThan(0);
  });

  it('reports a cancel that did not answer in time as a timeout', async () => {
    const { runner } = fakeRunner([{ code: 0, stdout: '', stderr: '', timedOut: true }]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const { runner, calls } = fakeRunner(
      [{ code: 0, stdout: completed('the answer'), stderr: '', timedOut: false }],
      { probes: 'auto' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, chatgptSession: '10x-review-abc-i42' });

    expect(outcome.ok).toBe(true);
    const args = calls[0]?.args ?? [];
    expect(args[args.indexOf('--session') + 1]).toBe('10x-review-abc-i42');
  });

  it('leaves the session out when the caller asks for none', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    await backend.ask(request);

    expect(calls[0]?.args).not.toContain('--session');
  });

  it('refuses a session name the CLI cannot take without spending a turn', async () => {
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, chatgptSession: '--not-a-session' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    // The CLI was never started: no turn of the model was spent.
    expect(calls).toHaveLength(0);
  });

  it('keeps the session of a resume and of a cancel', async () => {
    const { runner, calls } = fakeRunner(
      [
        { code: 0, stdout: completed('the rest'), stderr: '', timedOut: false },
        {
          code: 0,
          stdout: JSON.stringify({ status: 'cancelled', request_id: 'req-1' }),
          stderr: '',
          timedOut: false,
        },
      ],
      { probes: 'auto' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    await backend.resume({ ...request, chatgptSession: 'session-a' });
    await backend.cancel('req-1', { ...request, chatgptSession: 'session-a' });

    const resumeArgs = calls[0]?.args ?? [];
    expect(resumeArgs[resumeArgs.indexOf('--session') + 1]).toBe('session-a');
    const cancelArgs = calls[1]?.args ?? [];
    expect(cancelArgs[cancelArgs.indexOf('--session') + 1]).toBe('session-a');
  });

  it('asks the CLI for a validated value and reports it as the answer', async () => {
    const dir = await fixtureDir('10x-schema-');
    const schema = path.join(dir, 'schema.json');
    await writeFile(schema, JSON.stringify({ type: 'object' }));
    const { runner, calls } = fakeRunner(
      [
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
      ],
      { probes: 'auto' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const dir = await fixtureDir('10x-schema-null-');
    const schema = path.join(dir, 'schema.json');
    await writeFile(schema, JSON.stringify({ type: 'null' }));
    const { runner } = fakeRunner(
      [
        {
          code: 0,
          stdout: JSON.stringify({ status: 'completed', request_id: 'req-1', result: null }),
          stderr: '',
          timedOut: false,
        },
      ],
      { probes: 'auto' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const state = await backend.status('req-1');
    expect(state.submission).toBe('unknown');

    const cancelled = await backend.cancel('req-1');
    expect(cancelled.ok).toBe(false);
    if (cancelled.ok) return;
    expect(cancelled.failure.kind).toBe('invalid_output');
  });

  it('refuses a schema that cannot be read without spending a turn', async () => {
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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

  it('decodes the answer by the wrapper keys when the schema is gone after the run started', async () => {
    // The schema is read twice: before the run — a schema the CLI could not
    // read is refused without spending a turn — and after it, to tell the
    // value of the schema from a wrapper around it. When the schema is gone
    // by then, the question stays open and the wrapper keys alone decide.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        // The schema disappears while the request runs.
        await rm(path.dirname(schemaPath), { recursive: true, force: true });
        return {
          code: 0,
          stdout: JSON.stringify({
            status: 'completed',
            request_id: 'req-1',
            conversation_id: 'conv-1',
            result: { value: { ok: true } },
          }),
          stderr: '',
          timedOut: false,
        };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
  });

  it('keeps the inline answer when the schema is gone after the run started', async () => {
    // The same run, with the value inlined into the result — the live
    // envelope of 0.1.0. The schema is gone by then, so the question stays
    // open and the wrapper keys alone decide: an inline record carries no
    // wrapper key, and the record itself is the value.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        // The schema disappears while the request runs.
        await rm(path.dirname(schemaPath), { recursive: true, force: true });
        return {
          code: 0,
          stdout: JSON.stringify({
            status: 'completed',
            request_id: 'req-1',
            conversation_id: 'conv-1',
            result: { ok: true },
          }),
          stderr: '',
          timedOut: false,
        };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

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
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    // A schema the CLI could not read is refused before the request runs:
    // nothing was submitted, so the request may be sent again. The kind
    // upstream is kept, so the caller can tell it from an ordinary refusal.
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.upstreamKind).toBe('schema_error');
    expect(outcome.failure.submission).toBe('not_submitted');
  });
});

describe('the round 18 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('reads a record that a closed schema forbids as the wrapper of the value', async () => {
    // The schema forbids the keys it does not declare: a record that carries
    // one is not the value itself — it is the wrapper around it. The value is
    // read out of the wrapper key, and the answer of the model is not
    // rewritten.
    const schemaPath = await writeTempSchema({
      type: 'object',
      additionalProperties: false,
      required: ['findings', 'decisions'],
      properties: {
        findings: { type: 'array' },
        decisions: { type: 'array' },
      },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({
          findings: [],
          decisions: [],
          text: JSON.stringify({ findings: [], decisions: [] }),
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The record carries a key the schema never named: it is the wrapper, and
    // the value is the document under the wrapper key.
    expect(outcome.value.structured).toEqual({ findings: [], decisions: [] });
  });

  it('refuses a record that carries a key a closed schema forbids', async () => {
    // The record carries a key the schema never named and no wrapper key
    // besides: it holds no value of the schema, and the answer is not usable.
    const schemaPath = await writeTempSchema({
      type: 'object',
      additionalProperties: false,
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({ ok: true, extra: 1 }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('keeps a record that a closed schema allows', async () => {
    // The other side of the same rule: a record that carries only the keys
    // the schema declares is the value itself.
    const schemaPath = await writeTempSchema({
      type: 'object',
      additionalProperties: false,
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({ ok: true }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
  });

  it('keeps a branch of a group that names only a kind', async () => {
    // A branch that declares only a kind is a branch: it is carried by every
    // record of that kind, and a value it accepts is not refused.
    const schemaPath = await writeTempSchema({
      anyOf: [{ type: 'object' }, { required: ['ok'] }],
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({}),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({});
  });

  it('refuses a request whose schema holds a composition without a branch', async () => {
    // A composition without a branch is a constraint nothing satisfies: the
    // request is refused before it is sent, and the CLI is never started.
    const schemaPath = await writeTempSchema({ oneOf: [] });
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toHaveLength(0);
  });

  it('refuses a resume whose schema holds a composition without a branch', async () => {
    const schemaPath = await writeTempSchema({ anyOf: [] });
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.resume({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toHaveLength(0);
  });

  it('reports an unknown state of a request when the version of the CLI is not supported', async () => {
    // The receipt is read in the envelope of the CLI: a version that is not
    // supported is a receipt whose fields cannot be read, and the state of the
    // request is unknown then — never `submitted`.
    const { runner, calls } = fakeRunner(
      [{ code: 0, stdout: 'chatgpt-use 0.0.9\n', stderr: '', timedOut: false }],
      { probes: 'manual' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const state = await backend.status('req-1');

    expect(state.submission).toBe('unknown');
    expect(calls.some((c) => c.args[0] === 'status')).toBe(false);
  });

  it('refuses a cancel without a session when the version of the CLI is not supported', async () => {
    // The cancel reads the envelope of the CLI like every other operation: a
    // cancel that is sent to an unknown program cancels nothing.
    const { runner, calls } = fakeRunner(
      [{ code: 0, stdout: 'chatgpt-use 0.0.9\n', stderr: '', timedOut: false }],
      { probes: 'manual' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.cancel('req-1');

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.some((c) => c.args[0] === 'cancel')).toBe(false);
  });

  it('probes the version again when the program of the CLI is replaced', async () => {
    // The version belongs to the program that was inspected: a CLI that was
    // replaced in the meantime is a different program, and it is probed again.
    const dir = await fixtureDir('ten-x-chat-cli-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    const versionCalls: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === '--version') {
          versionCalls.push(args);
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        if (args[0] === 'ask' && args.includes('--help')) {
          return {
            code: 0,
            stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
            stderr: '',
            timedOut: false,
          };
        }
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const first = await backend.ask(request);
    expect(first.ok).toBe(true);
    expect(versionCalls).toHaveLength(1);

    // The program is replaced: another file, another version.
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0 (rebuilt)"\n');

    const second = await backend.ask(request);
    expect(second.ok).toBe(true);
    expect(versionCalls).toHaveLength(2);

    await rm(dir, { recursive: true, force: true });
  });
});

describe('the round 19 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a document under a wrapper key that misses a required key', async () => {
    // The wrapper key holds a document that the schema forbids: the rule of
    // the adapter is one rule — a record that the schema does not forbid is
    // the value — and it holds for the document under a wrapper key as well.
    // Before the fix the document was accepted because its kind was allowed.
    const schemaPath = await writeTempSchema({
      type: 'object',
      additionalProperties: false,
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { text: '{"other":1}' },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
    expect(outcome.failure.submission).toBe('submitted');
  });

  it('refuses a document under a wrapper key that carries a key a closed schema forbids', async () => {
    // The same rule, another side of it: a closed schema forbids a key it does
    // not declare, and the document under the wrapper key is judged by the
    // whole rule — not by its kind alone.
    const schemaPath = await writeTempSchema({
      type: 'object',
      additionalProperties: false,
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: JSON.stringify({
          status: 'completed',
          request_id: 'req-1',
          conversation_id: 'conv-1',
          result: { value: { ok: true, extra: 1 } },
        }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('runs the program it resolved from the shared toolchain and not the name of it', async () => {
    // The program that answers and the program whose version was checked are
    // one program: the backend resolves the name in the shared toolchain once
    // and hands the file itself to the runner. The PATH of the developer is
    // not consulted: the program runs under the account of the agent, and
    // that account has no PATH of the developer.
    const toolchain = await fixtureDir('ten-x-chat-toolchain-');
    const file = path.join(toolchain, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\nexit 0\n');
    const ofThePath = await fixtureDir('ten-x-chat-path-');
    await writeFile(path.join(ofThePath, 'chatgpt-use'), '#!/bin/sh\nexit 0\n');
    const previousPath = process.env.PATH;
    process.env.PATH = ofThePath;
    try {
      const { runner, calls } = fakeRunner([
        { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
      ]);
      const backend = createChatgptUseBackend({
        runner,
        command: 'chatgpt-use',
        toolchainDirs: [toolchain],
      });

      const outcome = await backend.ask(request);

      expect(outcome.ok).toBe(true);
      expect(calls[0]?.command).toBe(file);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await rm(toolchain, { recursive: true, force: true });
      await rm(ofThePath, { recursive: true, force: true });
    }
  });

  it('checks the version of the program it runs', async () => {
    // The probe of the version and the request go to the same file: the
    // compatibility that was established is the compatibility of the program
    // that answers.
    const toolchain = await fixtureDir('ten-x-chat-toolchain-');
    const file = path.join(toolchain, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\nexit 0\n');
    const ofThePath = await fixtureDir('ten-x-chat-path-');
    const previousPath = process.env.PATH;
    process.env.PATH = ofThePath;
    try {
      const commands: string[] = [];
      const runner: ProcessRunner = {
        run: async (command, args) => {
          commands.push(command);
          if (args[0] === '--version') {
            return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
          }
          if (args[0] === 'ask' && args.includes('--help')) {
            return {
              code: 0,
              stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
              stderr: '',
              timedOut: false,
            };
          }
          return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
        },
      };
      const backend = createChatgptUseBackend({
        runner,
        command: 'chatgpt-use',
        toolchainDirs: [toolchain],
      });

      const outcome = await backend.ask(request);

      expect(outcome.ok).toBe(true);
      expect(commands.length).toBeGreaterThan(1);
      expect(new Set(commands)).toEqual(new Set([file]));
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      await rm(toolchain, { recursive: true, force: true });
      await rm(ofThePath, { recursive: true, force: true });
    }
  });

  it('refuses a model that would be read as another flag', async () => {
    // A value of an option is checked like every other value of an option: a
    // value that starts with a dash would be read as another flag by the CLI.
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, model: '--busy' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.some((call) => call.args[0] === 'ask')).toBe(false);
  });

  it('refuses a model that carries a control character', async () => {
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, model: 'gpt\n5' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.some((call) => call.args[0] === 'ask')).toBe(false);
  });

  it('refuses an attachment that would be read as another flag', async () => {
    // The path of an attachment is a value of an option as well: a path that
    // starts with a dash is a flag for the CLI, not a file.
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, attachments: ['--busy'] });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.some((call) => call.args[0] === 'ask')).toBe(false);
  });

  it('refuses a resume whose model would be read as another flag', async () => {
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.resume({ ...request, model: '--busy' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.some((call) => call.args[0] === 'resume')).toBe(false);
  });

  it('accepts a schema whose branch forbids nothing', async () => {
    // `true` is a schema of JSON Schema that forbids nothing: the branch is
    // carried by every value, and the request is sent.
    const schemaPath = await writeTempSchema({ anyOf: [true] });
    const { runner } = fakeRunner([
      {
        code: 0,
        stdout: completedValue({ ok: true }),
        stderr: '',
        timedOut: false,
      },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
  });

  it('refuses a schema whose branch accepts nothing', async () => {
    // `false` is a schema of JSON Schema that accepts nothing: the schema is
    // no schema the CLI can validate, and the request is refused before it is
    // sent.
    const schemaPath = await writeTempSchema({ anyOf: [false] });
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toHaveLength(0);
  });

  it('uses the answer of the probe of the program that replaced the old one', async () => {
    // The version belongs to the program that was inspected: a CLI that was
    // replaced in the meantime is a different program, it is probed again, and
    // the answer of the new probe is the answer that counts.
    const dir = await fixtureDir('ten-x-chat-cli-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the first program');
    let version = 'chatgpt-use 0.1.0\n';
    const versionCalls: string[] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === '--version') {
          versionCalls.push(args.join(' '));
          return { code: 0, stdout: version, stderr: '', timedOut: false };
        }
        if (args[0] === 'ask' && args.includes('--help')) {
          return {
            code: 0,
            stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
            stderr: '',
            timedOut: false,
          };
        }
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const first = await backend.ask(request);
    expect(first.ok).toBe(true);
    expect(versionCalls).toHaveLength(1);

    // The program is replaced by another one — another file, another version.
    await writeFile(file, 'the second program, another version');
    version = 'chatgpt-use 0.0.9\n';

    const second = await backend.ask(request);

    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.failure.kind).toBe('rejected');
    expect(second.failure.submission).toBe('not_submitted');
    expect(versionCalls).toHaveLength(2);

    await rm(dir, { recursive: true, force: true });
  });

  it('refuses a resume whose version of the CLI is not supported', async () => {
    // The version is checked for every operation: a resume that is sent to an
    // unknown program continues nothing.
    const { runner, calls } = fakeRunner(
      [{ code: 0, stdout: 'chatgpt-use 0.0.9\n', stderr: '', timedOut: false }],
      { probes: 'manual' },
    );
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.resume(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.some((call) => call.args[0] === 'resume')).toBe(false);
  });

  it('refuses the emergency cancel of an interrupted request when the program is not supported', async () => {
    // The cancel of an interrupted request is sent to the program of the CLI:
    // a program that is not supported any more cancels nothing, and the turn
    // of the model keeps the account of ChatGPT against every other run.
    const dir = await fixtureDir('ten-x-chat-cli-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the first program');
    let version = 'chatgpt-use 0.1.0\n';
    let release: (() => void) | undefined;
    let started: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const askStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const calls: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === '--version') {
          return { code: 0, stdout: version, stderr: '', timedOut: false };
        }
        if (args[0] === 'ask' && args.includes('--help')) {
          return {
            code: 0,
            stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
            stderr: '',
            timedOut: false,
          };
        }
        calls.push(args);
        if (args[0] === 'ask') {
          started?.();
          await held;
        }
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });
    const controller = new AbortController();

    const pending = backend.ask({ ...request, signal: controller.signal });
    await askStarted;
    // The program of the CLI is replaced by one that is not supported.
    await writeFile(file, 'the second program, another version');
    version = 'chatgpt-use 0.0.9\n';
    controller.abort();
    release?.();
    const outcome = await pending;

    expect(outcome.ok).toBe(false);
    // The cancel was not sent to a program that cannot cancel anything.
    expect(calls.some((args) => args[0] === 'cancel')).toBe(false);

    await rm(dir, { recursive: true, force: true });
  });
});

describe('the round 20 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('starts the program through the descriptor of the file it inspected', async () => {
    // The program of the CLI is bound to the file that was opened: the runner
    // receives the descriptor of that file, so the child starts the file it
    // holds and not the name that points at it. A program that is replaced at
    // its path between the inspection and the start does not run.
    const dir = await fixtureDir('ten-x-chat-program-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the program of the CLI');
    const descriptors: number[] = [];
    // The descriptor lives as long as the operation, so the file it holds is
    // read while the operation runs.
    let held = '';
    const runner: ProcessRunner = {
      run: async (_command, args, options) => {
        if (options?.execFd !== undefined) {
          descriptors.push(options.execFd);
          if (held === '') held = await readFile(`/proc/self/fd/${options.execFd}`, 'utf8');
        }
        if (isProbe(args)) return probeAnswer(args);
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(true);
    expect(descriptors.length).toBeGreaterThan(0);
    // The descriptor holds the file the backend inspected.
    expect(held).toBe('the program of the CLI');
    await rm(dir, { recursive: true, force: true });
  });

  it('accepts a schema whose branch accepts nothing beside a branch it can satisfy', async () => {
    // `false` is a branch that no value carries: it is no branch of the group.
    // It does not make the group impossible either — a group that holds a
    // branch that can be satisfied beside it is still satisfiable, and such a
    // schema is a schema the CLI can validate.
    const schemaPath = await writeTempSchema({
      anyOf: [false, { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }],
    });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
    expect(calls.some((call) => call.args[0] === 'ask')).toBe(true);
  });

  it('refuses a project name that the CLI would read as another option', async () => {
    // The name of a project is a value of an option as well: it is read from
    // the configuration of the CLI, and a name that starts with a dash would
    // be read as another flag. It is refused before any process starts.
    const dir = await fixtureDir('ten-x-chat-projects-');
    const projectsPath = path.join(dir, 'projects.json');
    await writeFile(projectsPath, JSON.stringify({ '-help': 'g-p-1' }));
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({
      runner,
      projectsPath,
      command: await fixtureProgram(),
    });

    const outcome = await backend.ask({ ...request, chatgptProject: '-help' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toHaveLength(0);
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the help of the program that replaced the old one', async () => {
    // The help belongs to the program it was read from: a CLI that was
    // replaced advertises the flags of another CLI, and the cached help of
    // the old one must not be used for it.
    const dir = await fixtureDir('ten-x-chat-program-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the first program');
    const helpCalls: string[] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === '--version') {
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        if (args[1] === '--help') {
          helpCalls.push(args[0]);
          return {
            code: 0,
            stdout: helpFor(args[0], ['--session', '--output-schema', '--json']),
            stderr: '',
            timedOut: false,
          };
        }
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    // The request names a flag of the CLI, so the help is read.
    await backend.ask({ ...request, chatgptSession: 'session-a' });
    expect(helpCalls).toEqual(['ask']);

    // The program is replaced by another file — a new inode behind the same
    // path.
    const other = path.join(dir, 'other');
    await writeFile(other, 'the second program');
    await rename(other, file);

    await backend.ask({ ...request, requestId: 'req-2', chatgptSession: 'session-a' });
    expect(helpCalls).toEqual(['ask', 'ask']);
    await rm(dir, { recursive: true, force: true });
  });

  it('runs one turn of the account at a time, whatever the session names', async () => {
    // The concurrency of ChatGPT is 1 for the account: two requests of two
    // sessions of one backend must not run at the same time. The session
    // isolates the tab, not the turn.
    let active = 0;
    let maxActive = 0;
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (id === 'req-1') await held;
        active -= 1;
        return { code: 0, stdout: completed('ok', id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });
    const account = getSharedRequestQueue(CHATGPT_USE_ACCOUNT_KEY);

    const first = backend.ask({ ...request, chatgptSession: 'session-a' });
    const second = backend.ask({ ...request, requestId: 'req-2', chatgptSession: 'session-b' });
    // The second turn waits for the slot of the account.
    await until(() => account.waiting === 1);
    release?.();
    const [one, two] = await Promise.all([first, second]);

    expect(one.ok).toBe(true);
    expect(two.ok).toBe(true);
    expect(maxActive).toBe(1);
  });

  it('sees the replacement of the program even when the file keeps its size and its time', async () => {
    // The identity of the program is the file itself: the inode is what tells
    // an atomic replacement from the file that was there before. A
    // replacement that keeps the size and the modification time of the old
    // file is still another file, and the CLI is probed again.
    const dir = await fixtureDir('ten-x-chat-program-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the first program');
    // A round moment: the replacement keeps it exactly.
    const moment = new Date(1_700_000_000_000);
    await utimes(file, moment, moment);
    let version = 'chatgpt-use 0.1.0\n';
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === '--version') {
          return { code: 0, stdout: version, stderr: '', timedOut: false };
        }
        if (args[1] === '--help') {
          return {
            code: 0,
            stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
            stderr: '',
            timedOut: false,
          };
        }
        return { code: 0, stdout: completed('ok'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    expect((await backend.ask(request)).ok).toBe(true);

    // Another file of the same size and of the same moment, put at the path
    // of the program by an atomic rename.
    const other = path.join(dir, 'other');
    await writeFile(other, 'the first program');
    await utimes(other, moment, moment);
    const original = await stat(file);
    const replacement = await stat(other);
    expect(replacement.size).toBe(original.size);
    expect(replacement.mtimeMs).toBe(original.mtimeMs);
    expect(replacement.ino).not.toBe(original.ino);
    await rename(other, file);
    version = 'chatgpt-use 0.0.9\n';

    const outcome = await backend.ask({ ...request, requestId: 'req-2' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.message).toContain('0.0.9');
    await rm(dir, { recursive: true, force: true });
  });
});

describe('the round 21 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a program of the CLI that cannot be opened', async () => {
    // A program that is executable but not readable would be started by its
    // path, and the file that answers would not be the file that was
    // inspected. The operation is refused instead of being run against a
    // program nobody checked.
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const dir = await fixtureDir('ten-x-chat-program-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the program of the CLI');
    await chmod(file, 0o111);
    let started = 0;
    const runner: ProcessRunner = {
      run: async () => {
        started += 1;
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('unavailable');
    expect(outcome.failure.submission).toBe('not_submitted');
    // No process of the CLI was started at all.
    expect(started).toBe(0);
    await chmod(file, 0o600).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses a program of the CLI that was changed while it was inspected', async () => {
    // The descriptor pins the inode of the program, not its contents: a
    // program that is written in place keeps its inode, its size and even its
    // modification time. The contents are what tell the two apart, and a
    // program that changed is not run.
    const dir = await fixtureDir('ten-x-chat-program-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the first program');
    // A round moment: the change keeps it exactly.
    const moment = new Date(1_700_000_000_000);
    await utimes(file, moment, moment);
    let changed = false;
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) {
          if (args[0] === 'ask' && args[1] === '--help') {
            // The program is changed in place between the probes and the run.
            await writeFile(file, 'the other program');
            await utimes(file, moment, moment);
            changed = true;
          }
          return probeAnswer(args);
        }
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const outcome = await backend.ask({ ...request, chatgptSession: 'session-a' });

    expect(changed).toBe(true);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    await rm(dir, { recursive: true, force: true });
  });

  it('does not trust the answer of a program that was changed while it answered', async () => {
    // The program is changed while the run is going: the answer that came is
    // the answer of a program nobody checked, and it is not trusted.
    const dir = await fixtureDir('ten-x-chat-program-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the first program');
    const moment = new Date(1_700_000_000_000);
    await utimes(file, moment, moment);
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        await writeFile(file, 'the other program');
        await utimes(file, moment, moment);
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
    // The run started, but whether its request reached ChatGPT is not
    // something the adapter can read from a program it does not trust: the
    // submission is `unknown`, and a caller must not resubmit it.
    expect(outcome.failure.submission).toBe('unknown');
    await rm(dir, { recursive: true, force: true });
  });

  it('checks the version and reads the receipt of one program', async () => {
    // The check of the version and the read of the receipt share one program:
    // a CLI that is replaced between them is not run at all — the file that
    // answers is the file whose version was checked.
    const dir = await fixtureDir('ten-x-chat-program-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the first program');
    const other = path.join(dir, 'other');
    await writeFile(other, 'the second program');
    const held: string[] = [];
    const runner: ProcessRunner = {
      run: async (_command, args, options) => {
        if (options?.execFd !== undefined) {
          held.push(await readFile(`/proc/self/fd/${options.execFd}`, 'utf8'));
        }
        if (args[0] === '--version') {
          // The program is replaced while its version is checked.
          await rename(other, file);
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        return {
          code: 0,
          stdout: JSON.stringify({ request_id: 'req-1', submitted: 'yes', state: 'completed' }),
          stderr: '',
          timedOut: false,
        };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const receipt = await backend.status('req-1');

    expect(receipt.submission).toBe('submitted');
    // Every process of the operation started the file that was checked.
    expect(held.length).toBeGreaterThan(1);
    expect(held.every((content) => content === 'the first program')).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses a schema that forbids every value', async () => {
    // A part of a conjunction that forbids every value forbids every value
    // of the whole schema: no answer can carry it, and the turn of the model
    // is not spent on it.
    const schemaPath = await writeTempSchema({ type: 'object', allOf: [false] });
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toHaveLength(0);
  });

  it('refuses a schema whose required property carries an impossible composition', async () => {
    // A required property has to be there: a property whose schema forbids
    // every value makes the whole schema impossible.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['ok'],
      properties: { ok: { oneOf: [] } },
    });
    const { runner, calls } = fakeRunner([]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toHaveLength(0);
  });

  it('accepts a schema whose optional property carries an impossible composition', async () => {
    // A property the schema does not require may be left out: a schema that
    // forbids it is not a schema nobody can satisfy.
    const schemaPath = await writeTempSchema({
      type: 'object',
      properties: { ok: { type: 'boolean' }, note: { oneOf: [] } },
    });
    const { runner } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
  });
});

describe('the round 23 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  /** A real program of the CLI in a private directory. */
  async function programIn(dir: string, name = 'chatgpt-use'): Promise<string> {
    const file = path.join(dir, name);
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    return file;
  }

  it('refuses a program of the CLI that is not there', async () => {
    // A program that is not there is not run by its path: a file that appears
    // at that path afterwards would be started without ever being inspected.
    const dir = await fixtureDir('ten-x-chat-missing-');
    const file = path.join(dir, 'chatgpt-use');
    let started = 0;
    const runner: ProcessRunner = {
      run: async () => {
        started += 1;
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    try {
      const outcome = await backend.ask(request);

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('unavailable');
      expect(outcome.failure.submission).toBe('not_submitted');
      // Nothing was started against a program nobody inspected.
      expect(started).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a resume from a program of the CLI that is not there', async () => {
    // The refusal of the program is the refusal of every operation, not of
    // `ask` alone: a resume is a read of a reply, and it is still a read from
    // a program that has to be the one that was inspected.
    const dir = await fixtureDir('ten-x-chat-missing-');
    const file = path.join(dir, 'chatgpt-use');
    let started = 0;
    const runner: ProcessRunner = {
      run: async () => {
        started += 1;
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    try {
      const outcome = await backend.resume({ ...request, chatgptSession: 'session-a' });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('unavailable');
      expect(outcome.failure.submission).toBe('not_submitted');
      expect(started).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not trust a resume from a program that was changed while it answered', async () => {
    // The rule of the round is one rule for every operation: a program that
    // was changed while it answered does not answer the question the caller
    // asked, and a resume is no exception.
    const dir = await fixtureDir('ten-x-chat-resume-');
    const file = await programIn(dir);
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        // The program is written in place while the resume waits for the
        // reply: the inode stays the same, and only its contents change.
        await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0 changed"\n');
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    try {
      const outcome = await backend.resume({ ...request, chatgptSession: 'session-a' });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('invalid_output');
      expect(outcome.failure.submission).toBe('unknown');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not read a receipt from a program that was changed while it answered', async () => {
    // A receipt read by a program that changed under the read says nothing
    // about the request: the state of the request is unknown, never submitted.
    const dir = await fixtureDir('ten-x-chat-status-');
    const file = await programIn(dir);
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        // Written in place: the inode stays, the contents change.
        await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0 changed"\n');
        return {
          code: 0,
          stdout: JSON.stringify({ request_id: 'req-1', submitted: 'yes', state: 'completed' }),
          stderr: '',
          timedOut: false,
        };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    try {
      const receipt = await backend.status('req-1');

      expect(receipt.submission).toBe('unknown');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not trust a cancel from a program that was changed while it answered', async () => {
    // A cancel that a changed program reports is a cancel nobody established.
    const dir = await fixtureDir('ten-x-chat-cancel-');
    const file = await programIn(dir);
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        // Written in place: the inode stays, the contents change.
        await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0 changed"\n');
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    try {
      const outcome = await backend.cancel('req-1', { chatgptSession: 'session-a' });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('invalid_output');
      expect(outcome.failure.submission).toBe('unknown');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('says that an emergency cancel was not established', async () => {
    // The emergency cancel is best-effort, but it is not silent: when the
    // cancel cannot be established, the failure of the cancelled request says
    // so instead of reporting a cancel that did not happen.
    const dir = await fixtureDir('ten-x-chat-emergency-');
    const file = await programIn(dir);
    let cancelled = false;
    let askStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      askStarted = resolve;
    });
    const runner: ProcessRunner = {
      run: async (_command, args, options) => {
        if (isProbe(args)) return probeAnswer(args);
        if (args[0] === 'cancel') {
          // The program is written in place while the cancel answers: the
          // inode stays, and the cancel is not established.
          cancelled = true;
          await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0 changed"\n');
          return { code: 0, stdout: '', stderr: '', timedOut: false };
        }
        askStarted?.();
        // The turn of the model runs until the abort of the request. The runner
        // of the process reports a cancelled run the way the real one does: the
        // process started and was killed, so the report is `cancelled`.
        return new Promise<ProcessResult>((resolve) => {
          options?.signal?.addEventListener(
            'abort',
            () =>
              resolve({
                code: null,
                stdout: '',
                stderr: 'aborted',
                timedOut: false,
                cancelled: true,
              }),
            { once: true },
          );
        });
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });
    const controller = new AbortController();
    const pending = backend.ask({
      ...request,
      chatgptSession: 'session-a',
      signal: controller.signal,
      timeoutMs: 60_000,
    });
    await started;
    controller.abort();

    try {
      const outcome = await pending;

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('cancelled');
      expect(outcome.failure.message).toContain('was not established');
      // The request did reach the model and the cancel that was supposed to
      // stop it is not established: the state is `submitted`, the strongest
      // and the most dangerous of the three — a caller must not resubmit it.
      expect(outcome.failure.submission).toBe('submitted');
      // The cancel itself was attempted; its answer is what is not trusted.
      expect(cancelled).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a schema that forbids every value inside a nested composition', async () => {
    // The rule holds through the branch of the interpreter that does not read
    // a nested composition: such a schema has no shape, and a schema nobody
    // can satisfy is still a schema nobody can satisfy.
    const schemaPath = await writeTempSchema({
      allOf: [{ oneOf: [{ type: 'object' }, { type: 'string' }] }],
      required: ['ok'],
      properties: { ok: { oneOf: [] } },
    });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(0);
  });

  it('passes the schema of an accepted request and keeps its structured value', async () => {
    // The positive control of the impossible-schema rule: a schema an answer
    // can carry is sent, and the validated value is the value of the answer.
    const schemaPath = await writeTempSchema({
      type: 'object',
      properties: { ok: { type: 'boolean' }, note: { oneOf: [] } },
    });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
    const asks = calls.filter((call) => call.args[0] === 'ask');
    expect(asks).toHaveLength(1);
    expect(asks[0]?.args[asks[0].args.indexOf('--output-schema') + 1]).toBe(schemaPath);
  });
});

describe('the round 24 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('inspects the program between the probe of the version and the run', async () => {
    // The check of the contents sits as close to the start of the child as the
    // adapter can put it — after the probe of the version, not before it. A
    // check that is skipped because an earlier probe already passed would
    // widen the window between the last check and the `execve` to the whole of
    // that probe, and a program written in place in that window would answer.
    const dir = await fixtureDir('ten-x-chat-window-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    let asked = 0;
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === '--version') {
          // The program is written in place while its version is checked: the
          // probe passed, and the program that is about to answer is not the
          // program that was checked.
          await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0 changed"\n');
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        if (isProbe(args)) return probeAnswer(args);
        asked += 1;
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    try {
      const outcome = await backend.ask(request);

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('rejected');
      expect(outcome.failure.submission).toBe('not_submitted');
      // The changed program never received the request.
      expect(asked).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 25 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a closed schema that requires a key it does not declare', async () => {
    // A closed schema forbids every key it does not declare. A required
    // property it does not declare is a key that has to be there and cannot be
    // there: no answer can carry such a schema, and the request is refused
    // before the turn of the model is spent.
    const schemaPath = await writeTempSchema({
      type: 'object',
      additionalProperties: false,
      required: ['result'],
    });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(0);
  });

  it('still sends a schema that requires an undeclared key beside declared ones', async () => {
    // An open schema declares nothing about a key it does not name, so a
    // required key it does not name is not a key the schema forbids.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['ok'],
    });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(1);
  });

  it('still sends a closed schema whose required key is declared', async () => {
    // The positive control: a closed schema whose required key it declares is
    // a schema an answer can carry, and it is sent.
    const schemaPath = await writeTempSchema({
      type: 'object',
      additionalProperties: false,
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ ok: true });
    expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(1);
  });
});

describe('the abort of a queued request', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('keeps the unknown submission of a request whose backend did not establish it', async () => {
    // The queue rewrites the outcome of an aborted request into `cancelled`. It
    // rewrites the kind, never the state of the request: a backend that could
    // not establish that the request reached the model leaves it `unknown`, and
    // the queue must not upgrade it to `submitted` — that would tell a caller
    // the request was sent when nobody knows it was.
    const queue = createRequestQueue(1);
    const controller = new AbortController();
    let started: (() => void) | undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = queue.enqueue(
      { requestId: 'req-1', prompt: 'hello', signal: controller.signal },
      async () => {
        started?.();
        // The backend answers with a failure whose state it did not establish.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return {
          ok: false as const,
          failure: {
            kind: 'invalid_output' as const,
            message: 'the answer of the CLI is not usable',
            submission: 'unknown' as const,
          },
        };
      },
      { onActiveAbort: async () => undefined },
    );
    await running;
    controller.abort();

    const outcome = await pending;

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('cancelled');
    expect(outcome.failure.submission).toBe('unknown');
  });

  it('keeps the not_submitted state of a request that never ran', async () => {
    // The other end of the same rule: a request the backend reports as never
    // submitted stays `not_submitted`, and a caller may send it again.
    const queue = createRequestQueue(1);
    const controller = new AbortController();
    let started: (() => void) | undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = queue.enqueue(
      { requestId: 'req-1', prompt: 'hello', signal: controller.signal },
      async () => {
        started?.();
        await new Promise((resolve) => setTimeout(resolve, 5));
        return {
          ok: false as const,
          failure: {
            kind: 'rejected' as const,
            message: 'the request was refused before it ran',
            submission: 'not_submitted' as const,
          },
        };
      },
      { onActiveAbort: async () => undefined },
    );
    await running;
    controller.abort();

    const outcome = await pending;

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('cancelled');
    expect(outcome.failure.submission).toBe('not_submitted');
  });
});

describe('the round 27 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a root schema that accepts nothing', async () => {
    // `false` is a JSON Schema that no value carries. It is not an object, so
    // it must be read before the interpreter decides that a schema which is
    // not a record describes no shape: the request is refused before the turn
    // of the model is spent.
    const schemaPath = await writeTempSchema(false as unknown as Record<string, unknown>);
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(0);
  });

  it('still sends a root schema that forbids nothing', async () => {
    // `true` forbids nothing and describes no shape: the record the CLI
    // validated is the value, and the request is sent.
    const schemaPath = await writeTempSchema(true as unknown as Record<string, unknown>);
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(1);
  });
});

describe('the round 28 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a resume from a program that cannot be inspected', async () => {
    // The refusal of the program is the refusal of every operation that starts
    // a process, and `resume` starts one. A program that exists but cannot be
    // read would be started by its path, so the operation refuses itself
    // instead — with the same failure `ask` reports.
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const dir = await fixtureDir('ten-x-chat-resume-unreadable-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, 'the program of the CLI');
    await chmod(file, 0o111);
    let started = 0;
    const runner: ProcessRunner = {
      run: async () => {
        started += 1;
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    try {
      const outcome = await backend.resume({ ...request, chatgptSession: 'session-a' });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('unavailable');
      expect(outcome.failure.submission).toBe('not_submitted');
      expect(started).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 31 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('never reports a started run as not submitted when its program cannot be checked', async () => {
    // The child started and answered. The check of its contents that follows
    // the run throws — an I/O error on the descriptor. The answer is not
    // trusted, but the request may have reached the model: the state is
    // `unknown`, and never `not_submitted`, which would invite a caller to
    // send the same request a second time.
    const dir = await fixtureDir('ten-x-chat-check-threw-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    let asked = 0;
    // Set when the actual request has run — the probes run the same way, and
    // the check has to fail only after the request itself.
    let afterTheAsk = false;
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        asked += 1;
        afterTheAsk = true;
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      checkProgram: async () => {
        // The check before the run passes, so the child starts. The check
        // after it cannot be made at all.
        if (afterTheAsk) throw new Error('the descriptor of the program could not be read');
        return true;
      },
    });

    try {
      const outcome = await backend.ask(request);

      expect(asked).toBe(1);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('invalid_output');
      expect(outcome.failure.submission).toBe('unknown');
      // The request was not sent a second time.
      expect(asked).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 33 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('never reports a resumed run as one that never ran when its program cannot be checked', async () => {
    // The two phases of a run hold for `resume` as well: the reply was read
    // from a program whose contents cannot be checked, so it is not trusted,
    // and the request is `unknown` — never `not_submitted`, which would invite
    // a caller to send the request again.
    const dir = await fixtureDir('ten-x-chat-resume-threw-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    let afterTheResume = false;
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        afterTheResume = true;
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      checkProgram: async () => {
        if (afterTheResume) throw new Error('the descriptor of the program could not be read');
        return true;
      },
    });

    try {
      const outcome = await backend.resume({ ...request, chatgptSession: 'session-a' });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('invalid_output');
      expect(outcome.failure.submission).toBe('unknown');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('sends the request of the started run once and with the flags of the request', async () => {
    // The test of the two phases asserts the outcome; this one asserts the
    // argv of the run it made, so a regression that dropped the session or the
    // schema of the request would not pass unnoticed.
    const schemaPath = await writeTempSchema({
      type: 'object',
      required: ['ok'],
      properties: { ok: { type: 'boolean' } },
    });
    const dir = await fixtureDir('ten-x-chat-argv-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    const asks: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        asks.push([...args]);
        return { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      checkProgram: async () => true,
    });

    try {
      const outcome = await backend.ask({
        ...request,
        chatgptSession: 'session-a',
        outputSchemaPath: schemaPath,
      });

      expect(outcome.ok).toBe(true);
      expect(asks).toHaveLength(1);
      const argv = asks[0] ?? [];
      expect(argv[argv.indexOf('--session') + 1]).toBe('session-a');
      expect(argv[argv.indexOf('--output-schema') + 1]).toBe(schemaPath);
      expect(argv[argv.indexOf('--request-id') + 1]).toBe('req-1');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 35 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a missing program on a platform that starts it by its path', async () => {
    // Without descriptor execution the guarantee of the contents is the weaker
    // one, but the rule that a program has to be there does not weaken with
    // it: a file that appears at the resolved path afterwards would be started
    // by its path without ever being inspected.
    const dir = await fixtureDir('ten-x-chat-path-fallback-');
    const file = path.join(dir, 'chatgpt-use');
    let started = 0;
    const runner: ProcessRunner = {
      run: async () => {
        started += 1;
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      descriptorExecution: false,
    });

    try {
      const outcome = await backend.ask(request);

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('unavailable');
      expect(outcome.failure.submission).toBe('not_submitted');
      expect(started).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('still runs a program that is there on a platform that starts it by its path', async () => {
    // The positive control of the rule: a program that exists is opened by its
    // path, and the request runs.
    const dir = await fixtureDir('ten-x-chat-path-present-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      descriptorExecution: false,
    });

    try {
      const outcome = await backend.ask(request);

      expect(outcome.ok).toBe(true);
      expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(1);
      // The run is bound to the path: there is no descriptor to hand over.
      expect(calls.some((call) => call.execFd !== undefined)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 37 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a request whose program cannot be checked before it is started', async () => {
    // The check before the run sits between the program and the child. A check
    // that cannot be made did not pass: nothing runs against a program nobody
    // inspected, and the request was never submitted — the state a caller may
    // safely act on, instead of an unknown one that would leak into the queue.
    const dir = await fixtureDir('ten-x-chat-precheck-threw-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    let started = 0;
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (isProbe(args)) return probeAnswer(args);
        started += 1;
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    let checks = 0;
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      checkProgram: async () => {
        checks += 1;
        // The check around the request itself cannot be made. The probes run
        // their own checks first, and they pass.
        if (checks > 2) throw new Error('the descriptor of the program could not be read');
        return true;
      },
    });

    try {
      const outcome = await backend.ask(request);

      expect(started).toBe(0);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('rejected');
      expect(outcome.failure.submission).toBe('not_submitted');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 38 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a path-based program that was changed before it runs', async () => {
    // Without a descriptor the check reads the identity of the path: a program
    // that was replaced in the meantime is reported instead of being trusted.
    // It is the weaker guarantee of the platform, and it is not "no check".
    const dir = await fixtureDir('ten-x-chat-path-changed-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    let asked = 0;
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === '--version') {
          // The program is replaced while its version is checked.
          await rm(file, { force: true });
          await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0 changed"\n');
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        if (isProbe(args)) return probeAnswer(args);
        asked += 1;
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      descriptorExecution: false,
    });

    try {
      const outcome = await backend.ask(request);

      expect(asked).toBe(0);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('rejected');
      expect(outcome.failure.submission).toBe('not_submitted');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('runs a path-based program that did not change', async () => {
    // The positive control: a program that is the one that was inspected runs.
    const dir = await fixtureDir('ten-x-chat-path-same-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      descriptorExecution: false,
    });

    try {
      const outcome = await backend.ask(request);

      expect(outcome.ok).toBe(true);
      expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 42 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a path-based program written in place with the same size and moment', async () => {
    // The platform without a descriptor starts the program by its name, but the
    // check of its contents is still the hash of the file: a write in place
    // that keeps the inode, the size and even the modification time is what the
    // hash catches and the metadata does not.
    const dir = await fixtureDir('ten-x-chat-path-inplace-');
    const file = path.join(dir, 'chatgpt-use');
    const original = '#!/bin/sh\necho "chatgpt-use 0.1.0"\n';
    await writeFile(file, original);
    const moment = new Date(1_700_000_000_000);
    await utimes(file, moment, moment);
    let asked = 0;
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === '--version') {
          // The program is written in place: same inode, same size, and the
          // modification time is put back to what it was.
          await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.0.9"\n');
          await utimes(file, moment, moment);
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        if (isProbe(args)) return probeAnswer(args);
        asked += 1;
        return { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      descriptorExecution: false,
    });

    try {
      const outcome = await backend.ask(request);

      expect(asked).toBe(0);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('rejected');
      expect(outcome.failure.submission).toBe('not_submitted');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 44 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a path-based program whose contents cannot be read', async () => {
    // The platform without a descriptor starts the program by its name, and the
    // check of its contents is the hash of the file. A file that cannot be read
    // has no hash, and a check that fell back to the metadata would compare the
    // very fields a write in place keeps — it would say "unchanged" about a
    // program nobody inspected. The operation is refused instead.
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const dir = await fixtureDir('ten-x-chat-path-unreadable-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    await chmod(file, 0o111);
    let started = 0;
    const runner: ProcessRunner = {
      run: async () => {
        started += 1;
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      descriptorExecution: false,
    });

    try {
      const outcome = await backend.ask(request);

      expect(started).toBe(0);
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('unavailable');
      expect(outcome.failure.submission).toBe('not_submitted');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 45 fixes of the ChatGPT backend', () => {
  afterEach(async () => {
    resetSharedRequestQueues();
  });

  it('keys the version cache by the contents on the path-based platform', async () => {
    // The caches of the version and of the help are keyed by the identity of
    // the program. On the platform without a descriptor the identity carries
    // the hash of the contents, so a program written in place — same inode,
    // same size, same moment — is a different program: the compatibility
    // answer of the old contents is never reused for the new ones.
    const dir = await fixtureDir('ten-x-chat-path-cache-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    const moment = new Date(1_700_000_000_000);
    await utimes(file, moment, moment);
    let versionProbes = 0;
    let asked = 0;
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        if (args[0] === '--version') {
          versionProbes += 1;
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        if (isProbe(args)) return probeAnswer(args);
        asked += 1;
        const id = args[args.indexOf('--request-id') + 1] ?? 'req-1';
        return { code: 0, stdout: completed('the answer', id), stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({
      runner,
      command: file,
      descriptorExecution: false,
    });

    try {
      expect((await backend.ask(request)).ok).toBe(true);
      const probesOfTheFirstProgram = versionProbes;

      // Between the two requests the program is written in place: the same
      // inode, the same size, and the moment is put back — the metadata alone
      // would call it the same program.
      await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.0.9"\n');
      await utimes(file, moment, moment);

      // The second request is a request of a program whose contents were never
      // probed: it is probed again, and the answer of the old contents is not
      // reused.
      expect((await backend.ask({ ...request, requestId: 'req-2' })).ok).toBe(true);
      expect(versionProbes).toBeGreaterThan(probesOfTheFirstProgram);
      expect(asked).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the round 47 fixes of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a oneOf whose branches all forbid nothing', async () => {
    // `oneOf` demands exactly one matching branch. Two branches that forbid
    // nothing are carried by every value together, so no value carries exactly
    // one of them: the schema forbids every value, and the request is refused
    // before a turn of the model is spent.
    const schemaPath = await writeTempSchema({ type: 'object', oneOf: [true, true] });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('rejected');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(0);
  });

  it('still sends an anyOf whose branches all forbid nothing', async () => {
    // `anyOf` demands at least one matching branch: a value carries such a
    // group, and the request is sent. It is the control of the rule above.
    const schemaPath = await writeTempSchema({ type: 'object', anyOf: [true, true] });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(1);
  });

  it('still sends a oneOf whose branches are shaped', async () => {
    // The exactly-one rule is read only where it cannot be wrong: two shaped
    // branches may still be disjoint, so the schema is sent.
    const schemaPath = await writeTempSchema({
      type: 'object',
      oneOf: [
        { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } },
        { type: 'object', required: ['note'], properties: { note: { type: 'string' } } },
      ],
    });
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, outputSchemaPath: schemaPath });

    expect(outcome.ok).toBe(true);
    expect(calls.filter((call) => call.args[0] === 'ask')).toHaveLength(1);
  });
});

describe('the project context of a request of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('runs the CLI in the directory of the request', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    const outcome = await backend.ask({ ...request, cwd: '/work/tree' });

    expect(outcome.ok).toBe(true);
    // The worktree of the Issue of the run is the project context of the
    // request: the CLI runs there, not in the directory of the shell.
    expect(calls[0]?.cwd).toBe('/work/tree');
  });

  it('names no directory when the request names none', async () => {
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({ runner, command: await fixtureProgram() });

    await backend.ask(request);

    expect(calls[0]?.cwd).toBeUndefined();
  });
});
describe('the program of the shared toolchain', () => {
  it('is looked for in the toolchain and not in the PATH of the developer', async () => {
    const empty = await fixtureDir('ten-x-chat-toolchain-empty-');
    const full = await fixtureDir('ten-x-chat-toolchain-full-');
    await writeFile(path.join(full, 'chatgpt-use'), '#!/bin/sh\nexit 0\n');

    try {
      // The first directory of the toolchain that holds the program is the
      // one that answers: a program installed twice is the one of the
      // toolchain of the host, and the doctor checks that same file.
      expect(await resolveToolchainProgram('chatgpt-use', [empty, full])).toBe(
        path.join(full, 'chatgpt-use'),
      );
      expect(await resolveToolchainProgram('chatgpt-use', [empty])).toBeUndefined();
    } finally {
      await rm(empty, { recursive: true, force: true });
      await rm(full, { recursive: true, force: true });
    }
  });

  it('is not a directory that carries that name', async () => {
    const directory = await fixtureDir('ten-x-chat-toolchain-dir-');
    await mkdir(path.join(directory, 'chatgpt-use'), { recursive: true });

    try {
      expect(await resolveToolchainProgram('chatgpt-use', [directory])).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('the two kinds of run of the ChatGPT backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('runs the fixed commands of the adapter without a directory', async () => {
    const schemaPath = await writeTempSchema({ type: 'object' });
    const agentCalls: string[][] = [];
    const maintenanceCalls: string[][] = [];
    // The programs of the model run under the policy of the project of the
    // request: their runner is the one of the agent-controlled programs.
    const agent: ProcessRunner = {
      run: async (_command, args) => {
        agentCalls.push(args);
        return { code: 0, stdout: completedValue({ ok: true }), stderr: '', timedOut: false };
      },
    };
    // The fixed commands of the adapter — the version of the CLI, the help of
    // a flag — compose no model: they run under the account of the agent,
    // without the policy of a project and without a directory.
    const maintenance: ProcessRunner = {
      run: async (_command, args) => {
        maintenanceCalls.push(args);
        return probeAnswer(args);
      },
    };
    const backend = createChatgptUseBackend({
      runner: agent,
      maintenanceRunner: maintenance,
      command: await fixtureProgram(),
    });

    await backend.ask({ ...request, chatgptSession: 's1', outputSchemaPath: schemaPath });

    // The probes went through the maintenance runner.
    expect(maintenanceCalls.map((args) => args[0]).sort()).toEqual(['--version', 'ask']);
    // The request of the model went through the runner of the project.
    expect(agentCalls.map((args) => args[0])).toEqual(['ask']);
  });
});

describe('the trust of the CLI of the backend', () => {
  afterEach(() => {
    resetSharedRequestQueues();
  });

  it('refuses a CLI that another user may replace', async () => {
    // The CLI of the backend runs under the account of the agent, and the
    // home of that account holds the token of the ChatGPT account: a
    // directory that anybody may write is not a boundary, and the program
    // in it is not a program to run.
    const dir = await fixtureDir('ten-x-chat-untrusted-cli-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    // The directory of the program is writable by another user.
    await chmod(dir, 0o777);
    const calls: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        calls.push(args);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('unavailable');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(outcome.failure.message).toMatch(/may be replaced/);
    // Not one call of the CLI: not the request, not the probe of the
    // version, not the help of a flag — the trust is settled before the
    // program is asked anything.
    expect(calls).toEqual([]);
  });

  it('refuses an absolute command that names a program nobody may replace', async () => {
    // The check follows the program and not the way it was named: a command
    // that carries a path is that path, and the file it names is checked
    // the same way.
    const dir = await fixtureDir('ten-x-chat-untrusted-command-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    // The file itself is writable by another user.
    await chmod(file, 0o666);
    const calls: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        calls.push(args);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('unavailable');
    expect(outcome.failure.message).toMatch(/may be replaced/);
    expect(calls).toEqual([]);
  });

  it('refuses a resume from a program that another user may replace', async () => {
    // The refusal of the program is the refusal of every operation: a
    // resume is a read of a reply, and it is still a read from a program
    // that has to be trusted.
    const dir = await fixtureDir('ten-x-chat-untrusted-resume-');
    const file = path.join(dir, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    await chmod(dir, 0o777);
    const calls: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        calls.push(args);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const backend = createChatgptUseBackend({ runner, command: file });

    const outcome = await backend.resume({ ...request, chatgptSession: 'session-a' });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('unavailable');
    expect(outcome.failure.submission).toBe('not_submitted');
    expect(calls).toEqual([]);
  });

  it('runs the CLI of the shared toolchain that nobody may replace', async () => {
    // The positive case: the program of the shared toolchain is trusted —
    // the file, and every directory of its path, is one that no other user
    // may write — and the backend runs it.
    const toolchain = await fixtureDir('ten-x-chat-trusted-toolchain-');
    const file = path.join(toolchain, 'chatgpt-use');
    await writeFile(file, '#!/bin/sh\nexit 0\n');
    const { runner, calls } = fakeRunner([
      { code: 0, stdout: completed('the answer'), stderr: '', timedOut: false },
    ]);
    const backend = createChatgptUseBackend({
      runner,
      command: 'chatgpt-use',
      toolchainDirs: [toolchain],
    });

    const outcome = await backend.ask(request);

    expect(outcome.ok).toBe(true);
    expect(calls[0]?.command).toBe(file);
  });
});
