import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeBackend } from '../src/backend/index.js';
import {
  builtinReviewCatalog,
  type ReviewCatalog,
  ReviewCatalogError,
  type ReviewCatalogRecord,
  type ReviewProfileDefinition,
  type ReviewPromptDefinition,
} from '../src/pipeline/catalog.js';
import { findingId } from '../src/pipeline/findings.js';
import { verdictOf } from '../src/pipeline/report.js';
import { REVIEW_STEP_IDS, runReviewPipeline } from '../src/pipeline/review.js';
import { resolveReviewProfile } from '../src/pipeline/stages.js';
import type { ReviewContext, ReviewProfileCoverage, ReviewRun } from '../src/pipeline/types.js';

let home: string;
let repo: string;
let revision: string;
let originalHome: string | undefined;

beforeEach(async () => {
  originalHome = process.env.TEN_X_CHAT_HOME;
  home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-stages-'));
  process.env.TEN_X_CHAT_HOME = home;
  repo = await mkdtemp(path.join(os.tmpdir(), '10x-chat-stages-repo-'));
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(
    path.join(repo, 'src', 'app.ts'),
    'export function run(input: string) {\n  return exec(input);\n}',
    'utf-8',
  );
  const { execFile } = await import('node:child_process');
  const git = (...args: string[]) =>
    new Promise<string>((resolve, reject) => {
      execFile(
        'git',
        ['-c', 'user.email=t@example.com', '-c', 'user.name=Test', ...args],
        { cwd: repo },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())),
      );
    });
  await git('init', '--initial-branch=main');
  await git('add', '.');
  await git('commit', '-m', 'first');
  revision = await git('rev-parse', 'HEAD');
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.TEN_X_CHAT_HOME;
  else process.env.TEN_X_CHAT_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

/** The context of a review over the temporary repository. */
function contextOf(overrides: Partial<ReviewContext> = {}): ReviewContext {
  return {
    repoRoot: repo,
    repository: 'owner/name',
    repositoryUrl: 'https://github.com/owner/name',
    pr: 42,
    prUrl: 'https://github.com/owner/name/pull/42',
    title: 'Add the run function',
    baseRef: 'main',
    baseSha: revision,
    headRef: 'feature',
    headSha: revision,
    changedFiles: ['src/app.ts'],
    trackedFiles: ['src/app.ts'],
    deletedFiles: [],
    secretFiles: [],
    diff: '--- a/src/app.ts\n+++ b/src/app.ts\n+export function run() {}',
    diffTruncated: false,
    ...overrides,
  };
}

/** The answer of a reviewer that finds nothing. */
const CLEAN = JSON.stringify({ findings: [], decisions: [] });

/** The finding the reviewers report — the same defect, seen twice. */
const FINDING = {
  title: 'Unchecked input reaches the sink',
  severity: 'BLOCKING',
  category: 'correctness',
  file: 'src/app.ts',
  line: 2,
  problem: 'The input of run() reaches exec() without a check.',
  impact: 'A caller with a hostile input executes an arbitrary command.',
  evidence: ['exec(input)'],
  fix: 'Validate the input before the call.',
};

/** The rules of a full review that finds nothing on a clean repository. */
const CLEAN_RULES = [
  { prompt: '# Independent correctness reviewer', answer: CLEAN },
  { prompt: '# Independent architecture reviewer', answer: CLEAN },
  { prompt: '# Independent tests reviewer', answer: CLEAN },
];

/** The rules of a full review that reports one finding and confirms it. */
const FINDING_RULES = [
  {
    prompt: '# Independent correctness reviewer',
    answer: JSON.stringify({ findings: [FINDING], decisions: [] }),
  },
  { prompt: '# Independent architecture reviewer', answer: CLEAN },
  { prompt: '# Independent tests reviewer', answer: CLEAN },
  {
    prompt: '# Verification',
    answer: JSON.stringify({
      verdicts: [
        {
          id: findingId({ file: FINDING.file, line: FINDING.line, title: FINDING.title }),
          verdict: 'confirmed',
          evidence: 'exec(input) is called with the raw input',
        },
      ],
    }),
  },
];

/** A backend that records the prompts it was asked. */
function recording(rules: Parameters<typeof createFakeBackend>[0]) {
  const backend = createFakeBackend(rules);
  const prompts: string[] = [];
  return {
    prompts,
    backend: {
      ...backend,
      ask: (request: Parameters<typeof backend.ask>[0]) => {
        prompts.push(request.prompt);
        return backend.ask(request);
      },
    },
  };
}

/** A catalog of one profile — a definition of the test, not of the application. */
function catalogOf(
  coverage: ReviewProfileCoverage,
  prompts: Partial<Record<string, string>> = {},
): ReviewCatalog {
  const profile: ReviewProfileDefinition = {
    id: 'test',
    summary: 'a profile of the test',
    coverage,
    prompts: {
      correctness: 'correctness',
      architecture: 'architecture',
      tests: 'tests',
      assessment: 'assessment',
      ...prompts,
    },
    source: 'test',
    builtin: false,
    version: 1,
  };
  const definitions: ReviewPromptDefinition[] = (
    [
      ['correctness', 'correctness'],
      ['architecture', 'architecture'],
      ['tests', 'tests'],
      ['assessment', 'assessment'],
    ] as const
  ).map(([id, stage]) => ({
    id,
    stage,
    instructions: `# Independent ${stage} reviewer\n\nThe instructions of ${stage}.`,
    source: 'test',
    builtin: false,
    version: 1,
  }));
  const profileRecord = Object.create(null) as ReviewCatalogRecord<ReviewProfileDefinition>;
  profileRecord.test = profile;
  const promptRecord = Object.create(null) as ReviewCatalogRecord<ReviewPromptDefinition>;
  for (const definition of definitions) promptRecord[definition.id] = definition;
  return { profiles: profileRecord, prompts: promptRecord };
}

describe('the plan of a run', () => {
  it('orders the reviewer passes as the coverage declares them', () => {
    const plan = resolveReviewProfile(
      catalogOf({
        roles: ['tests', 'correctness'],
        verification: true,
        assessment: false,
        settleEveryFinding: false,
        requiresIssue: false,
      }),
      'test',
    );

    expect(plan.stages.map((stage) => [stage.kind, stage.id])).toEqual([
      ['reviewer', 'review-tests'],
      ['reviewer', 'review-correctness'],
      ['verification', 'verify-findings'],
      ['normalize', 'normalize-findings'],
    ]);
  });

  it('runs the verification before the merge and the assessment last', () => {
    const plan = resolveReviewProfile(
      catalogOf({
        roles: ['correctness'],
        verification: true,
        assessment: true,
        settleEveryFinding: false,
        requiresIssue: false,
      }),
      'test',
    );

    expect(plan.stages.map((stage) => stage.kind)).toEqual([
      'reviewer',
      'verification',
      'normalize',
      'assessment',
    ]);
  });

  it('is frozen — a consumer cannot rewrite the plan of a run', () => {
    const plan = resolveReviewProfile(
      catalogOf({
        roles: ['correctness'],
        verification: false,
        assessment: false,
        settleEveryFinding: false,
        requiresIssue: false,
      }),
      'test',
    );

    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.stages)).toBe(true);
    // The coverage of the packaged catalog is frozen by the loader, so the
    // plan of a real run is immutable in every field it carries.
    expect(Object.isFrozen(resolveReviewProfile(builtinReviewCatalog(), 'standard').coverage)).toBe(
      true,
    );
  });

  it('freezes every stage of the plan — the array alone does not freeze its elements', () => {
    const plan = resolveReviewProfile(
      catalogOf({
        roles: ['correctness'],
        verification: false,
        assessment: false,
        settleEveryFinding: false,
        requiresIssue: false,
      }),
      'test',
    );

    const stage = plan.stages[0] as { instructions: string; kind: string };
    expect(Object.isFrozen(stage)).toBe(true);
    expect(() => {
      stage.instructions = 'Modified instructions';
    }).toThrow(TypeError);
    expect(() => {
      stage.kind = 'assessment';
    }).toThrow(TypeError);
    expect(stage.instructions).toContain('# Independent correctness reviewer');
  });

  it('refuses an unknown profile', () => {
    const catalog = catalogOf({
      roles: ['correctness'],
      verification: true,
      assessment: true,
      settleEveryFinding: false,
      requiresIssue: false,
    });

    expect(() => resolveReviewProfile(catalog, 'missing')).toThrow(ReviewCatalogError);
  });

  it('refuses a profile that names no prompt for a stage it runs', () => {
    const catalog = catalogOf(
      {
        roles: ['correctness'],
        verification: false,
        assessment: false,
        settleEveryFinding: false,
        requiresIssue: false,
      },
      { correctness: undefined },
    );

    expect(() => resolveReviewProfile(catalog, 'test')).toThrow(ReviewCatalogError);
  });
});

describe('the executor of the stages', () => {
  it('asks the reviewers in order, the verification after them and the assessment last', async () => {
    const { backend, prompts } = recording(FINDING_RULES);

    await runReviewPipeline({
      backend,
      target: { cwd: repo },
      collect: async () => contextOf(),
    });

    expect(prompts.map((prompt) => prompt.split('\n')[0])).toEqual([
      '# Independent correctness reviewer',
      '# Independent architecture reviewer',
      '# Independent tests reviewer',
      '# Verification',
      '# The remediation plan',
    ]);
  });

  it('names every stage a profile omits and asks for nothing of it', async () => {
    const { backend, prompts } = recording(CLEAN_RULES);

    const run = await runReviewPipeline({
      backend,
      target: { cwd: repo },
      collect: async () => contextOf(),
      profile: 'quick',
    });

    expect(prompts.map((prompt) => prompt.split('\n')[0])).toEqual([
      '# Independent correctness reviewer',
    ]);
    expect(run.steps.map((step) => step.id)).toEqual([...REVIEW_STEP_IDS]);
    const byId = new Map(run.steps.map((step) => [step.id, step]));
    expect(byId.get('review-architecture')?.status).toBe('skipped');
    expect(byId.get('verify-findings')?.status).toBe('skipped');
    expect(byId.get('verify-findings')?.detail).toContain('quick');
  });

  it('fails the step of a reviewer that fails, and keeps the other passes', async () => {
    const { backend, prompts } = recording([
      { prompt: '# Independent correctness reviewer', failure: 'unavailable' as const },
      { prompt: '# Independent architecture reviewer', answer: CLEAN },
      { prompt: '# Independent tests reviewer', answer: CLEAN },
    ]);

    const run = await runReviewPipeline({
      backend,
      target: { cwd: repo },
      collect: async () => contextOf(),
    });

    const byId = new Map(run.steps.map((step) => [step.id, step]));
    expect(byId.get('review-correctness')?.status).toBe('failed');
    expect(byId.get('review-architecture')?.status).toBe('passed');
    // The failed pass has no candidate, so there is nothing to verify.
    expect(prompts).toHaveLength(4);
    expect(run.verdict).toBe('REQUEST CHANGES');
  });

  it('fails the step of a reviewer that answers with an invalid payload', async () => {
    const { backend } = recording([
      {
        prompt: '# Independent correctness reviewer',
        answer: 'I looked at the change and it looks fine.',
      },
      { prompt: '# Independent architecture reviewer', answer: CLEAN },
      { prompt: '# Independent tests reviewer', answer: CLEAN },
    ]);

    const run = await runReviewPipeline({
      backend,
      target: { cwd: repo },
      collect: async () => contextOf(),
    });

    const byId = new Map(run.steps.map((step) => [step.id, step]));
    expect(byId.get('review-correctness')?.status).toBe('failed');
    expect(run.verdict).toBe('REQUEST CHANGES');
  });

  it('cancels a stage that starts after the run was cancelled', async () => {
    const controller = new AbortController();
    const backend = createFakeBackend(CLEAN_RULES);
    const prompts: string[] = [];
    controller.abort();

    const run = await runReviewPipeline({
      backend: {
        ...backend,
        ask: (request: Parameters<typeof backend.ask>[0]) => {
          prompts.push(request.prompt);
          return backend.ask(request);
        },
      },
      target: { cwd: repo },
      collect: async () => contextOf(),
      signal: controller.signal,
    });

    expect(prompts).toHaveLength(0);
    const byId = new Map(run.steps.map((step) => [step.id, step]));
    expect(byId.get('review-correctness')?.status).toBe('failed');
    expect(byId.get('review-correctness')?.detail).toContain('cancelled');
    expect(run.verdict).toBe('REQUEST CHANGES');
  });

  it('approves a clean change of a profile that verifies the findings', async () => {
    const run = await runReviewPipeline({
      backend: createFakeBackend(CLEAN_RULES),
      target: { cwd: repo },
      collect: async () => contextOf(),
    });

    expect(run.verdict).toBe('APPROVE');
    expect(run.findings).toEqual([]);
  });

  it('never approves a change with a profile that does not verify the findings', async () => {
    const run = await runReviewPipeline({
      backend: createFakeBackend(CLEAN_RULES),
      target: { cwd: repo },
      collect: async () => contextOf(),
      profile: 'quick',
    });

    expect(run.verdict).not.toBe('APPROVE');
    // The stages the profile omits are its coverage and not unfinished work:
    // the reason is the coverage of the profile, which verifies nothing.
    expect(run.verdictReason).toContain('does not verify the findings');
  });

  it('refuses to approve a record of a profile that does not verify the findings', () => {
    // The gate of the verdict belongs to the application: it holds even for a
    // record that claims every step passed.
    const record = {
      profile: 'quick',
      steps: [],
      findings: [],
    } as unknown as ReviewRun;

    expect(verdictOf(record).verdict).toBe('REQUEST CHANGES');
    expect(verdictOf(record).reason).toContain('does not verify');
  });

  it('refuses a profile it does not know before it asks anything', async () => {
    const { backend, prompts } = recording(CLEAN_RULES);

    await expect(
      runReviewPipeline({
        backend,
        target: { cwd: repo },
        collect: async () => contextOf(),
        profile: 'nonexistent' as never,
      }),
    ).rejects.toThrow();

    expect(prompts).toHaveLength(0);
  });
});
