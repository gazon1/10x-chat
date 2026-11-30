import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { calls } = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));

// The pipeline is the seam of the test: the command line is what the test
// drives, and the options the command hands to the pipeline are what it reads.
vi.mock('../src/pipeline/review.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/pipeline/review.js')>();
  return {
    ...actual,
    runReviewPipeline: async (options: Record<string, unknown>) => {
      calls.push(options);
      return {
        id: 'run-1',
        report: '# the report',
        steps: [],
        verdict: 'APPROVE',
        verdictReason: '',
      };
    },
  };
});

/** Run the review command and return what it printed and its exit code. */
async function run(args: string[]): Promise<{ output: string; code: number }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exit;
  let code = 0;
  console.log = (...a: unknown[]) => logs.push(a.join(' '));
  console.error = (...a: unknown[]) => logs.push(a.join(' '));
  (process.exit as (code?: number) => never) = (value?: number) => {
    code = value ?? 0;
    throw new Error('exit');
  };
  const { createReviewCommand } = await import('../src/cli/review.js');
  try {
    await createReviewCommand().parseAsync(args, { from: 'user' });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'exit') throw error;
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exit = origExit;
  }
  return { output: logs.join('\n'), code };
}

describe('the options of the review command', () => {
  let home = '';
  let before: string | undefined;

  beforeEach(async () => {
    calls.length = 0;
    home = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-review-cli-'));
    before = process.env.TEN_X_CHAT_HOME;
    process.env.TEN_X_CHAT_HOME = home;
  });

  afterEach(() => {
    if (before === undefined) delete process.env.TEN_X_CHAT_HOME;
    else process.env.TEN_X_CHAT_HOME = before;
  });

  it('carries the profile and the session override to the pipeline independently', async () => {
    // The session is not a profile and the profile is not a session: both
    // options reach the pipeline, and neither of them replaces the other.
    const result = await run([
      '--pr',
      '130',
      '--issue',
      '125',
      '--profile',
      'deep',
      '--chatgpt-session',
      'session-issue-125',
    ]);

    expect(result.code).toBe(0);
    expect(calls).toHaveLength(1);
    const options = calls[0] ?? {};
    expect(options.profile).toBe('deep');
    expect(options.chatgptSession).toBe('session-issue-125');
    expect(options.target).toMatchObject({ pr: 130, issue: 125 });
  });

  it('refuses an empty session override', async () => {
    const result = await run(['--pr', '130', '--chatgpt-session', '   ']);

    expect(result.code).toBe(1);
    expect(result.output).toContain('--chatgpt-session');
    expect(calls).toHaveLength(0);
  });

  it('hands the session over as it was given, without trimming it', async () => {
    // A trimmed session is a different session: the value that reaches the
    // backend must be the value the user named.
    const result = await run(['--pr', '130', '--chatgpt-session', ' session-issue-125 ']);

    expect(result.code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.chatgptSession).toBe(' session-issue-125 ');
  });
});
