import { describe, expect, it } from 'vitest';
import { renderReviewReport } from '../src/pipeline/report.js';
import type { ReviewRun } from '../src/pipeline/types.js';

/**
 * The provenance of the layer of the repository — as the report says it.
 *
 * A reader of the report must know whether the change under review could have
 * changed the review itself: the report says whether the definitions of the
 * repository were read, where they came from and what they were not allowed
 * to replace.
 */

/** The layer of a repository — as it is stored in the record of a run. */
const PROJECT = {
  root: '/repo',
  added: [
    { id: 'security', kind: 'profiles' },
    { id: 'security', kind: 'prompts' },
  ],
  refused: [
    {
      id: 'correctness',
      kind: 'prompts',
      owner: 'built-in',
      reason: 'may not replace a definition',
    },
  ],
};

/** The provenance of a run — with the layer of the repository, or without. */
function definition(project?: typeof PROJECT): NonNullable<ReviewRun['definition']> {
  return {
    version: 1,
    profileId: 'standard',
    summary: 'the full review',
    builtin: true,
    layer: 'packaged',
    source: '/packaged/profiles/standard.yaml',
    profileHash: 'a'.repeat(64),
    hash: 'b'.repeat(64),
    coverage: {
      roles: ['correctness'],
      verification: true,
      assessment: true,
      settleEveryFinding: false,
      requiresIssue: false,
    },
    persisted: true,
    prompts: [],
    ...(project ? { project } : {}),
  } as unknown as NonNullable<ReviewRun['definition']>;
}

/** A run that holds nothing but a provenance. */
function runWith(project?: typeof PROJECT): ReviewRun {
  return {
    runId: 'run-1',
    verdict: 'APPROVE',
    verdictReason: 'nothing blocks the change',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    steps: [],
    findings: [],
    decisions: [],
    definition: definition(project),
  } as unknown as ReviewRun;
}

describe('the layer of the repository in the report', () => {
  it('says that the definitions of the repository were not read', () => {
    const report = renderReviewReport(runWith());

    expect(report).toContain('- Project configuration: not enabled');
    expect(report).toContain('the definitions of the repository were not read');
  });

  it('says what the layer of the repository added and what it could not replace', () => {
    const report = renderReviewReport(runWith(PROJECT));

    expect(report).toContain('- Project configuration: enabled — /repo');
    // The additions are named per kind: a profile and a prompt live in two
    // namespaces, and the repository added both of the same id.
    expect(report).toContain('It added profiles: security');
    expect(report).toContain('It added prompts: security');
    expect(report).toContain('It was not allowed to add: correctness (prompts)');
  });
});
