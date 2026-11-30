import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatgptUseBackend, type ProcessRunner } from '../src/backend/chatgpt-use.js';

const { fakeBackendAsk, loadConfigMock, buildBundleMock, resolveAttachPathsMock } = vi.hoisted(
  () => ({
    fakeBackendAsk: vi.fn(),
    loadConfigMock: vi.fn(),
    buildBundleMock: vi.fn(async () => 'bundle'),
    resolveAttachPathsMock: vi.fn(async () => []),
  }),
);

vi.mock('../src/config.js', () => ({ loadConfig: loadConfigMock }));
vi.mock('../src/core/bundle.js', () => ({ buildBundle: buildBundleMock }));
vi.mock('../src/core/files.js', () => ({ resolveAttachPaths: resolveAttachPathsMock }));
vi.mock('../src/core/model.js', () => ({ chatModel: () => undefined }));
vi.mock('../src/paths.js', () => ({ getSessionDir: () => '/tmp/session-dir' }));
vi.mock('../src/session/index.js', () => ({
  createSession: vi.fn(async () => ({ id: 'session-1' })),
  saveBundle: vi.fn(async () => undefined),
  saveResponse: vi.fn(async () => undefined),
  updateSession: vi.fn(async () => undefined),
}));

import { runBackendChat } from '../src/core/backend-runner.js';

/**
 * A program file for the backend to open — the traffic of the test is answered
 * by the fake runner, and only the file has to be there.
 */
async function programFile(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-runner-'));
  const file = path.join(dir, 'chatgpt-use');
  await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
  return file;
}

function fakeRunner(stdout: string): { runner: ProcessRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: ProcessRunner = {
    async run(_command, args) {
      // The compatibility probes of the CLI are not the traffic of the request:
      // they answer with the version and the help of the CLI, and they are not
      // recorded among the calls of the request.
      if (args.length === 1 && args[0] === '--version') {
        return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
      }
      if (args.length === 2 && args[1] === '--help') {
        return {
          code: 0,
          stdout:
            'Usage: chatgpt-use ask [OPTIONS]\n\nOptions:\n  --session <VALUE>\n  --output-schema <VALUE>\n  --json <VALUE>\n',
          stderr: '',
          timedOut: false,
        };
      }
      calls.push(args);
      return { code: 0, stdout, stderr: '', timedOut: false };
    },
  };
  return { runner, calls };
}

describe('runBackendChat chatgptProject', () => {
  const originalEnv = process.env;
  let tempHome = '';

  beforeEach(async () => {
    tempHome = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-backend-runner-'));
    process.env = { ...originalEnv, TEN_X_CHAT_HOME: tempHome };
    fakeBackendAsk.mockReset();
    buildBundleMock.mockClear();
    resolveAttachPathsMock.mockClear();
  });

  afterEach(async () => {
    process.env = originalEnv;
  });

  it('rejects a configured chatgptProject for a backend that cannot file into projects', async () => {
    loadConfigMock.mockResolvedValue({ chatgptProject: 'chatgpt-use' });

    await expect(
      runBackendChat(
        { prompt: 'hello', provider: 'chatgpt' },
        {
          name: 'other-backend',
          capabilities: {
            attachments: false,
            streaming: false,
            cancellation: false,
            conversationReuse: false,
            modelSelection: false,
            imageOutput: false,
          },
          ask: fakeBackendAsk,
          status: async () => ({ requestId: 'session-1', submission: 'unknown' }),
          resume: async () => ({
            ok: false,
            failure: { kind: 'unavailable', message: 'no', submission: 'not_submitted' },
          }),
          cancel: async () => ({ ok: true, value: { cancelled: false } }),
        },
      ),
    ).rejects.toThrow(/cannot file a new ChatGPT conversation into a project/);
    expect(fakeBackendAsk).not.toHaveBeenCalled();
  });

  it('passes chatgptProject to chatgpt-use backend requests', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-runner-projects-'));
    const projectsPath = path.join(dir, 'projects.json');
    await writeFile(
      projectsPath,
      JSON.stringify({ 'chatgpt-use': 'g-p-6afee1f89d048191922c5b25247b5a95' }),
      'utf8',
    );
    loadConfigMock.mockResolvedValue({ chatgptProject: 'chatgpt-use' });
    const { runner, calls } = fakeRunner(
      JSON.stringify({
        status: 'completed',
        request_id: 'session-1',
        conversation_id: 'conv-1',
        result: { text: 'ok' },
      }),
    );
    const backend = createChatgptUseBackend({
      runner,
      projectsPath,
      // The program of the CLI is opened and its identity is read, so the
      // command has to name a real file even when a fake runner answers the
      // traffic of the request: installing the real CLI is not a precondition
      // of a unit test.
      command: await programFile(),
    });

    const result = await runBackendChat({ prompt: 'hello', provider: 'chatgpt' }, backend);

    expect(result.response).toBe('ok');
    expect(calls[0]).toContain('--project');
    expect(calls[0]?.[calls[0].indexOf('--project') + 1]).toBe('chatgpt-use');
  });

  it('keeps the conversation and the upstream kind of a failure', async () => {
    // A failure is not an empty answer: a request that reached the model and
    // came back with an answer the backend could not use names the
    // conversation it answered in. The runner checks the failure of a backend
    // it does not trust, but it must not drop what the backend reported.
    loadConfigMock.mockResolvedValue({});
    const backend = {
      name: 'failing-backend',
      capabilities: {
        attachments: false,
        streaming: false,
        cancellation: false,
        conversationReuse: false,
        modelSelection: false,
        imageOutput: false,
      },
      ask: vi.fn(async () => ({
        ok: false as const,
        failure: {
          kind: 'invalid_output' as const,
          message: 'the answer is not usable',
          submission: 'submitted' as const,
          conversationId: 'conv-9',
          upstreamKind: 'schema_mismatch',
        },
      })),
      status: async () => ({ requestId: 'session-1', submission: 'unknown' as const }),
      resume: async () => ({
        ok: false as const,
        failure: {
          kind: 'unavailable' as const,
          message: 'no',
          submission: 'not_submitted' as const,
        },
      }),
      cancel: async () => ({ ok: true as const, value: { cancelled: false } }),
    };

    const error = await runBackendChat({ prompt: 'hello', provider: 'chatgpt' }, backend).catch(
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(Error);
    const failure = (error as { failure?: Record<string, unknown> }).failure;
    expect(failure?.conversationId).toBe('conv-9');
    expect(failure?.upstreamKind).toBe('schema_mismatch');
  });
});
