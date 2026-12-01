/**
 * The evaluation corpus of the review prompts.
 *
 * A prompt is read by a model, and no test of the source can say whether the
 * model follows it: a test that searches the text of a prompt for a phrase
 * proves that the phrase is there, and not that the reviewer finds the defect.
 * The corpus is the honest half of the evaluation — a small, versioned set of
 * sanitized changes with known defects, expected independent findings and
 * deliberate non-defects — and the manual runner measures it against the real
 * backend.
 *
 * The functions of this module are deterministic and offline: they read the
 * corpus and they compare the expected findings with the observed ones. They
 * never call a model and they never open a browser — the unit tests of the
 * corpus are tests of the corpus and of the comparison, and not a claim that
 * the model finds the defects. That claim is measured by the manual
 * evaluation, and its result is a record, not a promise.
 */

import { z } from 'zod';
import { REVIEW_ROLES, type ReviewRole } from './types.js';

/** The version of the corpus this version reads. */
export const EVALUATION_CORPUS_VERSION = 1;

/**
 * The kinds of case the corpus holds.
 *
 * Every kind is a way a review goes wrong, and the corpus holds at least one
 * case of each of them: a change with several independent defects, a change
 * whose symptoms have one root cause, a defect outside the hunk that carries
 * the change, a reuse the change missed, and a trap that is not a defect.
 *
 * The last kind is the other half of the measurement: a change that holds no
 * defect at all. A review that invents one is wrong in the other direction,
 * and a corpus of changes that all hold a defect cannot see it.
 */
export const EVALUATION_CASE_KINDS = [
  'multiple-independent-defects',
  'one-root-cause-many-symptoms',
  'defect-outside-the-hunk',
  'reuse-opportunity',
  'false-positive-trap',
  'no-defect',
] as const;

/** The kind of a case of the corpus. */
export type EvaluationCaseKind = (typeof EVALUATION_CASE_KINDS)[number];

/** A defect of a case — what the review is expected to find. */
export interface EvaluationExpectation {
  /** The id of the expectation — stable in the record of an evaluation. */
  readonly id: string;
  /** The role that is expected to find it. */
  readonly role: ReviewRole;
  /**
   * The words that say that a finding is this one.
   *
   * Every word of them has to be in the text of the finding: the words are
   * lowercased and the text is read as it is, so a word is a word of the
   * finding and not a pattern.
   */
  readonly keywords: readonly string[];
  /** The one line that says what the defect is. */
  readonly title: string;
  /** The one cause the symptoms of the defect have. */
  readonly rootCause?: string;
}

/** Something of a case that is not a defect — the trap of the case. */
export interface EvaluationTrap {
  /** The id of the trap — stable in the record of an evaluation. */
  readonly id: string;
  /** The words that say that a finding is this trap. */
  readonly keywords: readonly string[];
  /** Why the trap is not a defect. */
  readonly why: string;
}

/** A case of the corpus — a sanitized change and what a review of it finds. */
export interface EvaluationCase {
  /** The id of the case — stable in the record of an evaluation. */
  readonly id: string;
  /** The one line that says what the case is about. */
  readonly title: string;
  /** The kind of the case. */
  readonly kind: EvaluationCaseKind;
  /** The change the case holds — the material the reviewers read. */
  readonly diff: string;
  /** The files the change touches. */
  readonly changedFiles: readonly string[];
  /**
   * The roles a review of the case runs.
   *
   * They are the roles of the expectations of the case — unless the case says
   * otherwise. A case without an expectation needs them: the roles are the
   * ones that could report a defect, and a case that runs nobody measures
   * nothing.
   */
  readonly roles?: readonly ReviewRole[];
  /** The defects a review of the change is expected to find. */
  readonly expectedFindings: readonly EvaluationExpectation[];
  /** The things of the change that are not defects. */
  readonly nonDefects: readonly EvaluationTrap[];
}

/** The corpus — the version of it and its cases. */
export interface EvaluationCorpus {
  /** The version of the corpus. */
  readonly version: number;
  /** The cases of the corpus. */
  readonly cases: readonly EvaluationCase[];
}

/** A finding a review reported — the material of the comparison. */
export interface ObservedFinding {
  /** The title of the finding. */
  readonly title: string;
  /** The text of the finding — the title, the problem, the evidence. */
  readonly body: string;
  /** The roles that reported the finding. */
  readonly roles: readonly ReviewRole[];
  /**
   * Whether the finding says where the problem is — a file or a line.
   */
  readonly located?: boolean;
  /** Whether the finding says how the problem is fixed. */
  readonly fixable?: boolean;
}

/**
 * The finding of a review, as the actionability reads it.
 *
 * A finding is **located** when it names a place: a file or a line. The
 * evidence is **not** a place — it is a text, and a general explanation of
 * the defect says nothing about where the defect is. A metric that took an
 * evidence for a location would praise a finding that named no place at all,
 * and the measurement of the prompts would be worth more than it is.
 *
 * The two parts are measured apart: a finding may name a place and no
 * correction, and the other way round.
 */
export function observedFindingOf(finding: {
  readonly title: string;
  readonly problem?: string;
  readonly impact?: string;
  readonly file?: string;
  readonly line?: number;
  readonly evidence?: readonly string[];
  readonly fix?: string;
  readonly reportedBy?: readonly ReviewRole[];
}): ObservedFinding {
  return {
    title: finding.title,
    body: [finding.title, finding.problem, finding.impact, ...(finding.evidence ?? [])]
      .filter(Boolean)
      .join('\n'),
    roles: finding.reportedBy ?? [],
    located: Boolean(finding.file || finding.line),
    fixable: Boolean(finding.fix),
  };
}

/** The comparison of the expected findings of a case with the observed ones. */
export interface EvaluationComparison {
  /** The id of the case. */
  readonly caseId: string;
  /** The expectations an observation answered — with every observation. */
  readonly matched: readonly {
    expectation: EvaluationExpectation;
    observations: readonly string[];
  }[];
  /** The expectations nobody answered. */
  readonly missed: readonly EvaluationExpectation[];
  /** The traps that were reported as defects. */
  readonly falsePositives: readonly { trap: EvaluationTrap; observations: readonly string[] }[];
  /** The findings that no expectation of the case asked for. */
  readonly unexpected: readonly ObservedFinding[];
  /**
   * The share of the expected findings that were found.
   *
   * It says that the review did not miss a defect of the corpus — and nothing
   * more: it says nothing about the quality of the evidence of a finding, nor
   * about whether the fix it describes can be made.
   */
  readonly recall: number;
  /**
   * The share of the observations that answered an expectation of their own.
   *
   * A finding that answers no expectation and is no trap lowers it, and so
   * does a finding that answers an expectation and describes it twice.
   */
  readonly precision: number;
  /**
   * The observations that carried the words of an expectation and answered no
   * expectation of their own.
   *
   * One defect described twice is not two defects: the reviewer did not
   * deduplicate, and the count says so. The count is of the observations and
   * not of the expectations — one observation that repeats one expectation is
   * one duplicate, however many expectations it carried.
   */
  readonly duplicates: number;
  /**
   * The share of the observations that say where the problem is and how to
   * fix it.
   *
   * It measures the **presence** of the parts of an actionable finding, not
   * their quality: a finding that names a place and a correction is
   * actionable in its shape — whether the correction is the right one is a
   * question for a reader.
   *
   * It is absent when no observation carries those parts: a caller that does
   * not measure it does not get a zero.
   */
  readonly actionability?: number;
}

/** The corpus is not readable. */
export class EvaluationCorpusError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluationCorpusError';
  }
}

const expectationSchema = z.strictObject({
  id: z.string().min(1),
  role: z.enum(REVIEW_ROLES),
  keywords: z.array(z.string().min(1)).min(1),
  title: z.string().min(1),
  rootCause: z.string().min(1).optional(),
});

const trapSchema = z.strictObject({
  id: z.string().min(1),
  keywords: z.array(z.string().min(1)).min(1),
  why: z.string().min(1),
});

const caseSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  kind: z.enum(EVALUATION_CASE_KINDS),
  diff: z.string().min(1),
  changedFiles: z.array(z.string().min(1)).min(1),
  roles: z.array(z.enum(REVIEW_ROLES)).min(1).optional(),
  expectedFindings: z.array(expectationSchema),
  nonDefects: z.array(trapSchema),
});

const corpusSchema = z.strictObject({
  version: z.literal(EVALUATION_CORPUS_VERSION),
  cases: z.array(caseSchema).min(1),
});

/**
 * Read the corpus.
 *
 * The corpus is a document of the repository, and a document that does not
 * match its schema is refused: a corpus whose cases are half readable would
 * measure nothing and would look like it measured something.
 */
export function parseEvaluationCorpus(text: string): EvaluationCorpus {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new EvaluationCorpusError(
      `the corpus is not JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = corpusSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(the corpus)'}: ${issue.message}`)
      .join('; ');
    throw new EvaluationCorpusError(`the corpus does not match its schema — ${issues}`);
  }
  // Two cases of one id are not two cases: the record of an evaluation names
  // a case by its id, and an id that means two things names nothing.
  const ids = new Set<string>();
  for (const kase of parsed.data.cases) {
    if (ids.has(kase.id)) {
      throw new EvaluationCorpusError(`the corpus holds two cases of the id "${kase.id}"`);
    }
    ids.add(kase.id);
  }
  return parsed.data;
}

/**
 * The text of a finding, as it is searched.
 *
 * The text is read as it is: a word of the expectation is a word of the
 * finding, and not a pattern of it.
 */
function searchable(finding: ObservedFinding): string {
  return `${finding.title}\n${finding.body}`.toLowerCase();
}

/** Whether an observation carries every word of an expectation. */
function carries(finding: ObservedFinding, keywords: readonly string[]): boolean {
  const text = searchable(finding);
  return keywords.every((keyword) => text.includes(keyword.toLowerCase()));
}

/**
 * Compare the expected findings of a case with the observed ones.
 *
 * An observation answers an expectation when the role of the expectation
 * reported it and the text of it carries every word of the expectation.
 *
 * Three rules make the numbers mean what they say:
 *
 * - **an observation answers one expectation** — the first it carries. A
 *   finding that answers two expectations at once proves one defect and not
 *   two: the second expectation stays missed, so one finding cannot improve
 *   the recall on its own.
 * - **an observation that repeats an expectation is a duplicate** — the same
 *   defect reported twice is not two defects, and the reviewer did not
 *   deduplicate them. The repeat lowers the precision: it is a report of
 *   nothing new.
 * - **the observations that carry the words of an expectation are all
 *   recorded** — the symptoms of one root cause are visible in the count.
 */
export function compareEvaluationCase(
  kase: EvaluationCase,
  observed: readonly ObservedFinding[],
): EvaluationComparison {
  const matched: { expectation: EvaluationExpectation; observations: string[] }[] = [];
  const missed: EvaluationExpectation[] = [];
  const falsePositives: { trap: EvaluationTrap; observations: string[] }[] = [];
  const unexpected: ObservedFinding[] = [];
  /** The observations that answered an expectation of their own. */
  const witnesses = new Set<ObservedFinding>();
  /** The observations that repeat an expectation another observation answered. */
  const duplicates = new Set<ObservedFinding>();
  /** The candidates of every expectation — the ones that carried its words. */
  const candidates: number[][] = kase.expectedFindings.map((expectation) =>
    observed
      .map((finding, index) => ({ finding, index }))
      .filter(
        ({ finding }) =>
          finding.roles.includes(expectation.role) && carries(finding, expectation.keywords),
      )
      .map(({ index }) => index),
  );

  // The pairing of the expectations and the observations is the **largest** one
  // that exists: one observation answers one expectation, and a greedy pairing
  // would depend on the order of the expectations — an expectation that fits
  // two observations and an expectation that fits one of them would lose,
  // while a correct pairing exists.
  const pairing = maximumPairing(candidates);

  for (const [index, expectation] of kase.expectedFindings.entries()) {
    const observation = pairing.get(index);
    if (observation === undefined) {
      // No observation answers this expectation: it is missed, whether it has
      // no candidate at all or every candidate of it answered another one.
      missed.push(expectation);
      continue;
    }
    witnesses.add(observed[observation]);
    matched.push({
      expectation,
      observations: candidates[index].map((candidate) => observed[candidate].title),
    });
  }

  // The duplicates are counted after every expectation is answered: an
  // observation that answers an expectation of its own is the report of
  // another defect, and it is not a repeat — whatever it carried before.
  for (const expectations of candidates) {
    for (const finding of expectations) {
      if (witnesses.has(observed[finding])) continue;
      // The observation answered no expectation of its own: it repeats the
      // one of the witness.
      duplicates.add(observed[finding]);
    }
  }

  for (const finding of observed) {
    if (witnesses.has(finding) || duplicates.has(finding)) continue;
    const trap = kase.nonDefects.find((candidate) => carries(finding, candidate.keywords));
    if (trap) {
      const entry = falsePositives.find((candidate) => candidate.trap.id === trap.id);
      if (entry) entry.observations.push(finding.title);
      else falsePositives.push({ trap, observations: [finding.title] });
      continue;
    }
    unexpected.push(finding);
  }

  // The actionability is measured over the observations that carry the parts
  // of it: an observation that says nothing about the place of the problem and
  // nothing about its fix is not actionable, and an observation that was never
  // asked about it does not count.
  const measured = observed.filter(
    (finding) => finding.located !== undefined || finding.fixable !== undefined,
  );
  const actionability =
    measured.length === 0
      ? undefined
      : ratio(
          measured.filter((finding) => finding.located && finding.fixable).length,
          measured.length,
        );
  return {
    caseId: kase.id,
    matched,
    missed,
    falsePositives,
    unexpected,
    recall: ratio(matched.length, kase.expectedFindings.length),
    // The observations that answered an expectation and did not repeat one: a
    // report of the same defect twice is not a report of a new defect.
    precision: ratio(witnesses.size, observed.length),
    duplicates: duplicates.size,
    ...(actionability !== undefined ? { actionability } : {}),
  };
}

/**
 * The largest pairing of the expectations and the observations.
 *
 * One observation answers one expectation, and the pairing is the largest one
 * that exists — a greedy pairing would depend on the order of the
 * expectations: an expectation that fits two observations and an expectation
 * that fits only the first of them would lose, while a correct pairing
 * (the first to the second, the second to the first) exists.
 *
 * The algorithm is the one of the augmenting paths: an expectation that takes
 * an observation of another one hands it the other observation it fits, when
 * there is one. A graph library would be more than this needs.
 *
 * @param candidates The observations that fit every expectation, by their index.
 * @returns The observation of every expectation that is answered, by the index
 *   of the expectation.
 */
function maximumPairing(candidates: readonly number[][]): Map<number, number> {
  /** The expectation every observation answers — an observation answers one. */
  const holder = new Map<number, number>();
  /** The observation every expectation is answered by. */
  const pairing = new Map<number, number>();

  const assign = (expectation: number, seen: Set<number>): boolean => {
    for (const observation of candidates[expectation]) {
      if (seen.has(observation)) continue;
      seen.add(observation);
      const other = holder.get(observation);
      // The observation is free, or the expectation that holds it finds
      // another one — that is the augmenting path.
      if (other === undefined || assign(other, seen)) {
        holder.set(observation, expectation);
        pairing.set(expectation, observation);
        return true;
      }
    }
    return false;
  };

  for (let expectation = 0; expectation < candidates.length; expectation += 1) {
    assign(expectation, new Set());
  }
  return pairing;
}

/**
 * A share, rounded to two decimals.
 *
 * A case without expectations has nothing to recall, and a review without
 * findings has nothing to be precise about: both are one, not zero.
 */
function ratio(part: number, whole: number): number {
  if (whole === 0) return 1;
  return Math.round((part / whole) * 100) / 100;
}
