import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BackendRequest } from '../src/backend/contract.js';
import { createFakeBackend } from '../src/backend/index.js';
import { reviewIssueSessionId, sessionForIssue, sessionForRun } from '../src/pipeline/review.js';
import type { ReviewContext } from '../src/pipeline/types.js';

/**
 * The session of a review run.
 *
 * One session per Issue: the conversations of two Issues of one run never
 * share a tab, and every stage of one Issue shares it.
 */
let home: string;
let repo: string;
let originalHome: string | undefined;

beforeEach(async () => {
  originalHome = process.env.TEN_X_CHAT_HOME;
  home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-session-'));
  process.env.TEN_X_CHAT_HOME = home;
  repo = await mkdtemp(path.join(os.tmpdir(), '10x-chat-session-repo-'));
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.TEN_X_CHAT_HOME;
  else process.env.TEN_X_CHAT_HOME = originalHome;
});

function contextOf(): ReviewContext {
  return {
    repoRoot: repo,
    repository: 'owner/name',
    repositoryUrl: 'https://github.com/owner/name',
    title: 'A change',
    baseRef: 'main',
    baseSha: 'abc123',
    headRef: 'feature',
    headSha: 'abc123',
    changedFiles: ['src/app.ts'],
    trackedFiles: ['src/app.ts'],
    deletedFiles: [],
    secretFiles: [],
    diff: '--- a/src/app.ts\n+++ b/src/app.ts\n+export function run() {}',
    diffTruncated: false,
  } as unknown as ReviewContext;
}

describe('the name of the session of an Issue', () => {
  it('is one session for the Issue of the run', () => {
    expect(sessionForIssue('run-1', 42)).toBe('10x-review-run-1-i42');
  });

  it('gives two Issues of one run two sessions', () => {
    expect(sessionForIssue('run-1', 42)).not.toBe(sessionForIssue('run-1', 43));
  });

  it('gives two runs of one Issue two sessions', () => {
    expect(sessionForIssue('run-1', 42)).not.toBe(sessionForIssue('run-2', 42));
  });

  it('names a session of the run when the run has no Issue', () => {
    // A run without a governing Issue still gets a session of its own: two
    // independent reviews must not share the tabs of the shared session.
    expect(sessionForRun('run-1')).toBe('10x-review-run-1');
  });

  it('gives two runs without an Issue two sessions', () => {
    expect(sessionForRun('run-1')).not.toBe(sessionForRun('run-2'));
  });

  it('hashes the run id of a session without an Issue when it is not a plain name', () => {
    const name = sessionForRun('run/1 with spaces');
    expect(name).toMatch(/^10x-review-[0-9a-f]{16}$/);
  });

  it('keeps the session of a run without an Issue within what the CLI accepts', () => {
    const name = sessionForRun('r'.repeat(80));
    expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
    expect(name.length).toBeLessThanOrEqual(64);
  });

  it('hashes a run id that is not a plain name', () => {
    // The name reaches the command line of the CLI: it must stay a name.
    const name = sessionForIssue('run/1 with spaces', 42);
    expect(name).toMatch(/^10x-review-[0-9a-f]{16}-i42$/);
  });

  it('hashes a run id that is too long', () => {
    const name = sessionForIssue('r'.repeat(80), 42);
    expect(name).toMatch(/^10x-review-[0-9a-f]{16}-i42$/);
  });

  it('keeps the name within what the CLI of ChatGPT accepts', () => {
    // The CLI takes at most 64 characters: a long run id and a long Issue
    // number must not make a name the CLI refuses.
    const name = sessionForIssue('r'.repeat(36), 9007199254740991);
    expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
    expect((name ?? '').length).toBeLessThanOrEqual(64);
  });

  it('keeps the generated session of an Issue within what the CLI accepts', () => {
    // The generated name carries the run id, the Issue and a hash: the run
    // id of a run is a UUID, and the whole name has to fit into the 64
    // characters the CLI of ChatGPT takes.
    const name = reviewIssueSessionId('6df067c6-7508-4e42-86f0-bd4edfac4f6b', 'owner/name', 7);
    expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).toContain('-i7-');
  });

  it('gives two Issues of one run two generated sessions', () => {
    const first = reviewIssueSessionId('6df067c6-7508-4e42-86f0-bd4edfac4f6b', 'owner/name', 7);
    const second = reviewIssueSessionId('6df067c6-7508-4e42-86f0-bd4edfac4f6b', 'owner/name', 8);
    expect(first).not.toBe(second);
  });

  it('gives two runs of one Issue two generated sessions', () => {
    // Two reviews of one Issue are two runs, and they must not share the
    // session: the run id is part of the name of the session.
    const first = reviewIssueSessionId('run-1', 'owner/name', 125);
    const second = reviewIssueSessionId('run-2', 'owner/name', 125);
    expect(first).not.toBe(second);
  });
});

describe('the session of a review run', () => {
  /** A backend that remembers every request it was asked. */
  function recordingBackend(): {
    backend: ReturnType<typeof createFakeBackend>;
    requests: BackendRequest[];
  } {
    const requests: BackendRequest[] = [];
    const backend = createFakeBackend([]);
    return {
      requests,
      backend: {
        ...backend,
        ask: async (request: BackendRequest) => {
          requests.push(request);
          return backend.ask(request);
        },
      },
    };
  }

  it('names one session for the Issue and gives it to every stage', async () => {
    const { backend, requests } = recordingBackend();
    const { runReviewPipeline } = await import('../src/pipeline/review.js');

    const run = await runReviewPipeline({
      backend,
      target: { cwd: repo, issue: 42 },
      collect: async () => contextOf(),
      runId: 'run-1',
    });

    // Every stage of the run asked in the same session.
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.chatgptSession).toBe('10x-review-run-1-i42');
    }
    // The record of the run keeps it: a resume of the run finds its session.
    expect(run.chatgptSession).toBe('10x-review-run-1-i42');
  });

  it('lets the caller name the session itself', async () => {
    const { backend, requests } = recordingBackend();
    const { runReviewPipeline } = await import('../src/pipeline/review.js');

    const run = await runReviewPipeline({
      backend,
      target: { cwd: repo, issue: 42 },
      collect: async () => contextOf(),
      runId: 'run-1',
      chatgptSession: 'my-session',
    });

    for (const request of requests) {
      expect(request.chatgptSession).toBe('my-session');
    }
    expect(run.chatgptSession).toBe('my-session');
  });

  it('names a session of the run in a run without an Issue', async () => {
    const { backend, requests } = recordingBackend();
    const { runReviewPipeline } = await import('../src/pipeline/review.js');

    const run = await runReviewPipeline({
      backend,
      target: { cwd: repo },
      collect: async () => contextOf(),
      runId: 'run-1',
    });

    // The run has no Issue to name the session after, but it still gets one
    // of its own: the shared session of the CLI is not an isolation.
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.chatgptSession).toBe('10x-review-run-1');
    }
    expect(run.chatgptSession).toBe('10x-review-run-1');
  });

  it('gives two runs without an Issue two sessions', async () => {
    const { runReviewPipeline } = await import('../src/pipeline/review.js');
    const first = await runReviewPipeline({
      backend: recordingBackend().backend,
      target: { cwd: repo },
      collect: async () => contextOf(),
      runId: 'run-1',
    });
    const second = await runReviewPipeline({
      backend: recordingBackend().backend,
      target: { cwd: repo },
      collect: async () => contextOf(),
      runId: 'run-2',
    });

    expect(first.chatgptSession).not.toBe(second.chatgptSession);
  });
});
