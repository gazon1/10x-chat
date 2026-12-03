import { describe, expect, it } from 'vitest';
import {
  groundRequirements,
  orderPlan,
  parseImprovementRecommendationsFromValue,
  reconcilePlan,
} from '../src/pipeline/findings.js';
import { renderReviewReport } from '../src/pipeline/report.js';
import type { ReviewRun } from '../src/pipeline/types.js';

/** A plan item as the assessment answers it. */
const ITEM = {
  id: 'guard-the-empty-input',
  title: 'Fix the unhandled empty input',
  rationale: 'The caller passes an empty list and the code throws.',
  evidence: ['src/pipeline/review.ts'],
  benefit: 'The call stops the run instead of failing.',
  scope: 'One guard in the entry point.',
  priority: 'REQUIRED',
  separateWork: true,
  kind: 'fix',
  dependsOn: ['add-the-empty-input-test'],
  findingIds: ['f-finding'],
  acceptanceCriteria: ['The guard is in place and the test fails without it.'],
  nonGoals: ['The validation of the other fields stays as it is.'],
};

/** The item the plan of the test depends on. */
const FIRST = {
  ...ITEM,
  id: 'add-the-empty-input-test',
  title: 'Add the test of the empty input',
  kind: 'test',
  dependsOn: [],
  findingIds: [],
  priority: 'RECOMMENDED' as const,
};

/** A run that holds nothing but a plan. */
function runWith(improvements: ReviewRun['improvements']): ReviewRun {
  return {
    runId: 'run-1',
    verdict: 'APPROVE',
    verdictReason: 'nothing blocks the change',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:00.000Z',
    steps: [],
    findings: [],
    decisions: [],
    improvements,
  } as unknown as ReviewRun;
}

describe('the remediation plan', () => {
  it('reads the plan of an answer', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [FIRST, ITEM],
      rejected: [{ title: 'Replace the queue', reason: 'The queue is not the bottleneck yet.' }],
    });

    expect(parsed.missing).toBe(false);
    expect(parsed.invalid).toEqual([]);
    // Array order is preserved as the stable tie-breaker among independent items.
    expect(parsed.recommendations.map((item) => item.id)).toEqual([
      'add-the-empty-input-test',
      'guard-the-empty-input',
    ]);
    const item = parsed.recommendations[1];
    expect(item?.kind).toBe('fix');
    expect(item?.priority).toBe('REQUIRED');
    expect(item?.dependsOn).toEqual(['add-the-empty-input-test']);
    expect(item?.findingIds).toEqual(['f-finding']);
    expect(item?.acceptanceCriteria).toEqual([
      'The guard is in place and the test fails without it.',
    ]);
    expect(item?.nonGoals).toEqual(['The validation of the other fields stays as it is.']);
    expect(parsed.rejected).toEqual([
      { title: 'Replace the queue', reason: 'The queue is not the bottleneck yet.' },
    ]);
  });

  it('refuses an item that leaves out a field the contract requires', () => {
    // The contract of the assessment requires id, kind, findingIds,
    // acceptanceCriteria and nonGoals. There is one parser and one contract:
    // an answer of another shape is a broken answer, never an item with the
    // fields of another version filled in.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [
        {
          title: 'A recommendation',
          rationale: 'why',
          evidence: ['src/a.ts'],
          benefit: 'the benefit',
          scope: 'the scope',
          priority: 'OPTIONAL',
          separateWork: false,
        },
      ],
      rejected: [],
    });

    // The kind is the discriminator of the item: without it no branch of the
    // contract can be read at all, so the kind is what the answer is told
    // about. The entry is refused whole — it is never an item of a shorter
    // shape with the fields of another version filled in.
    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('recommendations[0]: kind');
  });

  it('names every required field an item with a kind leaves out', () => {
    const { id: _id, findingIds: _ids, acceptanceCriteria: _criteria, ...rest } = ITEM;
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...rest, nonGoals: [] }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    const notes = parsed.invalid.join('\n');
    expect(notes).toContain('id missing');
    expect(notes).toContain('findingIds missing');
    expect(notes).toContain('acceptanceCriteria missing');
  });

  it('refuses a list that carries a broken entry instead of shortening it', () => {
    // A list with one broken entry is not a shorter list: the answer is
    // reported, never silently read as a plan that lost a criterion.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, acceptanceCriteria: ['ok', 42] }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('acceptanceCriteria');
  });

  it('requires the rejected list of the shell', () => {
    // The contract of the request asks for both lists, and the parser judges
    // the shell by that contract: an answer that leaves the rejected ideas out
    // is not the answer of this version.
    const parsed = parseImprovementRecommendationsFromValue({ recommendations: [] });
    expect(parsed.recommendations).toEqual([]);
    // Nothing of the answer was read: the shell is all-or-nothing.
    expect(parsed.missing).toBe(true);
    expect(parsed.invalid.join('\n')).toContain('rejected missing');
  });

  it('refuses a shell whose rejected list is not a list', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [],
      rejected: 'none',
    });
    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('rejected must be array, got string');
  });

  it('refuses a shell that carries a key the answer does not have', () => {
    // The shell is closed on both sides: the JSON Schema of the request forbids
    // the key, and the parser must not be more forgiving than the schema it
    // asked the model for.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [],
      rejected: [],
      plan: 'an unknown key of the answer',
    });
    expect(parsed.recommendations).toEqual([]);
    expect(parsed.missing).toBe(true);
    expect(parsed.invalid.join('\n')).toContain('carries a key the answer does not have: plan');
  });

  it('keeps one invalid recommendation among the valid ones', () => {
    // The shell is all-or-nothing and the entries are not: one broken item is
    // reported and the plan keeps the items that were read.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [
        { ...ITEM, dependsOn: [] },
        { ...ITEM, id: 'broken-kind', dependsOn: [], kind: 'not-a-kind' },
        { ...ITEM, id: 'broken-criteria', dependsOn: [], acceptanceCriteria: [] },
        { ...ITEM, id: 'fine-again', dependsOn: [] },
      ],
      rejected: [],
    });

    expect(parsed.recommendations.map((item) => item.id)).toEqual([
      'guard-the-empty-input',
      'fine-again',
    ]);
    expect(parsed.invalid.join('\n')).toContain('recommendations[1]');
    expect(parsed.invalid.join('\n')).toContain('recommendations[2]');
    expect(parsed.invalid.join('\n')).not.toContain('recommendations[0]');
    expect(parsed.invalid.join('\n')).not.toContain('recommendations[3]');
  });

  it('keeps one invalid rejected idea among the valid ones', () => {
    // The ideas that were left out are judged on their own too: the plan is
    // not lost because one idea of the answer is broken.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, dependsOn: [] }],
      rejected: [
        { title: 'Keep the queue', reason: 'It is not the bottleneck yet.' },
        { title: 'Only a title' },
        { reason: 'Only a reason' },
        'not an object',
      ],
    });

    expect(parsed.recommendations).toHaveLength(1);
    expect(parsed.rejected).toEqual([
      { title: 'Keep the queue', reason: 'It is not the bottleneck yet.' },
    ]);
    expect(parsed.invalid.join('\n')).toContain('rejected[1]');
    expect(parsed.invalid.join('\n')).toContain('rejected[2]');
    expect(parsed.invalid.join('\n')).toContain('rejected[3]');
    expect(parsed.invalid.join('\n')).not.toContain('rejected[0]');
  });

  it('keeps the items it could read and names the ones it could not', () => {
    // The plan is advice: one broken item is not a reason to throw away the
    // advice that was read. The broken item is reported and left out, and it
    // is never repaired into something its author did not write.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [
        { ...ITEM, dependsOn: [] },
        { ...ITEM, id: 'broken-item', dependsOn: [], kind: 'not-a-kind' },
        { ...ITEM, id: 'no-criteria', dependsOn: [], acceptanceCriteria: [] },
      ],
      rejected: [],
    });

    expect(parsed.recommendations.map((item) => item.id)).toEqual(['guard-the-empty-input']);
    expect(parsed.invalid.join('\n')).toContain('recommendations[1]');
    expect(parsed.invalid.join('\n')).toContain('recommendations[2]');
    expect(parsed.missing).toBe(false);
  });

  it('reads the rejected ideas on their own, and costs the plan nothing', () => {
    // A broken idea is a part of the answer that failed, not the whole answer.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, dependsOn: [] }],
      rejected: [
        { title: 'Keep the queue', reason: 'It is not the bottleneck yet.' },
        { title: 'Only a title' },
      ],
    });

    expect(parsed.recommendations).toHaveLength(1);
    expect(parsed.rejected).toEqual([
      { title: 'Keep the queue', reason: 'It is not the bottleneck yet.' },
    ]);
    expect(parsed.invalid.join('\n')).toContain('rejected[1]');
  });

  it('refuses an answer whose recommendations are not a list at all', () => {
    // This is the answer being unreadable, not one item of it: there is no
    // plan to keep, and the reason says what the answer carried.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: { id: 'not-a-list' },
      rejected: [],
    });
    expect(parsed.recommendations).toEqual([]);
    expect(parsed.missing).toBe(true);
    expect(parsed.invalid.join('\n')).toContain('recommendations must be array, got object');
  });

  it('requires the rejected ideas of the answer', () => {
    // The contract of the request asks for both lists; an answer that leaves
    // the rejected ideas out reads as "no idea was rejected", which is the
    // meaning the schema declares for the absent list.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, dependsOn: [] }],
      rejected: [],
    });
    expect(parsed.rejected).toBeUndefined();
    expect(parsed.recommendations).toHaveLength(1);
  });

  it('rejects the legacy blocking/optional kind in the current structured parser', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, dependsOn: [], kind: 'BLOCKING' }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('kind');
  });

  it('names a plan item whose field is malformed', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, dependsOn: [], kind: 'BLOCKING_MAYBE' }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('kind');
  });

  it('drops the item that depends on an item nobody can name', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, findingIds: [] }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('not an item of the plan');
  });

  it('drops the item that depends on itself', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, dependsOn: [ITEM.id], findingIds: [] }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('depends on itself');
  });

  it('drops the items of a cycle', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [
        { ...ITEM, id: 'a', title: 'A', dependsOn: ['b'], findingIds: [] },
        { ...ITEM, id: 'b', title: 'B', dependsOn: ['a'], findingIds: [] },
      ],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('cycle');
  });

  it('drops the whole chain of a dependency nobody can name', () => {
    // The length of a chain of dependencies is not a limit: an arbitrary
    // bound would throw away a correct plan because of its length.
    const chain = Array.from({ length: 25 }, (_, index) => ({
      ...ITEM,
      id: `step-${index}`,
      title: `Step ${index}`,
      findingIds: [],
      dependsOn: index === 0 ? ['the-item-that-is-not-there'] : [`step-${index - 1}`],
    }));
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [
        { ...ITEM, id: 'standalone', title: 'Standalone', dependsOn: [], findingIds: [] },
        ...chain,
      ],
      rejected: [],
    });

    // Every item that waited for the item that is not there is dropped, and
    // the item that waits for nothing stays.
    expect(parsed.recommendations.map((item) => item.id)).toEqual(['standalone']);
    expect(parsed.invalid.join('\n')).toContain('not an item of the plan');
    expect(parsed.invalid.join('\n')).toContain('step-24');
  });

  it('orders the plan without an order that only looks like one', () => {
    // A cycle has no order: the items of it are dropped and named, and the
    // plan is never an order that only looks like one.
    const cyclic = [
      { ...ITEM, id: 'a', title: 'A', dependsOn: ['b'] },
      { ...ITEM, id: 'b', title: 'B', dependsOn: ['a'] },
    ];

    expect(orderPlan(cyclic)).toEqual([]);
    const reconciled = reconcilePlan(cyclic);
    expect(reconciled.items).toEqual([]);
    expect(reconciled.invalid.join('\n')).toContain('cycle');
  });

  it('drops the items of an id that is used twice', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [
        { ...ITEM, dependsOn: [], findingIds: [] },
        { ...ITEM, dependsOn: [], findingIds: [] },
      ],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('used by more than one item');
  });

  it('keeps two items that carry the same title', () => {
    // The title is the text a reader sees; the id names the item. Two items
    // may say the same thing and still be two items of the plan.
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [
        {
          ...ITEM,
          id: 'first',
          title: 'Guard the empty input',
          dependsOn: [],
          findingIds: [],
        },
        {
          ...ITEM,
          id: 'second',
          title: 'Guard the empty input',
          dependsOn: [],
          findingIds: [],
        },
      ],
      rejected: [],
    });

    expect(parsed.invalid).toEqual([]);
    expect(parsed.recommendations).toHaveLength(2);
  });

  it('drops the item without an id and names it', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, id: undefined, dependsOn: [], findingIds: [] }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('id');
  });

  it('drops the item without acceptanceCriteria and names it', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, dependsOn: [], findingIds: [], acceptanceCriteria: undefined }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('acceptanceCriteria');
  });

  it('drops the item without nonGoals and names it', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, dependsOn: [], findingIds: [], nonGoals: undefined }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('nonGoals');
  });

  it('drops the item whose id is a text with a space in it', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, id: 'guard the empty input', dependsOn: [], findingIds: [] }],
      rejected: [],
    });

    expect(parsed.recommendations).toEqual([]);
    expect(parsed.invalid.join('\n')).toContain('id');
  });

  it('uses array order as the stable tie-breaker among independent items', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [
        {
          ...ITEM,
          id: 'second',
          title: 'Second',
          dependsOn: [],
          findingIds: [],
          priority: 'RECOMMENDED',
        },
        {
          ...ITEM,
          id: 'first',
          title: 'First',
          dependsOn: [],
          findingIds: [],
          priority: 'RECOMMENDED',
        },
      ],
      rejected: [],
    });

    expect(parsed.invalid).toEqual([]);
    expect(parsed.recommendations.map((item) => item.id)).toEqual(['second', 'first']);
  });

  it('demotes the required item that names no confirmed finding', () => {
    const grounded = groundRequirements(
      [
        { ...ITEM, title: 'Fix the finding F-1', findingIds: ['F-1'], dependsOn: [] },
        { ...ITEM, title: 'Document the module', findingIds: [], dependsOn: [] },
      ],
      { known: ['F-1'], confirmed: ['F-1'] },
    );

    // The item that names the confirmed finding stays required work.
    expect(grounded.items[0]?.priority).toBe('REQUIRED');
    // The item that names none is optional work, and the demotion is named.
    expect(grounded.items[1]?.priority).toBe('RECOMMENDED');
    expect(grounded.demoted).toEqual(['Document the module']);
  });

  it('keeps REQUIRED work when it names a confirmed finding', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [
        { ...ITEM, id: 'fix-f1', title: 'Fix F-1', findingIds: ['F-1'], dependsOn: [] },
      ],
      rejected: [],
    });
    expect(parsed.invalid).toEqual([]);
    const grounded = groundRequirements(parsed.recommendations, {
      known: ['F-1'],
      confirmed: ['F-1'],
    });
    expect(grounded.demoted).toEqual([]);
    expect(grounded.items[0]?.priority).toBe('REQUIRED');
  });

  it('demotes REQUIRED work to RECOMMENDED when it names no confirmed finding id', () => {
    const parsed = parseImprovementRecommendationsFromValue({
      recommendations: [{ ...ITEM, id: 'no-proof', findingIds: [], dependsOn: [] }],
      rejected: [],
    });
    expect(parsed.invalid).toEqual([]);
    const grounded = groundRequirements(parsed.recommendations, {
      known: ['F-1'],
      confirmed: ['F-1'],
    });
    expect(grounded.demoted).toEqual(['Fix the unhandled empty input']);
    expect(grounded.items[0]?.priority).toBe('RECOMMENDED');
  });

  it('does not read a finding out of the text of an item', () => {
    // The id of a finding in the title is a text, not a link: the grounding
    // is the explicit field.
    const grounded = groundRequirements(
      [{ ...ITEM, title: 'Fix the finding F-1', findingIds: [], dependsOn: [] }],
      { known: ['F-1'], confirmed: ['F-1'] },
    );

    expect(grounded.items[0]?.priority).toBe('RECOMMENDED');
    expect(grounded.demoted).toEqual(['Fix the finding F-1']);
  });

  it('refuses the item that names a finding the review does not have', () => {
    const grounded = groundRequirements(
      [{ ...ITEM, title: 'Fix the finding F-9', findingIds: ['F-9'], dependsOn: [] }],
      { known: ['F-1'], confirmed: ['F-1'] },
    );

    expect(grounded.items).toEqual([]);
    expect(grounded.unknown).toEqual(['Fix the finding F-9']);
  });

  it('drops the item whose dependency the grounding took away', () => {
    // The grounding removes the item that named a finding the review does
    // not have — and the item that waited for it is left with a dependency
    // on nothing. The graph is checked again, and the item is dropped.
    const grounded = groundRequirements(
      [
        { ...ITEM, id: 'gone', title: 'Fix the finding F-9', findingIds: ['F-9'], dependsOn: [] },
        { ...ITEM, id: 'waits', title: 'Land the guard', findingIds: [], dependsOn: ['gone'] },
      ],
      { known: ['F-1'], confirmed: ['F-1'] },
    );
    expect(grounded.items.map((item) => item.id)).toEqual(['waits']);

    const reconciled = reconcilePlan(grounded.items);
    expect(reconciled.items).toEqual([]);
    expect(reconciled.invalid.join('\n')).toContain('gone');
  });

  it('keeps the plan that holds after the grounding', () => {
    const reconciled = reconcilePlan([
      { ...ITEM, id: 'first', dependsOn: [], findingIds: [] },
      { ...ITEM, id: 'second', dependsOn: ['first'], findingIds: [] },
    ]);
    expect(reconciled.invalid).toEqual([]);
    expect(reconciled.items.map((item) => item.id)).toEqual(['first', 'second']);
  });

  it('orders the plan by its dependencies, not by array position', () => {
    // The answer lists the item first, and its dependency says the other way
    // round: dependsOn decides.
    const report = renderReviewReport(
      runWith({
        status: 'completed',
        recommendations: [
          {
            ...ITEM,
            id: 'land-the-guard',
            title: 'Land the guard',
            dependsOn: ['add-the-test'],
            findingIds: [],
            priority: 'RECOMMENDED',
          },
          {
            ...ITEM,
            id: 'add-the-test',
            title: 'Add the test',
            dependsOn: [],
            findingIds: [],
            priority: 'RECOMMENDED',
          },
        ],
      }),
    );

    expect(report.indexOf('Add the test')).toBeLessThan(report.indexOf('Land the guard'));
  });

  it('renders the plan as a list of items in dependency order', () => {
    const report = renderReviewReport(
      runWith({
        status: 'completed',
        recommendations: [
          { ...ITEM, priority: 'RECOMMENDED' },
          {
            ...ITEM,
            id: 'add-the-empty-input-test',
            title: 'Add the test of the empty input',
            kind: 'test',
            dependsOn: [],
            findingIds: [],
            priority: 'RECOMMENDED',
          },
        ],
        rejected: [{ title: 'Replace the queue', reason: 'The queue is not the bottleneck yet.' }],
      }),
    );

    expect(report).toContain('## Remediation plan');
    expect(report).toContain('it does not change the verdict of the review');
    // The items come in the order of the plan, not in the order of the answer.
    expect(report.indexOf('Add the test of the empty input')).toBeLessThan(
      report.indexOf('Fix the unhandled empty input'),
    );
    expect(report).toContain('- Scope: One guard in the entry point.');
    expect(report).toContain(
      '- Acceptance criteria: The guard is in place and the test fails without it.',
    );
    expect(report).toContain('- Non-goals: The validation of the other fields stays as it is.');
    expect(report).toContain(
      '- Depends on: add-the-empty-input-test — Add the test of the empty input',
    );
    expect(report).toContain('### Rejected and deferred ideas');
    expect(report).toContain('Replace the queue — The queue is not the bottleneck yet.');
  });

  it('renders the plan as one list and keeps the priority of every item', () => {
    const report = renderReviewReport(
      runWith({
        status: 'completed',
        recommendations: [
          { ...ITEM, dependsOn: [], findingIds: [], priority: 'RECOMMENDED' },
          {
            ...ITEM,
            id: 'document-the-state',
            title: 'Document the state',
            priority: 'OPTIONAL',
            kind: 'docs',
            dependsOn: [],
            findingIds: [],
          },
        ],
      }),
    );

    // One list, in the order of the dependencies: a plan that is split into
    // two groups loses the order of the dependencies.
    expect(report).toContain('### The items of the plan');
    expect(report).not.toContain('### Required work');
    expect(report).not.toContain('### Optional work');
    expect(report).toContain('0 of the 2 items are required work');
    expect(report).toContain('- Priority: RECOMMENDED');
    expect(report).toContain('- Priority: OPTIONAL');
  });

  it('renders the rejected ideas even when the plan is empty', () => {
    const report = renderReviewReport(
      runWith({
        status: 'completed',
        recommendations: [],
        rejected: [{ title: 'Replace the queue', reason: 'The queue is not the bottleneck yet.' }],
      }),
    );

    expect(report).toContain('No follow-up work was proposed.');
    expect(report).toContain('### Rejected and deferred ideas');
    expect(report).toContain('Replace the queue — The queue is not the bottleneck yet.');
  });

  it('says that no plan was produced when the assessment answered nothing', () => {
    const report = renderReviewReport(runWith({ status: 'completed', recommendations: [] }));
    expect(report).toContain('## Remediation plan');
    expect(report).toContain('No follow-up work was proposed.');
  });
});
