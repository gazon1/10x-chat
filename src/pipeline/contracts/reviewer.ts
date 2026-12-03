/**
 * The contract of a reviewer answer — the findings and the decisions.
 *
 * Two readers, one document: the strict schema is what the request asked for,
 * and it is what the pipeline reads; the tolerant one normalises an answer
 * that a person wrote, and only the text parsers use it.
 */

import { z } from 'zod';
import {
  CATEGORIES,
  closed,
  DECISION_KINDS,
  type DecisionKind,
  freeText,
  SEVERITIES,
  text,
} from './common.js';

/** A severity in any case — the report writes it in capitals. */
const severitySchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toUpperCase() : value),
  z.enum(SEVERITIES),
);

/** A category in any case — a category nobody knows is `other`. */
const categorySchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value === undefined || value === null ? 'other' : value;
  const known = value.trim().toLowerCase();
  return (CATEGORIES as readonly string[]).includes(known) ? known : 'other';
}, z.enum(CATEGORIES));

/** The evidence: one string is a list of one, and a text of spaces is no evidence. */
const evidenceSchema = z.preprocess((value) => {
  if (typeof value === 'string') {
    const one = value.trim();
    return one === '' ? [] : [one];
  }
  return value;
}, z.array(text()));

/**
 * A line number — a number, or a string that holds one.
 *
 * A value that is there but is not a line is left as it is, so the schema says
 * what is wrong with it: `12garbage` is not a line 12, and a line of the text
 * `12` is. An absent value is absent.
 */
const lineSchema = z.preprocess((value) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed;
}, z.number().int().positive().optional());

/* ── the strict contract of a structured answer ──────────────────────
 *
 * A stage that asked for a schema gets back the value the CLI validated
 * against that schema. The parser of that value reads it strictly: the value
 * is what the request promised, and a parser that accepts what the schema
 * refuses is a second contract — the drift this file exists to prevent.
 *
 * The tolerant schemas below them read an answer that was written by hand or
 * by another tool: a severity in any case, a category nobody knows, the
 * evidence as one string, a line as a number in a string. Normalising such an
 * answer is the point of the text parsers, and it is not the point of the
 * pipeline.
 */

/** A severity as the report writes it: in capitals, one of the four. */
const strictSeverity = z.enum(SEVERITIES);

/** A category of the report: one of the known ones, nothing else. */
const strictCategory = z.enum(CATEGORIES);

/** A line number: an integer of at least one, and not a text. */
const strictLine = z.number().int().positive();

/** One finding of a reviewer, read strictly. */
export const StrictFindingSchema = closed({
  title: text(),
  severity: strictSeverity,
  category: strictCategory,
  file: z.string().optional(),
  line: strictLine.optional(),
  endLine: strictLine.optional(),
  problem: text(),
  impact: text(),
  evidence: z.array(text()),
  fix: z.string().optional(),
});

/** One implicit decision, read strictly: the kind is one of the four. */
export const StrictDecisionSchema = closed({
  decision: text(),
  kind: z.enum(DECISION_KINDS),
  previous: text(),
  rationale: text(),
  consequence: text(),
  risk: text(),
  needsHuman: z.boolean(),
});

/** The answer of a reviewer, read strictly: its two lists, and nothing else. */
export const StrictReviewerOutputSchema = closed({
  findings: z.array(StrictFindingSchema),
  decisions: z.array(StrictDecisionSchema),
});

/**
 * The shell of a reviewer answer — the shape the parser judges as a whole.
 *
 * The envelope is all-or-nothing and the entries are not: a reviewer that
 * lost one finding produced the others, and the step fails while the findings
 * it did produce stay. The entries are therefore open here and validated one
 * by one with the strict schemas above — the request still asks for the
 * closed object of both lists, and a bare list is an answer of another shape.
 */
export const StrictReviewerShellSchema = closed({
  findings: z.array(z.unknown()),
  decisions: z.array(z.unknown()),
});

/**
 * One finding of a reviewer.
 *
 * The kind of the work is the words of the report: a severity in any case, a
 * category nobody knows is `other`, and the evidence as one string or a list.
 */
export const FindingSchema = closed({
  title: text(),
  severity: severitySchema,
  category: categorySchema,
  file: freeText().optional(),
  line: lineSchema,
  endLine: lineSchema,
  problem: text(),
  impact: text(),
  evidence: evidenceSchema,
  fix: freeText().optional(),
});

/** The words a reviewer may use for a kind of decision. */
const DECISION_KIND_WORDS: Record<string, DecisionKind> = {
  behaviorchange: 'behavior_change',
  behavioralchange: 'behavior_change',
  confirmedbehavioralchange: 'behavior_change',
  behaviourchange: 'behavior_change',
  confirmedbehaviourchange: 'behavior_change',
  intended: 'intended',
  intendeddecision: 'intended',
  implicit: 'implicit',
  implicitdecision: 'implicit',
  assumption: 'assumption',
  unverifiedassumption: 'assumption',
};

/** The family of the words of a kind — what a phrase about it carries. */
const DECISION_KIND_FAMILIES: ReadonlyArray<readonly [string, DecisionKind]> = [
  ['behavio', 'behavior_change'],
  ['intent', 'intended'],
  ['implicit', 'implicit'],
  ['assum', 'assumption'],
];

/**
 * The kind of a decision — an unknown kind is no kind.
 *
 * A reviewer that answers in prose writes the kind as a phrase ("an explicit
 * behavioral change"), and the phrase is still the kind the schema names. A
 * phrase that carries two families is the kind of its head: "an implicit
 * assumption" is an assumption. The union of the kinds is the example of the
 * schema and never a kind — it carries all of them.
 */
export function decisionKindOf(value: unknown): DecisionKind | undefined {
  if (typeof value !== 'string') return undefined;
  const raw = value.toLowerCase().trim();
  if (!raw) return undefined;
  if (raw.includes('|')) return undefined;
  const word = raw.replace(/[^a-z0-9]/g, '');
  const exact = DECISION_KIND_WORDS[word];
  if (exact) return exact;
  const families = DECISION_KIND_FAMILIES.filter(([marker]) => word.includes(marker));
  if (families.length === 1) return families[0]?.[1];
  if (families.length === 2) {
    const head = families.reduce((later, family) =>
      word.lastIndexOf(family[0]) > word.lastIndexOf(later[0]) ? family : later,
    );
    return head[1];
  }
  return undefined;
}

/** A kind of a decision, read in the words of the report. */
const decisionKindSchema = z.preprocess(decisionKindOf, z.enum(DECISION_KINDS));

/** One implicit decision of the change. */
export const DecisionSchema = closed({
  decision: text(),
  kind: decisionKindSchema,
  previous: text(),
  rationale: text(),
  consequence: text(),
  risk: text(),
  needsHuman: z.boolean(),
});

/** The answer of a reviewer. */
export const ReviewerOutputSchema = closed({
  findings: z.array(FindingSchema),
  decisions: z.array(DecisionSchema),
});
