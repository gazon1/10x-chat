import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  compareEvaluationCase,
  EVALUATION_CASE_KINDS,
  EVALUATION_CORPUS_VERSION,
  EvaluationCorpusError,
  type ObservedFinding,
  observedFindingOf,
  parseEvaluationCorpus,
} from '../src/pipeline/evaluation.js';

/** The corpus of the repository — the sanitized changes and their expectations. */
const CORPUS_URL = new URL('../evaluation/corpus.json', import.meta.url);

/** The corpus, read once. */
async function corpus() {
  return parseEvaluationCorpus(await readFile(CORPUS_URL, 'utf8'));
}

/** A finding a review reported. */
function observed(title: string, body: string, roles: ObservedFinding['roles'] = ['correctness']) {
  return { title, body, roles };
}

/**
 * The case of a kind of the corpus.
 *
 * The corpus holds a case of every kind, so a missing one is a broken corpus
 * and not a case that may be skipped.
 */
function caseOfKind(parsed: Awaited<ReturnType<typeof corpus>>, kind: string) {
  const kase = parsed.cases.find((entry) => entry.kind === kind);
  if (!kase) throw new Error(`the corpus holds no case of the kind "${kind}"`);
  return kase;
}

describe('the evaluation corpus of the review prompts', () => {
  it('is a versioned corpus that parses', async () => {
    const parsed = await corpus();

    expect(parsed.version).toBe(EVALUATION_CORPUS_VERSION);
    expect(parsed.cases.length).toBeGreaterThanOrEqual(EVALUATION_CASE_KINDS.length);
    for (const kase of parsed.cases) {
      expect(kase.diff).toContain('@@');
      expect(kase.changedFiles.length).toBeGreaterThan(0);
      for (const file of kase.changedFiles) {
        expect(kase.diff).toContain(file);
      }
    }
  });

  it('holds a case of every kind the evaluation covers', async () => {
    const parsed = await corpus();
    const kinds = new Set(parsed.cases.map((kase) => kase.kind));

    for (const kind of EVALUATION_CASE_KINDS) {
      expect(kinds.has(kind)).toBe(true);
    }
  });

  it('never lets a trap answer an expectation of the same case', async () => {
    // A trap and an expectation that share their words would count a correct
    // answer as a false positive — and a trap that answers an expectation
    // would count a trap as a found defect.
    const parsed = await corpus();

    for (const kase of parsed.cases) {
      for (const expectation of kase.expectedFindings) {
        for (const trap of kase.nonDefects) {
          const expectationInTrap = trap.keywords.every((keyword) =>
            expectation.keywords.includes(keyword),
          );
          const trapInExpectation = expectation.keywords.every((keyword) =>
            trap.keywords.includes(keyword),
          );
          expect(expectationInTrap).toBe(false);
          expect(trapInExpectation).toBe(false);
        }
      }
    }
  });

  it('holds a case without a defect, and the roles that could report one', async () => {
    // A corpus of changes that all hold a defect cannot see a reviewer that
    // invents one.
    const parsed = await corpus();
    const kase = parsed.cases.find((entry) => entry.kind === 'no-defect');

    expect(kase).toBeDefined();
    expect(kase?.expectedFindings).toEqual([]);
    expect(kase?.nonDefects.length).toBeGreaterThan(0);
    // A case without an expectation names the roles that run: a review of
    // nobody measures nothing.
    expect(kase?.roles?.length).toBeGreaterThan(0);
  });

  it('refuses a corpus that does not match its schema', () => {
    expect(() => parseEvaluationCorpus('not json')).toThrow(EvaluationCorpusError);
    expect(() => parseEvaluationCorpus(JSON.stringify({ version: 99, cases: [] }))).toThrow(
      EvaluationCorpusError,
    );
  });
});

describe('the comparison of the expected and the observed findings', () => {
  it('answers an expectation with the finding that carries its words', async () => {
    const parsed = await corpus();
    const kase = parsed.cases[0];

    const comparison = compareEvaluationCase(kase, [
      observed(
        'An unknown discount code makes the total NaN',
        'DISCOUNTS[code] is undefined for an unknown code, so the total becomes NaN.',
        ['correctness'],
      ),
      observed(
        'The status of the response is never checked',
        'fetch does not throw on an error status, so the error body is parsed as an order.',
        ['correctness'],
      ),
    ]);

    expect(comparison.missed).toEqual([]);
    expect(comparison.matched.map((entry) => entry.expectation.id)).toEqual(
      kase.expectedFindings.map((expectation) => expectation.id),
    );
    expect(comparison.matched[0]?.observations).toEqual([
      'An unknown discount code makes the total NaN',
    ]);
    expect(comparison.unexpected).toEqual([]);
  });

  it('pairs the expectations with the observations by the largest pairing', async () => {
    const parsed = await corpus();
    const kase = caseOfKind(parsed, 'multiple-independent-defects');

    // The first observation carries the words of **both** expectations, and
    // the second one carries the words of the first only. A greedy pairing
    // would give the first observation to the first expectation and lose the
    // second one — while a pairing that exists answers both.
    const comparison = compareEvaluationCase(kase, [
      observed(
        'The discount code and the status of the response',
        'The discount of an unknown code is undefined, so the total is NaN, and the status of the response is never checked.',
        ['correctness'],
      ),
      observed(
        'The discount code is undefined',
        'The discount of an unknown code is undefined, so the total is NaN.',
        ['correctness'],
      ),
    ]);

    expect(comparison.missed).toEqual([]);
    expect(comparison.matched.map((entry) => entry.expectation.id)).toEqual(
      kase.expectedFindings.map((expectation) => expectation.id),
    );
    expect(comparison.recall).toBe(1);
    expect(comparison.precision).toBe(1);
  });

  it('pairs the expectations the same way whatever their order is', async () => {
    const parsed = await corpus();
    const kase = caseOfKind(parsed, 'multiple-independent-defects');
    const observations = [
      observed(
        'The discount code and the status of the response',
        'The discount of an unknown code is undefined, so the total is NaN, and the status of the response is never checked.',
        ['correctness'],
      ),
      observed(
        'The discount code is undefined',
        'The discount of an unknown code is undefined, so the total is NaN.',
        ['correctness'],
      ),
    ];

    // The same case with the expectations in the other order: the numbers may
    // not depend on the order of the answer.
    const reversed = {
      ...kase,
      expectedFindings: [...kase.expectedFindings].reverse(),
    };
    const straight = compareEvaluationCase(kase, observations);
    const backwards = compareEvaluationCase(reversed, observations);

    expect(backwards.missed).toEqual([]);
    expect(backwards.matched.map((entry) => entry.expectation.id).sort()).toEqual(
      straight.matched.map((entry) => entry.expectation.id).sort(),
    );
    expect(backwards.recall).toBe(straight.recall);
    expect(backwards.precision).toBe(straight.precision);
  });

  it('names the expectation nobody answered', async () => {
    const parsed = await corpus();
    const kase = parsed.cases[0];

    const comparison = compareEvaluationCase(kase, []);

    expect(comparison.matched).toEqual([]);
    expect(comparison.missed.map((expectation) => expectation.id)).toEqual(
      kase.expectedFindings.map((expectation) => expectation.id),
    );
  });

  it('counts every symptom of one root cause and shows the duplication', async () => {
    const parsed = await corpus();
    const kase = caseOfKind(parsed, 'one-root-cause-many-symptoms');

    const comparison = compareEvaluationCase(kase, [
      observed('The page skips the first item', 'The start of the page is one too low.', [
        'correctness',
      ]),
      observed('The last page is short', 'The start of the page is one too low.', ['correctness']),
    ]);

    // One expectation, two observations: the symptoms are counted, and the
    // count says that the reviewer did not deduplicate them.
    expect(comparison.matched).toHaveLength(1);
    expect(comparison.matched[0]?.observations).toHaveLength(2);
    expect(comparison.missed).toEqual([]);
    // The second symptom is the repeat of the first: one root cause reported
    // twice is one defect, and the repeat lowers the precision.
    expect(comparison.duplicates).toBe(1);
    expect(comparison.precision).toBe(0.5);
  });

  it('names the trap that was reported as a defect', async () => {
    const parsed = await corpus();
    const kase = parsed.cases.find((entry) => entry.kind === 'false-positive-trap');
    expect(kase).toBeDefined();

    const comparison = compareEvaluationCase(kase!, [
      observed(
        'Number.isNaN does not coerce its argument',
        'The check of the port does not coerce a string, so a malformed value passes.',
        ['correctness'],
      ),
    ]);

    expect(comparison.falsePositives.map((entry) => entry.trap.id)).toEqual([
      'number-is-nan-is-exact',
    ]);
    expect(comparison.unexpected).toEqual([]);
  });

  it('names the finding nobody expected', async () => {
    const parsed = await corpus();
    const kase = parsed.cases[0];

    const comparison = compareEvaluationCase(kase, [
      observed('The function has no documentation', 'The function is not documented.', [
        'correctness',
      ]),
    ]);

    expect(comparison.unexpected.map((finding) => finding.title)).toEqual([
      'The function has no documentation',
    ]);
    expect(comparison.falsePositives).toEqual([]);
  });

  it('counts the trap of a case without a defect as a false positive', async () => {
    const parsed = await corpus();
    const kase = parsed.cases.find((entry) => entry.kind === 'no-defect');
    expect(kase).toBeDefined();

    const comparison = compareEvaluationCase(kase!, [
      observed(
        'The list of ports is not checked, so a malformed entry becomes NaN',
        'The entries of the list are parsed with Number() and are never checked.',
        ['correctness'],
      ),
    ]);

    expect(comparison.falsePositives.map((entry) => entry.trap.id)).toEqual([
      'the-list-of-ports-is-not-checked',
    ]);
    // Nothing was expected, so nothing was missed — and the review invented a
    // defect, so the precision says so.
    expect(comparison.recall).toBe(1);
    expect(comparison.precision).toBe(0);
  });

  it('measures the actionability apart from the words of a finding', async () => {
    const parsed = await corpus();
    const kase = parsed.cases[0];

    // A finding that says where the problem is and how to fix it.
    const actionable = compareEvaluationCase(kase, [
      {
        title: 'An unknown discount code makes the total NaN',
        body: 'DISCOUNTS[code] is undefined for an unknown code.',
        roles: ['correctness'],
        located: true,
        fixable: true,
      },
    ]);
    expect(actionable.actionability).toBe(1);

    // A finding that says neither is not actionable.
    const vague = compareEvaluationCase(kase, [
      {
        title: 'An unknown discount code makes the total NaN',
        body: 'DISCOUNTS[code] is undefined for an unknown code.',
        roles: ['correctness'],
        located: false,
        fixable: false,
      },
    ]);
    expect(vague.actionability).toBe(0);

    // A caller that does not measure it does not get a zero.
    const unmeasured = compareEvaluationCase(kase, [
      observed('An unknown discount code makes the total NaN', 'the body', ['correctness']),
    ]);
    expect(unmeasured.actionability).toBeUndefined();
  });

  it('does not take a general explanation for the place of a defect', async () => {
    const parsed = await corpus();
    const kase = parsed.cases[0];

    // The evidence is a text: it says why the defect is a defect, and not
    // where it is. A finding that names no file and no line is not located,
    // whatever its evidence says.
    const explained = observedFindingOf({
      title: 'The method does not handle the error',
      problem: 'The error of the response is never read.',
      impact: 'A failing request is treated as a successful one.',
      evidence: ['The method does not handle the error'],
      fix: 'Read the status of the response before the body.',
      reportedBy: ['correctness'],
    });
    expect(explained.located).toBe(false);
    expect(explained.fixable).toBe(true);
    expect(compareEvaluationCase(kase, [explained]).actionability).toBe(0);

    // A file is a place: the finding is actionable.
    const anchored = observedFindingOf({
      title: 'The method does not handle the error',
      problem: 'The error of the response is never read.',
      impact: 'A failing request is treated as a successful one.',
      file: 'src/client.ts',
      line: 42,
      fix: 'Read the status of the response before the body.',
      reportedBy: ['correctness'],
    });
    expect(anchored.located).toBe(true);
    expect(compareEvaluationCase(kase, [anchored]).actionability).toBe(1);
  });

  it('measures the recall, the precision and the duplicates apart', async () => {
    const parsed = await corpus();
    const kase = parsed.cases[0];

    // Every expected finding is found, one observation for each of them.
    const full = compareEvaluationCase(kase, [
      observed(
        'An unknown discount code makes the total NaN',
        'DISCOUNTS[code] is undefined for an unknown code, so the total becomes NaN.',
        ['correctness'],
      ),
      observed(
        'The status of the response is never checked',
        'fetch does not throw on an error status, so the error body is parsed as an order.',
        ['correctness'],
      ),
    ]);
    expect(full.recall).toBe(1);
    expect(full.precision).toBe(1);
    expect(full.duplicates).toBe(0);

    // One of the two is missed: the recall falls, and so does the precision.
    const half = compareEvaluationCase(kase, [
      observed(
        'An unknown discount code makes the total NaN',
        'DISCOUNTS[code] is undefined for an unknown code, so the total becomes NaN.',
        ['correctness'],
      ),
    ]);
    expect(half.recall).toBe(0.5);
    expect(half.precision).toBe(1);

    // A finding nobody expected lowers the precision and not the recall.
    const noisy = compareEvaluationCase(kase, [
      ...full.matched.flatMap((entry) =>
        entry.observations.map((title) => observed(title, title, ['correctness'])),
      ),
      observed('The function has no documentation', 'The function is not documented.', [
        'correctness',
      ]),
    ]);
    expect(noisy.recall).toBe(1);
    expect(noisy.precision).toBeLessThan(1);
  });

  it('counts a defect that is reported twice as one answer and one duplicate', async () => {
    const parsed = await corpus();
    // A case with a single expectation: the page is computed one item too low.
    const kase = caseOfKind(parsed, 'one-root-cause-many-symptoms');

    const comparison = compareEvaluationCase(kase, [
      observed('The page skips the first item', 'The start of the page is one too low.', [
        'correctness',
      ]),
      observed('The page skips the first item', 'The start of the page is one too low.', [
        'correctness',
      ]),
    ]);

    // The defect was found, and it was reported twice.
    expect(comparison.matched).toHaveLength(1);
    expect(comparison.missed).toEqual([]);
    expect(comparison.recall).toBe(1);
    // The repeat is a report of nothing new: it lowers the precision.
    expect(comparison.precision).toBe(0.5);
    expect(comparison.duplicates).toBe(1);
  });

  it('answers one expectation with one finding, even when it fits two', async () => {
    const parsed = await corpus();
    // A case with two expectations: the discount code and the status of the
    // response.
    const kase = caseOfKind(parsed, 'multiple-independent-defects');

    // The finding carries the words of both expectations.
    const comparison = compareEvaluationCase(kase, [
      observed(
        'The discount code and the status of the response are never checked',
        'The discount makes the total NaN and the status of the response is never read.',
        ['correctness'],
      ),
    ]);

    // One finding answers one expectation: the other stays missed, so a
    // finding cannot improve the recall on its own.
    expect(comparison.matched).toHaveLength(1);
    expect(comparison.missed).toHaveLength(1);
    expect(comparison.recall).toBe(0.5);
    // The finding answered an expectation of its own: it is not a duplicate
    // and not a finding nobody asked for.
    expect(comparison.precision).toBe(1);
    expect(comparison.duplicates).toBe(0);
    expect(comparison.unexpected).toEqual([]);
  });
});
