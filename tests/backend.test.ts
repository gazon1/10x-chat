import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHATGPT_DEFAULT_MODEL } from '../src/backend/chatgpt-use.js';
import { SUBMISSIONS_OF_FAILURE, withQueueWait } from '../src/backend/contract.js';
import {
  type AiBackend,
  BackendError,
  type BackendFailureKind,
  type BackendOutcome,
  type BackendRequest,
  type BackendResponse,
  backendFailureKind,
  createFakeBackend,
  getBackend,
  listBackends,
  registerBackend,
  resetBackends,
} from '../src/backend/index.js';
import { runChat } from '../src/core/backend-runner.js';
import { hasInterruptHandler, runInterruptHandler } from '../src/core/interrupt.js';
import { getSession, listSessions, saveBundle, saveResponse } from '../src/session/index.js';

vi.mock('../src/session/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/session/index.js')>();
  return {
    ...actual,
    saveBundle: vi.fn(actual.saveBundle),
    saveResponse: vi.fn(actual.saveResponse),
  };
});

describe('Backend contract', () => {
  it('does not depend on the browser implementation', async () => {
    const source = await readFile(new URL('../src/backend/contract.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/playwright/i);
    expect(source).not.toMatch(/\b(Page|Locator|BrowserContext)\b/);
    expect(source).not.toMatch(/\.(locator|evaluate|innerHTML|content)\(/);
    // The types of the providers depend on Playwright — the contract must
    // not reach them, not even through an import.
    expect(source).not.toMatch(/from '\.\.\/types\.js'/);
  });

  it('keeps the request id and the conversation id', async () => {
    const backend = createFakeBackend();
    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'hello',
      conversationId: 'conv-9',
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.requestId).toBe('req-1');
    expect(outcome.value.conversationId).toBe('conv-9');
    expect(outcome.value.submission).toBe('submitted');
  });

  it('names the submission state of every failure kind', async () => {
    // The map is the contract: it says for every kind whether the request
    // reached the model. A kind that is added without its state breaks the
    // contract of the runner, and a kind whose states changed breaks every
    // caller that reads the map.
    expect(SUBMISSIONS_OF_FAILURE).toEqual({
      busy: ['not_submitted', 'submitted'],
      unavailable: ['not_submitted'],
      timeout: ['submitted'],
      cancelled: ['submitted', 'not_submitted'],
      invalid_output: ['submitted', 'not_submitted', 'unknown'],
      unknown_submission: ['unknown'],
      rejected: ['not_submitted'],
    });
  });

  it('never lets a kind report a state the contract does not allow', async () => {
    // Every state of the map is a state of the contract, and every state the
    // contract knows is allowed by some kind.
    const states = new Set<string>();
    for (const allowed of Object.values(SUBMISSIONS_OF_FAILURE)) {
      expect(allowed.length).toBeGreaterThan(0);
      for (const state of allowed) states.add(state);
    }
    expect([...states].sort()).toEqual(['not_submitted', 'submitted', 'unknown']);
  });
});

describe('Fake backend', () => {
  it('answers deterministically', async () => {
    const backend = createFakeBackend([{ prompt: 'hello', answer: 'Hi there' }]);
    const first = await backend.ask({ requestId: 'a', prompt: 'hello' });
    const second = await backend.ask({ requestId: 'a', prompt: 'hello' });
    expect(first).toEqual(second);
    if (!first.ok) return;
    expect(first.value.text).toBe('Hi there');
  });

  it('answers a prompt without a rule', async () => {
    const backend = createFakeBackend();
    const outcome = await backend.ask({ requestId: 'a', prompt: 'anything' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.text).toContain('anything');
  });

  it('marks a cut-off answer as truncated', async () => {
    const backend = createFakeBackend([{ prompt: 'long', answer: 'half', truncated: true }]);
    const outcome = await backend.ask({ requestId: 'a', prompt: 'long' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.truncated).toBe(true);
  });

  it('reports the state of a request', async () => {
    const backend = createFakeBackend();
    const unknown = await backend.status('never-asked');
    expect(unknown.submission).toBe('not_submitted');

    await backend.ask({ requestId: 'req-1', prompt: 'hello' });
    const known = await backend.status('req-1');
    expect(known.submission).toBe('submitted');
    expect(known.text).toContain('hello');
  });

  it('resumes a request and refuses an unknown one', async () => {
    const backend = createFakeBackend();
    await backend.ask({ requestId: 'req-1', prompt: 'hello' });

    const resumed = await backend.resume({ requestId: 'req-1', prompt: 'hello' });
    expect(resumed.ok).toBe(true);

    const unknown = await backend.resume({ requestId: 'nope', prompt: 'hello' });
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.failure.kind).toBe('unknown_submission');
  });

  it('cancels a running request and refuses an unknown one', async () => {
    const backend = createFakeBackend();

    const running = backend.ask({ requestId: 'req-1', prompt: 'hello' });
    const cancelled = await backend.cancel('req-1');
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.value.cancelled).toBe(true);
    expect((await backend.status('req-1')).cancelled).toBe(true);

    const outcome = await running;
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('cancelled');

    const unknown = await backend.cancel('nope');
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.failure.kind).toBe('unknown_submission');
  });

  it('does not cancel a request that has already answered', async () => {
    const backend = createFakeBackend();
    await backend.ask({ requestId: 'req-1', prompt: 'hello' });

    const cancelled = await backend.cancel('req-1');
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.value.cancelled).toBe(false);
    expect((await backend.status('req-1')).cancelled).toBe(false);
  });

  it('keeps the submission state of a failed request', async () => {
    const backend = createFakeBackend([{ prompt: 'boom', failure: 'timeout' }]);
    await backend.ask({ requestId: 'req-1', prompt: 'boom' });
    const status = await backend.status('req-1');
    expect(status.submission).toBe('submitted');
    expect(status.text).toBeUndefined();
  });

  it('keeps the submission state of every failure in the status', async () => {
    // Every kind the contract defines: a new one is covered without editing
    // the test, and a kind the fake backend cannot produce fails here.
    const kinds = Object.keys(SUBMISSIONS_OF_FAILURE) as BackendFailureKind[];
    for (const kind of kinds) {
      const backend = createFakeBackend([{ prompt: 'boom', failure: kind }]);
      const outcome = await backend.ask({ requestId: 'req-1', prompt: 'boom' });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      const status = await backend.status('req-1');
      expect(status.submission).toBe(outcome.failure.submission);
    }
  });

  it('resumes the recorded request and never sends a new prompt', async () => {
    const backend = createFakeBackend([{ prompt: 'first task', answer: 'the first answer' }]);
    await backend.ask({ requestId: 'req-1', prompt: 'first task' });
    const resumed = await backend.resume({ requestId: 'req-1', prompt: 'second task' });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.text).toBe('the first answer');
  });

  it('answers a schema-requesting request with a value the schema accepts', async () => {
    // The fake declares that it answers a schema-requesting request with a
    // structured result: the default answer of such a request is the value
    // the schema asks for — the required keys, with the empty value of their
    // type — and not a value with the keys of every stage of a review.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-schema-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['findings'],
        properties: { findings: { type: 'array', items: { type: 'string' } } },
        additionalProperties: false,
      }),
    );
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ findings: [] });
    await rm(dir, { recursive: true, force: true });
  });

  it('answers an enumeration with a value of the enumeration', async () => {
    // An enumeration names the values it accepts: the empty string of a
    // string is not one of them, and the answer has to be one.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-enum-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['kind'],
        properties: { kind: { type: 'string', enum: ['first', 'second'] } },
        additionalProperties: false,
      }),
    );
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ kind: 'first' });
    await rm(dir, { recursive: true, force: true });
  });

  it('answers a nested object with the value its schema asks for', async () => {
    // A required key that holds an object needs a value of its own: the
    // object it holds carries the required keys of that schema.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-nested-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['meta'],
        properties: {
          meta: {
            type: 'object',
            required: ['id'],
            properties: { id: { type: 'string' } },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      }),
    );
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ meta: { id: '' } });
    await rm(dir, { recursive: true, force: true });
  });

  it('answers a schema of an array with an array', async () => {
    // A schema may describe an array: the answer of such a schema is an
    // array, and not an object with the keys of every stage of a review.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-array-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(schemaPath, JSON.stringify({ type: 'array', items: { type: 'string' } }));
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });

  it('answers a schema with the length and the items it requires', async () => {
    // A schema may declare that a string has to be longer than nothing and
    // that an array has to hold items: the answer of such a schema carries
    // them, or it is not a value the schema accepts.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-constraints-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['name', 'tags'],
        properties: {
          name: { type: 'string', minLength: 3 },
          tags: { type: 'array', minItems: 2, items: { type: 'string' } },
        },
        additionalProperties: false,
      }),
    );
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ name: 'xxx', tags: ['', ''] });
    await rm(dir, { recursive: true, force: true });
  });

  it('answers a conjunction with a value that fits every part of it', async () => {
    // Every part of `allOf` holds at the same time: the answer carries the
    // required keys of the root and of every part.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-conjunction-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'string' } },
        allOf: [
          {
            type: 'object',
            required: ['name'],
            properties: { name: { type: 'string', minLength: 2 } },
          },
        ],
      }),
    );
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ id: '', name: 'xx' });
    await rm(dir, { recursive: true, force: true });
  });

  it('answers an alternative with a value that fits the root and the branch', async () => {
    // The constraints of the root and of the branch hold at the same time: the
    // answer carries the required keys of both.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-alternative-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['kind'],
        properties: { kind: { type: 'string' } },
        oneOf: [
          {
            type: 'object',
            required: ['payload'],
            properties: {
              payload: {
                type: 'object',
                required: ['ok'],
                properties: { ok: { type: 'boolean' } },
              },
            },
          },
        ],
      }),
    );
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ kind: '', payload: { ok: false } });
    await rm(dir, { recursive: true, force: true });
  });

  it('answers a schema with the numbers it constrains', async () => {
    // The bounds of a number hold: an integer is an integer, and a number
    // that has to be a multiple of another one is one.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-numbers-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['count', 'ratio'],
        properties: {
          count: { type: 'integer', minimum: 2.5 },
          ratio: { type: 'number', minimum: 1, multipleOf: 0.5 },
        },
      }),
    );
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ count: 3, ratio: 1 });
    await rm(dir, { recursive: true, force: true });
  });

  it('answers a schema with a constant and with a tuple', async () => {
    // A constant is the value, and a tuple holds a value for every position.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-const-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['kind', 'pair'],
        properties: {
          kind: { const: 'fixed' },
          pair: { type: 'array', items: [{ type: 'string' }, { type: 'integer' }] },
        },
      }),
    );
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ kind: 'fixed', pair: ['', 0] });
    await rm(dir, { recursive: true, force: true });
  });

  it('leaves an optional property of a schema out of the answer', async () => {
    // A property the schema does not require is optional: the answer does not
    // have to carry it, and the parsers of a stage read the keys they need.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fake-optional-'));
    const schemaPath = path.join(dir, 'schema.json');
    await writeFile(
      schemaPath,
      JSON.stringify({
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          note: { type: 'string', minLength: 2 },
        },
        additionalProperties: false,
      }),
    );
    const backend = createFakeBackend();

    const outcome = await backend.ask({
      requestId: 'req-1',
      prompt: 'a prompt no rule matches',
      outputSchemaPath: schemaPath,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.structured).toEqual({ id: '' });
    await rm(dir, { recursive: true, force: true });
  });

  it('reports an unknown submission when it cannot resume a request', async () => {
    const backend = createFakeBackend();
    const outcome = await backend.resume({ requestId: 'nope', prompt: 'hello' });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('unknown_submission');
    expect(outcome.failure.submission).toBe('unknown');
  });

  it('does not run a completed request again', async () => {
    const backend = createFakeBackend([
      { prompt: 'hello', answer: 'the first answer', resume: { answer: 'the second answer' } },
    ]);
    await backend.ask({ requestId: 'req-1', prompt: 'hello' });
    const resumed = await backend.resume({ requestId: 'req-1', prompt: 'hello' });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.text).toBe('the first answer');
  });

  it('refuses to resume a request that was never submitted', async () => {
    const backend = createFakeBackend([{ prompt: 'busy', failure: 'busy' }]);
    await backend.ask({ requestId: 'req-1', prompt: 'busy' });
    const resumed = await backend.resume({ requestId: 'req-1', prompt: 'busy' });
    expect(resumed.ok).toBe(false);
    if (resumed.ok) return;
    expect(resumed.failure.submission).toBe('not_submitted');
  });

  it('does not resume a cancelled request', async () => {
    const backend = createFakeBackend([{ prompt: 'hello', answer: 'the answer' }]);
    const running = backend.ask({ requestId: 'req-1', prompt: 'hello' });
    await backend.cancel('req-1');
    await running;

    const resumed = await backend.resume({ requestId: 'req-1', prompt: 'hello' });
    expect(resumed.ok).toBe(false);
    if (resumed.ok) return;
    expect(resumed.failure.kind).toBe('cancelled');
  });

  it('does not resume a request that is still running', async () => {
    const backend = createFakeBackend([{ prompt: 'hello', answer: 'the answer' }]);
    const running = backend.ask({ requestId: 'req-1', prompt: 'hello' });

    const resumed = await backend.resume({ requestId: 'req-1', prompt: 'hello' });
    expect(resumed.ok).toBe(false);
    if (resumed.ok) return;
    expect(resumed.failure.kind).toBe('busy');
    // The request reached the model — the backend is busy with it.
    expect(resumed.failure.submission).toBe('submitted');
    await running;
  });

  it('does not cancel a request that was never submitted', async () => {
    const backend = createFakeBackend([{ prompt: 'boom', failure: 'busy' }]);
    const pending = backend.ask({ requestId: 'req-1', prompt: 'boom' });
    await pending;

    const cancelled = await backend.cancel('req-1');
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.value.cancelled).toBe(false);
    expect((await backend.status('req-1')).cancelled).toBe(false);
  });

  it('recovers a failed request with a resume', async () => {
    const backend = createFakeBackend([
      { prompt: 'boom', failure: 'timeout', resume: { answer: 'the recovered answer' } },
    ]);
    const failed = await backend.ask({ requestId: 'req-1', prompt: 'boom' });
    expect(failed.ok).toBe(false);

    const resumed = await backend.resume({ requestId: 'req-1', prompt: 'boom' });
    expect(resumed.ok).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.value.text).toBe('the recovered answer');
    expect((await backend.status('req-1')).submission).toBe('submitted');
  });

  it('reports the output of a failed request in its status', async () => {
    const backend = createFakeBackend([{ prompt: 'boom', failure: 'timeout', partial: 'half' }]);
    await backend.ask({ requestId: 'req-1', prompt: 'boom' });
    const status = await backend.status('req-1');
    expect(status.text).toBe('half');
    expect(status.submission).toBe('submitted');
  });

  it('never claims that a busy request was sent', async () => {
    const backend = createFakeBackend([{ prompt: 'boom', failure: 'busy' }]);
    const pending = backend.ask({ requestId: 'req-1', prompt: 'boom' });
    expect((await backend.status('req-1')).submission).toBe('not_submitted');
    await pending;
  });

  it('maps every failure kind and never answers with an empty success', async () => {
    // Every kind the contract defines: a new one is covered without editing
    // the test, and a kind the fake backend cannot produce fails here.
    const kinds = Object.keys(SUBMISSIONS_OF_FAILURE) as BackendFailureKind[];
    // The state a kind reports is the first one of the contract.
    const expectedSubmission = Object.fromEntries(
      kinds.map((kind) => [kind, SUBMISSIONS_OF_FAILURE[kind][0]]),
    ) as Record<BackendFailureKind, string>;

    for (const kind of kinds) {
      const backend = createFakeBackend([{ prompt: 'boom', failure: kind, partial: 'half' }]);
      const outcome = await backend.ask({ requestId: 'req-1', prompt: 'boom' });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe(kind);
      expect(outcome.failure.submission).toBe(expectedSubmission[kind]);
      expect(outcome.failure.partialText).toBe('half');
      expect(outcome.failure.message.length).toBeGreaterThan(0);
    }
  });
});

describe('Backend registry', () => {
  afterEach(() => {
    resetBackends();
  });

  it('registers the fake backend from the start', () => {
    expect(listBackends()).toContain('fake');
    expect(getBackend('fake').name).toBe('fake');
  });

  it('registers and replaces a backend by name', () => {
    const backend = createFakeBackend();
    registerBackend(backend);
    registerBackend(createFakeBackend());
    expect(getBackend('fake')).not.toBe(backend);
  });

  it('throws for an unknown backend', () => {
    expect(() => getBackend('nope')).toThrow('Unknown backend');
  });
});

describe('Chat through the backend contract', () => {
  const originalEnv = process.env;
  let tempHome = '';

  /** A fake backend that records the requests it receives. */
  /** A backend that also produces images — the fake produces none. */
  const imageBackend = (backend: AiBackend): AiBackend => ({
    ...backend,
    capabilities: { ...backend.capabilities, imageOutput: true },
  });

  const recordingBackend = (requests: BackendRequest[]): AiBackend => {
    const base = createFakeBackend();
    return {
      ...base,
      ask: async (request) => {
        requests.push(request);
        return base.ask(request);
      },
    };
  };

  beforeEach(async () => {
    tempHome = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-backend-'));
    process.env = { ...originalEnv, TEN_X_CHAT_HOME: tempHome };
  });

  afterEach(async () => {
    process.env = originalEnv;
    if (tempHome) await rm(tempHome, { recursive: true, force: true });
  });

  it('answers without a browser', async () => {
    const backend = createFakeBackend([{ prompt: 'hello', answer: 'Hi there' }]);
    const result = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });
    expect(result.response).toBe('Hi there');
    expect(result.truncated).toBe(false);
    expect(result.sessionId).toBeTruthy();

    const session = await getSession(result.sessionId);
    expect(session.meta.status).toBe('completed');
  });

  it('records the backend of the run in the session', async () => {
    const backend = createFakeBackend();
    const result = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });

    expect(result.backend).toBe('fake');
    const session = await getSession(result.sessionId);
    expect(session.meta.backend).toBe('fake');
  });

  it('fails the run when the backend fails', async () => {
    const backend = createFakeBackend([{ prompt: 'boom', failure: 'timeout' }]);
    await expect(runChat({ prompt: 'boom', provider: 'chatgpt' }, { backend })).rejects.toThrow(
      BackendError,
    );
  });

  it('keeps a rejected failure — a refused request is not an unusable answer', async () => {
    // `rejected` is a kind of the contract: a runner that does not know it
    // turns a real refusal into `invalid_output` and gives the wrong advice.
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async () =>
        ({
          ok: false,
          failure: {
            kind: 'rejected',
            message: 'the backend cannot continue that conversation',
            submission: 'not_submitted',
          },
        }) as unknown as Awaited<ReturnType<AiBackend['ask']>>,
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('rejected');
    expect((error as BackendError).failure.submission).toBe('not_submitted');
  });

  it('fails the run when the backend answers with a malformed failure', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async () =>
        ({ ok: false, failure: null }) as unknown as Awaited<ReturnType<AiBackend['ask']>>,
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
    const sessions = await listSessions();
    expect(sessions[0].status).toBe('failed');
  });

  it('fails the run when the failure contradicts itself', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async () =>
        ({
          ok: false,
          failure: { kind: 'unavailable', message: 'Gone', submission: 'submitted' },
        }) as unknown as Awaited<ReturnType<AiBackend['ask']>>,
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
    if (error instanceof BackendError) {
      expect(error.failure.submission).toBe('unknown');
    }
  });

  it('accepts a busy failure of a request that reached the model', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async () =>
        ({
          ok: false,
          failure: { kind: 'busy', message: 'Busy', submission: 'submitted' },
        }) as unknown as Awaited<ReturnType<AiBackend['ask']>>,
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('busy');
    const sessions = await listSessions();
    expect(sessions[0].status).toBe('failed');
  });

  it('saves the output a streaming backend produced before it failed', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        request.onChunk?.('half of it');
        return {
          ok: false,
          failure: { kind: 'timeout', message: 'Timed out', submission: 'submitted' },
        } as unknown as Awaited<ReturnType<AiBackend['ask']>>;
      },
    };
    await expect(runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend })).rejects.toThrow(
      BackendError,
    );
    const sessions = await listSessions();
    expect(sessions[0].status).toBe('timeout');
    const session = await getSession(sessions[0].id);
    await expect(readFile(session.responsePath as string, 'utf8')).resolves.toBe('half of it');
  });

  it('saves the output a streaming backend produced before it broke', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        request.onChunk?.('half of it');
        throw new Error('the connection is gone');
      },
    };
    await expect(runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend })).rejects.toThrow(
      'the connection is gone',
    );
    const sessions = await listSessions();
    expect(sessions[0].status).toBe('failed');
    const session = await getSession(sessions[0].id);
    await expect(readFile(session.responsePath as string, 'utf8')).resolves.toBe('half of it');
  });

  it('fails the session when the bundle cannot be stored', async () => {
    vi.mocked(saveBundle).mockImplementationOnce(async () => {
      throw new Error('the disk is full');
    });
    const backend = createFakeBackend([{ prompt: 'hello', answer: 'Hi there' }]);
    await expect(runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend })).rejects.toThrow(
      'the disk is full',
    );
    const sessions = await listSessions();
    expect(sessions[0].status).toBe('failed');
  });

  it('fails the session when the answer cannot be stored', async () => {
    vi.mocked(saveResponse).mockImplementationOnce(async () => {
      throw new Error('the disk is full');
    });
    const backend = createFakeBackend([{ prompt: 'hello', answer: 'Hi there' }]);
    await expect(runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend })).rejects.toThrow(
      'the disk is full',
    );
    const sessions = await listSessions();
    expect(sessions[0].status).toBe('failed');
  });

  it('fails the run when the backend answers without an outcome', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async () => undefined as unknown as Awaited<ReturnType<AiBackend['ask']>>,
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
  });

  it('passes the timeout of the config file to the backend', async () => {
    await writeFile(
      path.join(tempHome, 'config.json'),
      JSON.stringify({
        defaultProvider: 'chatgpt',
        headless: true,
        profileMode: 'shared',
        defaultTimeoutMs: 30_000,
      }),
    );
    const requests: BackendRequest[] = [];
    const backend = recordingBackend(requests);

    await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });
    expect(requests[0].timeoutMs).toBe(30_000);

    await runChat({ prompt: 'hello', provider: 'chatgpt', timeoutMs: 5_000 }, { backend });
    expect(requests[1].timeoutMs).toBe(5_000);

    await runChat({ prompt: 'hello', provider: 'chatgpt', timeoutMs: 0 }, { backend });
    expect(requests[2].timeoutMs).toBe(0);
  });

  it('records the model of the config file in the session', async () => {
    await writeFile(
      path.join(tempHome, 'config.json'),
      JSON.stringify({
        defaultProvider: 'chatgpt',
        headless: true,
        profileMode: 'shared',
        defaultModel: 'model-a',
      }),
    );
    const backend = createFakeBackend();
    const result = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });
    const session = await getSession(result.sessionId);
    expect(session.meta.model).toBe('model-a');
  });

  it('falls back to the default model of the provider, as the browser path does', async () => {
    // The same command line must ask for the same model whichever path answers
    // it: flag -> config file -> the default of the provider.
    const requests: BackendRequest[] = [];
    await runChat(
      { prompt: 'hello', provider: 'chatgpt' },
      { backend: recordingBackend(requests) },
    );
    expect(requests[0].model).toBe(CHATGPT_DEFAULT_MODEL);
  });

  it('passes an interrupt to the backend it advertises cancellation for', async () => {
    // `cancellation: true` is a promise: an interrupt must reach the backend,
    // or Ctrl+C only stops the local wait while the request keeps running.
    const base = createFakeBackend();
    const cancelled: string[] = [];
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        // The interrupt arrives while the request is in flight.
        await runInterruptHandler();
        return base.ask(request);
      },
      cancel: async (requestId) => {
        cancelled.push(requestId);
        return { ok: true, value: { cancelled: true } };
      },
    };

    const result = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });

    // The interrupt reached the backend, with the id of this run.
    expect(cancelled).toEqual([result.sessionId]);
    // The handler does not outlive the run.
    expect(hasInterruptHandler()).toBe(false);
  });

  it('does not cancel a backend that cannot cancel', async () => {
    const base = createFakeBackend();
    const cancel = vi.fn(async () => ({ ok: true, value: { cancelled: true } }));
    const backend: AiBackend = {
      ...base,
      capabilities: { ...base.capabilities, cancellation: false },
      ask: async (request) => {
        // The interrupt arrives while the request is in flight.
        await runInterruptHandler();
        return base.ask(request);
      },
      cancel,
    };

    await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });
    expect(cancel).not.toHaveBeenCalled();
    // A backend that cannot cancel has nothing to hand the interrupt to: the
    // command line leaves the process at once.
    expect(hasInterruptHandler()).toBe(false);
  });

  it('fails the session when the backend throws', async () => {
    const backend = createFakeBackend();
    const broken = {
      ...backend,
      ask: async () => {
        throw new Error('the backend exploded');
      },
    };
    await expect(
      runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend: broken }),
    ).rejects.toThrow('the backend exploded');
  });

  it('treats --new-chat as what a backend run always does', async () => {
    // The run hands no conversation to the backend, so a new chat is the
    // outcome with or without the flag — it must not fail the run.
    const backend = createFakeBackend();
    const result = await runChat(
      { prompt: 'hello', provider: 'chatgpt', newChat: true },
      { backend },
    );
    expect(result.response).toContain('Fake answer for: hello');
  });

  it('rejects a capability the backend does not have', async () => {
    const backend = createFakeBackend();
    const limited = { ...backend, capabilities: { ...backend.capabilities, attachments: false } };
    await expect(
      runChat({ prompt: 'hello', provider: 'chatgpt', attach: ['a.png'] }, { backend: limited }),
    ).rejects.toThrow('does not support attachments');
  });

  it('keeps the capabilities of the fake backends immutable', () => {
    const backend = createFakeBackend();
    const other = createFakeBackend();
    expect(Object.isFrozen(backend.capabilities)).toBe(true);
    expect(() => {
      (backend.capabilities as { attachments: boolean }).attachments = false;
    }).toThrow();
    expect(other.capabilities.attachments).toBe(true);
  });

  it('never answers with an empty text', async () => {
    const backend = createFakeBackend([{ prompt: 'hello', answer: '   ' }]);
    const outcome = await backend.ask({ requestId: 'req-1', prompt: 'hello' });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.failure.kind).toBe('invalid_output');
  });

  it('fails the run when the backend answers with an empty response', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        const outcome = await base.ask(request);
        if (!outcome.ok) return outcome;
        return { ok: true as const, value: { ...outcome.value, text: '   ' } };
      },
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
  });

  it('fails the run when the backend answers another request', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        const outcome = await base.ask(request);
        if (!outcome.ok) return outcome;
        return { ok: true as const, value: { ...outcome.value, requestId: 'another-request' } };
      },
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
  });

  it('answers a run of the provider the backend drives', async () => {
    // The backend drives ChatGPT: a run of ChatGPT may go through it, and the
    // session of the run claims the provider that answered.
    const backend = registerBackend({ ...recordingBackend([]), name: 'driven-backend' }, 'chatgpt');

    const result = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });
    expect(result.provider).toBe('chatgpt');
    expect(result.backend).toBe('driven-backend');
    expect(result.response).toContain('Fake answer for: hello');
  });

  it('gives a backend the image directory of the session by default', async () => {
    const requests: BackendRequest[] = [];
    const backend = recordingBackend(requests);
    const result = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });
    const saveDir = requests[0].saveDir as string;
    expect(saveDir).toBe(path.join(tempHome, 'sessions', result.sessionId, 'images'));
    await expect(stat(saveDir)).resolves.toBeDefined();
  });

  it('keeps the partial answer of a failed request in the session', async () => {
    const requests: BackendRequest[] = [];
    const base = createFakeBackend([{ prompt: 'boom', failure: 'timeout', partial: 'half of it' }]);
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        requests.push(request);
        return base.ask(request);
      },
    };
    const error = await runChat({ prompt: 'boom', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    const session = await getSession(requests[0].requestId);
    expect(session.responsePath).toBeDefined();
    await expect(readFile(session.responsePath as string, 'utf8')).resolves.toBe('half of it');
  });

  it('fails the run when the backend answers with a malformed response', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async () =>
        ({
          ok: true,
          value: { requestId: 'req-1', text: undefined, truncated: false, submission: 'submitted' },
        }) as unknown as BackendOutcome<BackendResponse>,
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
  });

  it('fails the run when the backend answers with malformed images', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        const outcome = await base.ask(request);
        if (!outcome.ok) return outcome;
        return {
          ok: true as const,
          value: { ...outcome.value, text: '', images: [null] } as unknown as BackendResponse,
        };
      },
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
  });

  it('fails the run when the backend answers with images it cannot produce', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        const outcome = await base.ask(request);
        if (!outcome.ok) return outcome;
        return {
          ok: true as const,
          value: { ...outcome.value, images: [{ url: 'https://example.com/a.png' }] },
        };
      },
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
  });

  it('accepts the images of a backend that supports them', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      capabilities: { ...base.capabilities, imageOutput: true },
      ask: async (request) => {
        const outcome = await base.ask(request);
        if (!outcome.ok) return outcome;
        return {
          ok: true as const,
          value: { ...outcome.value, images: [{ url: 'https://example.com/a.png' }] },
        };
      },
    };
    const result = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });
    expect(result.images?.[0]?.url).toBe('https://example.com/a.png');
  });

  it('fails the run when the backend answers without the state of the answer', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        const outcome = await base.ask(request);
        if (!outcome.ok) return outcome;
        return {
          ok: true as const,
          value: { ...outcome.value, truncated: 'false' as unknown as boolean },
        };
      },
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
  });

  it('fails the run when the backend answers with a submission state of its own', async () => {
    const base = createFakeBackend();
    const backend: AiBackend = {
      ...base,
      ask: async (request) => {
        const outcome = await base.ask(request);
        if (!outcome.ok) return outcome;
        return {
          ok: true as const,
          value: { ...outcome.value, submission: 'not_submitted' as const },
        };
      },
    };
    const error = await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend }).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(BackendError);
    expect(backendFailureKind(error)).toBe('invalid_output');
  });

  it('gives a streaming backend the channel of the answer', async () => {
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    try {
      const base = createFakeBackend();
      const backend: AiBackend = {
        ...base,
        capabilities: { ...base.capabilities, streaming: true },
        ask: async (request) => {
          request.onChunk?.('first ');
          request.onChunk?.('second');
          return base.ask(request);
        },
      };
      await runChat({ prompt: 'hello', provider: 'chatgpt' }, { backend });
    } finally {
      write.mockRestore();
    }
    expect(written.join('')).toContain('first second');
  });
});

describe('the queue wait of a request', () => {
  it('stamps the wait on the answer and on the failure, and keeps a measured zero', () => {
    const answer = withQueueWait(
      {
        ok: true as const,
        value: { requestId: 'r', text: 'a', truncated: false, submission: 'submitted' as const },
      },
      1200,
    );
    expect(answer.ok && answer.value.queueWaitMs).toBe(1200);

    // A failure reports its wait as well: a request that failed after a wait
    // spent that wait all the same.
    const failure = withQueueWait(
      {
        ok: false as const,
        failure: {
          kind: 'timeout' as const,
          message: 'too slow',
          submission: 'submitted' as const,
        },
      },
      900,
    );
    expect(!failure.ok && failure.failure.queueWaitMs).toBe(900);

    // A measured zero is a measurement: it is not the absence of one.
    const empty = withQueueWait(
      {
        ok: true as const,
        value: { requestId: 'r', text: 'a', truncated: false, submission: 'submitted' as const },
      },
      0,
    );
    expect(empty.ok && empty.value.queueWaitMs).toBe(0);

    // A clock that went backwards is a measurement of nothing, never a
    // negative wait that would inflate the execution time.
    const backwards = withQueueWait(
      {
        ok: true as const,
        value: { requestId: 'r', text: 'a', truncated: false, submission: 'submitted' as const },
      },
      -50,
    );
    expect(backwards.ok && backwards.value.queueWaitMs).toBe(0);
  });

  it('stamps active slot diagnostics when reported', () => {
    const answer = withQueueWait(
      {
        ok: true as const,
        value: { requestId: 'r', text: 'a', truncated: false, submission: 'submitted' as const },
      },
      10,
      2,
    );
    expect(answer.ok && answer.value.activeSlots).toBe(2);

    const failure = withQueueWait(
      {
        ok: false as const,
        failure: { kind: 'busy' as const, message: 'busy', submission: 'not_submitted' as const },
      },
      0,
      1,
    );
    expect(!failure.ok && failure.failure.activeSlots).toBe(1);
  });
});
