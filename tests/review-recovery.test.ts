import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createChatgptUseBackend, type ProcessRunner } from '../src/backend/chatgpt-use.js';
import { resetSharedRequestQueues } from '../src/backend/queue.js';
import { recoveryRequestOf } from '../src/pipeline/recovery.js';
import { persistRun, runReviewPipeline } from '../src/pipeline/review.js';
import { schemaPathFor } from '../src/pipeline/schemas.js';
import type { ReviewContext, ReviewRun } from '../src/pipeline/types.js';

/** The help of the CLI double: it advertises the flags the adapter needs. */
function helpFor(subcommand: string, flags: string[]): string {
  return `Usage: chatgpt-use ${subcommand} [OPTIONS]\n\nOptions:\n${flags
    .map((flag) => `  ${flag} <VALUE>`)
    .join('\n')}\n`;
}

/** The structured answer of a stage, read from the schema of the request. */
async function structuredFor(schemaPath: string): Promise<unknown> {
  const schema = JSON.parse(await readFile(schemaPath, 'utf-8')) as {
    properties?: Record<string, unknown>;
  };
  const properties = schema.properties ?? {};
  if ('findings' in properties) return { findings: [], decisions: [] };
  if ('verdicts' in properties) return { verdicts: [] };
  return { recommendations: [] };
}

/** The context of a review of a local repository without a governing Issue. */
function contextOf(repoRoot: string): ReviewContext {
  return {
    repoRoot,
    repository: 'owner/name',
    repositoryUrl: 'https://github.com/owner/name',
    pr: 130,
    prUrl: 'https://github.com/owner/name/pull/130',
    title: 'Pass per-request sessions and output schemas',
    baseRef: 'main',
    baseSha: 'abc123',
    headRef: 'feature',
    headSha: 'def456',
    changedFiles: ['src/app.ts'],
    trackedFiles: ['src/app.ts'],
    deletedFiles: [],
    secretFiles: [],
    diff: '--- a/src/app.ts\n+++ b/src/app.ts\n+export function run() {}',
    diffTruncated: false,
  } as unknown as ReviewContext;
}

describe('the recovery of a review run', () => {
  let home = '';
  let before: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-review-recovery-'));
    before = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
  });

  afterEach(() => {
    resetSharedRequestQueues();
    if (before === undefined) delete process.env.TEN_X_CHAT_HOME;
    else process.env.TEN_X_CHAT_HOME = before;
  });

  it('resumes and cancels with the session and the schema of the persisted run', async () => {
    // The record of a run is what a later recovery reads: the session of the
    // run and the schema of its stage must reach the CLI again, and a request
    // that continues another one must keep its own id.
    const calls: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        calls.push(args);
        if (args.includes('--help')) {
          return {
            code: 0,
            stdout: helpFor('ask', ['--session', '--output-schema', '--json']),
            stderr: '',
            timedOut: false,
          };
        }
        if (args.includes('--version')) {
          return { code: 0, stdout: 'chatgpt-use 0.1.0\n', stderr: '', timedOut: false };
        }
        // `ask` names the request with a flag, `resume` and `cancel` name it
        // as an argument.
        const id = args.includes('--request-id')
          ? args[args.indexOf('--request-id') + 1]
          : (args[1] ?? 'req');
        if (args[0] === 'cancel') {
          return {
            code: 0,
            stdout: JSON.stringify({ status: 'cancelled', request_id: id }),
            stderr: '',
            timedOut: false,
          };
        }
        const schemaPath = args.includes('--output-schema')
          ? args[args.indexOf('--output-schema') + 1]
          : undefined;
        const structured = schemaPath ? await structuredFor(schemaPath) : undefined;
        return {
          code: 0,
          stdout: JSON.stringify({
            status: 'completed',
            request_id: id,
            conversation_id: 'conv-1',
            result: structured === undefined ? { text: 'ok' } : { structured },
          }),
          stderr: '',
          timedOut: false,
        };
      },
    };
    const backend = createChatgptUseBackend({ runner });

    const run = await runReviewPipeline({
      backend,
      target: { cwd: home },
      collect: async () => contextOf(home),
      chatgptSession: 'session-issue-125',
      runId: 'run-recovery',
    });
    const dir = path.join(home, 'reviews', 'run-recovery');
    await persistRun(run, dir);
    const stored = JSON.parse(await readFile(path.join(dir, 'review.json'), 'utf-8')) as ReviewRun;

    expect(stored.chatgptSession).toBe('session-issue-125');

    // The record names the request of every step that reached the backend and
    // the stage it was — the stage says which schema the request carried.
    const reviewerStep = stored.steps.find((candidate) => candidate.id === 'review-correctness');
    expect(reviewerStep?.requestId).toBe('run-recovery-correctness');
    expect(reviewerStep?.stage).toBe('reviewer');

    // The recovery of the run: the request that continues the interrupted one
    // is rebuilt from the persisted record, not from what the caller knows.
    const recovery = await recoveryRequestOf(stored, 'review-correctness');
    expect(recovery).toBeDefined();
    expect(recovery?.requestId).toBe('run-recovery-correctness');
    expect(recovery?.chatgptSession).toBe('session-issue-125');

    const resumed = await backend.resume({
      requestId: recovery!.requestId,
      prompt: 'the interrupted request',
      chatgptSession: recovery!.chatgptSession,
      outputSchema: recovery!.outputSchema,
    });

    expect(resumed.ok, JSON.stringify(resumed.ok ? '' : resumed.failure)).toBe(true);
    const resumeCall = calls.find((args) => args[0] === 'resume' && !args.includes('--help'));
    expect(resumeCall).toBeDefined();
    expect(resumeCall?.[resumeCall!.indexOf('--session') + 1]).toBe('session-issue-125');
    expect(resumeCall?.[resumeCall!.indexOf('--output-schema') + 1]).toBe(recovery!.outputSchema);
    expect(resumeCall?.[resumeCall!.indexOf('--output-schema') + 1]).toBe(
      await schemaPathFor('reviewer'),
    );
    // The request that continues another one keeps its own id.
    expect(resumeCall?.[1]).toBe('run-recovery-correctness');

    // The cancellation of the same run carries the session of the record too.
    const cancelled = await backend.cancel(recovery!.requestId, {
      chatgptSession: recovery!.chatgptSession,
    });

    expect(cancelled.ok, JSON.stringify(cancelled.ok ? '' : cancelled.failure)).toBe(true);
    const cancelCall = calls.find((args) => args[0] === 'cancel' && !args.includes('--help'));
    expect(cancelCall).toBeDefined();
    expect(cancelCall?.[cancelCall!.indexOf('--session') + 1]).toBe('session-issue-125');
  });
});
