import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createChatgptUseBackend, type ProcessRunner } from '../src/backend/chatgpt-use.js';
import { resetSharedRequestQueues } from '../src/backend/queue.js';
import { recoveryRequestOf } from '../src/pipeline/recovery.js';
import { persistRun, runReviewPipeline } from '../src/pipeline/review.js';
import { resetSchemaPathCache, schemaHashOf, schemaPathFor } from '../src/pipeline/schemas.js';
import type { ReviewContext, ReviewRun } from '../src/pipeline/types.js';
import { fixtureDir, removeFixtureDirs } from './trusted-fixtures.js';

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

  afterEach(async () => {
    await removeFixtureDirs();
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
    // The program of the CLI is opened and its identity is read, so the command
    // has to name a real file even when the fake runner answers the traffic.
    const programDir = await fixtureDir('ten-x-chat-recovery-cli-');
    const program = path.join(programDir, 'chatgpt-use');
    await writeFile(program, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
    const backend = createChatgptUseBackend({ runner, command: program });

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

    // The record names the request of every step that reached the backend, the
    // stage it was — the stage says which schema the request carried — and the
    // identity of that schema.
    const reviewerStep = stored.steps.find((candidate) => candidate.id === 'review-correctness');
    expect(reviewerStep?.requestId).toBe('run-recovery-correctness');
    expect(reviewerStep?.stage).toBe('reviewer');
    expect(reviewerStep?.schemaHash).toBe(schemaHashOf('reviewer'));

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
      outputSchemaPath: recovery!.outputSchemaPath,
    });

    expect(resumed.ok, JSON.stringify(resumed.ok ? '' : resumed.failure)).toBe(true);
    const resumeCall = calls.find((args) => args[0] === 'resume' && !args.includes('--help'));
    expect(resumeCall).toBeDefined();
    expect(resumeCall?.[resumeCall!.indexOf('--session') + 1]).toBe('session-issue-125');
    expect(resumeCall?.[resumeCall!.indexOf('--output-schema') + 1]).toBe(
      recovery!.outputSchemaPath,
    );
    expect(resumeCall?.[resumeCall!.indexOf('--output-schema') + 1]).toBe(
      await schemaPathFor('reviewer'),
    );
    // The request that continues another one keeps its own id.
    expect(resumeCall?.[1]).toBe('run-recovery-correctness');

    // The first asks of the run carry the session of the run and the schema of
    // their stage: the record of the run is not the only place the recovery
    // reads the session from — the argv of the request says it too.
    const asks = calls.filter((args) => args[0] === 'ask' && !args.includes('--help'));
    expect(asks.length).toBeGreaterThan(0);
    const stageSchemas = [
      await schemaPathFor('reviewer'),
      await schemaPathFor('verification'),
      await schemaPathFor('assessment'),
    ];
    for (const ask of asks) {
      expect(ask[ask.indexOf('--session') + 1]).toBe('session-issue-125');
      expect(stageSchemas).toContain(ask[ask.indexOf('--output-schema') + 1]);
    }
    // Every ask of the run carries the schema of *its own* stage: the schema
    // of the reviewers, the schema of the verification and the schema of the
    // advisory assessment are three different contracts, and an ask that
    // carried the schema of another stage would be judged against a contract
    // it was never asked for.
    const schemaOfStep = new Map<string, string>([
      ['correctness', await schemaPathFor('reviewer')],
      ['architecture', await schemaPathFor('reviewer')],
      ['tests', await schemaPathFor('reviewer')],
      ['verify', await schemaPathFor('verification')],
      ['improvements', await schemaPathFor('assessment')],
    ]);
    for (const ask of asks) {
      const id = ask[ask.indexOf('--request-id') + 1] ?? '';
      const step = id.replace(/^run-recovery-/, '');
      const expected = schemaOfStep.get(step);
      expect(expected, `the ask of '${id}' names no known step`).toBeDefined();
      expect(ask[ask.indexOf('--output-schema') + 1]).toBe(expected);
    }
    // The ask of the stage of the record carries the schema of that stage.
    const reviewerAsk = asks.find(
      (ask) => ask[ask.indexOf('--request-id') + 1] === 'run-recovery-correctness',
    );
    expect(reviewerAsk?.[reviewerAsk!.indexOf('--output-schema') + 1]).toBe(
      await schemaPathFor('reviewer'),
    );
    // Every ask of the run names its own request: the receipt of a stage is
    // the id of that stage.
    const ids = asks.map((ask) => ask[ask.indexOf('--request-id') + 1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('run-recovery-correctness');

    // The cancellation of the same run carries the session of the record too.
    const cancelled = await backend.cancel(recovery!.requestId, {
      chatgptSession: recovery!.chatgptSession,
    });

    expect(cancelled.ok, JSON.stringify(cancelled.ok ? '' : cancelled.failure)).toBe(true);
    const cancelCall = calls.find((args) => args[0] === 'cancel' && !args.includes('--help'));
    expect(cancelCall).toBeDefined();
    expect(cancelCall?.[cancelCall!.indexOf('--session') + 1]).toBe('session-issue-125');
  });

  it('refuses the recovery of a request whose schema is not the schema of the run', async () => {
    // The request was made with one schema and the record says which one: a
    // recovery under another schema would judge the answer of the model
    // against a contract it was never asked for.
    const run = {
      id: 'run-stale',
      chatgptSession: 'session-issue-125',
      steps: [
        {
          id: 'review-correctness',
          status: 'failed',
          requestId: 'run-stale-correctness',
          stage: 'reviewer',
          schemaHash: 'a-hash-of-another-schema',
        },
      ],
    } as unknown as ReviewRun;

    expect(await recoveryRequestOf(run, 'review-correctness')).toBeUndefined();
  });

  it('refuses the recovery of a request whose record names no schema identity', async () => {
    // A record of a version that knew the schema of a request but not its
    // identity cannot prove which schema the request was made with: the check
    // fails closed, and the request is not continued under a guessed contract.
    const run = {
      id: 'run-without-identity',
      chatgptSession: 'session-issue-125',
      steps: [
        {
          id: 'review-correctness',
          status: 'failed',
          requestId: 'run-without-identity-correctness',
          stage: 'reviewer',
        },
      ],
    } as unknown as ReviewRun;

    expect(await recoveryRequestOf(run, 'review-correctness')).toBeUndefined();
  });

  it('refuses the recovery of a request whose record names no request id', async () => {
    // A step that never reached the backend has no request to continue: the
    // record names no id, and a recovery that guessed one would ask the model
    // a second time.
    const run = {
      id: 'run-without-request',
      chatgptSession: 'session-issue-125',
      steps: [
        {
          id: 'review-correctness',
          status: 'failed',
          stage: 'reviewer',
          schemaHash: schemaHashOf('reviewer'),
        },
      ],
    } as unknown as ReviewRun;

    expect(await recoveryRequestOf(run, 'review-correctness')).toBeUndefined();
  });

  it('refuses the recovery of a request whose record names no stage', async () => {
    // The stage says which schema the request carried. A record without it
    // cannot name the schema, and the check fails closed.
    const run = {
      id: 'run-without-stage',
      chatgptSession: 'session-issue-125',
      steps: [
        {
          id: 'review-correctness',
          status: 'failed',
          requestId: 'run-without-stage-correctness',
          schemaHash: schemaHashOf('reviewer'),
        },
      ],
    } as unknown as ReviewRun;

    expect(await recoveryRequestOf(run, 'review-correctness')).toBeUndefined();
  });

  it('refuses the recovery of a request whose stage is not a stage of the application', async () => {
    // The kinds of the stages are closed and owned by the application: a
    // record that names a stage of another version cannot resolve a schema
    // for it, and the recovery fails closed instead of throwing.
    const run = {
      id: 'run-unknown-stage',
      chatgptSession: 'session-issue-125',
      steps: [
        {
          id: 'review-correctness',
          status: 'failed',
          requestId: 'run-unknown-stage-correctness',
          stage: 'normalize',
          schemaHash: schemaHashOf('reviewer'),
        },
      ],
    } as unknown as ReviewRun;

    expect(await recoveryRequestOf(run, 'review-correctness')).toBeUndefined();
  });

  it('recovers the request of a step after a restart of the process', async () => {
    // A restart changes nothing of the record: the file on the disk is the
    // only source of the recovery, and the schema it names is the one of the
    // run — the cache of the paths is a cache, not a state.
    const run = {
      id: 'run-restarted',
      chatgptSession: 'session-issue-125',
      steps: [
        {
          id: 'review-correctness',
          status: 'failed',
          requestId: 'run-restarted-correctness',
          stage: 'reviewer',
          schemaHash: schemaHashOf('reviewer'),
        },
      ],
    } as unknown as ReviewRun;
    const dir = path.join(home, 'reviews', 'run-restarted');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'review.json'), JSON.stringify(run), 'utf-8');

    // The process restarts: nothing is in memory any more.
    resetSchemaPathCache();

    const stored = JSON.parse(await readFile(path.join(dir, 'review.json'), 'utf-8')) as ReviewRun;
    const recovery = await recoveryRequestOf(stored, 'review-correctness');

    expect(recovery).toBeDefined();
    expect(recovery?.requestId).toBe('run-restarted-correctness');
    expect(recovery?.chatgptSession).toBe('session-issue-125');
    // The schema of the stage is written again — the file of the schema is
    // rebuilt from the definitions of the stage, and the identity of the
    // schema of the record is the identity of those definitions.
    expect(recovery?.outputSchemaPath).toBe(await schemaPathFor('reviewer'));
    const written = JSON.parse(await readFile(recovery!.outputSchemaPath, 'utf-8')) as {
      required?: string[];
    };
    expect(written.required).toEqual(['findings', 'decisions']);
  });
});
