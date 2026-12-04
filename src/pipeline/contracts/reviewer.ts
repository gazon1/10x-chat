/**
 * The contract of a reviewer answer — the findings and the decisions.
 *
 * Two readers, one document. The **request** schema is the shell the backend
 * validates an answer against: a closed object of two lists whose entries are
 * open, because the answer is read entry by entry and a reviewer that lost one
 * finding still produced the others. The **strict** entry schemas are what the
 * pipeline judges every entry with — the value the CLI admitted is exactly what
 * the request asked for, and a parser that accepts what that schema refuses is
 * a second contract, the drift this file exists to prevent.
 *
 * The **tolerant** schemas read an answer a person or another tool wrote: a
 * severity in any case, a category nobody knows, the evidence as one string, a
 * line as a number in a string. Normalising such an answer is the point of the
 * text parsers, and it is never the point of the pipeline.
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

/* ── the strict contract of a structured answer ──────────────────────
 *
 * A stage that asked for a schema gets back the value the CLI validated
 * against that schema. The entry is what the request promised, and the parser
 * of that value reads it strictly.
 */

/** A severity as the report writes it: in capitals, one of the four. */
const STRICT_SEVERITY = z.enum(SEVERITIES);

/** A category of the report: one of the known ones, nothing else. */
const STRICT_CATEGORY = z.enum(CATEGORIES);

/** A line number: an integer of at least one, and not a text. */
const STRICT_LINE = z.number().int().positive();

/**
 * One finding of a reviewer, read strictly.
 *
 * The fields are the ones the request asks for — the protocol of the request
 * and the contract of the parser are the same document, so an entry the
 * backend admitted is read here and nothing else is.
 */
export const StrictFindingSchema = closed({
  title: text(),
  severity: STRICT_SEVERITY,
  category: STRICT_CATEGORY,
  file: z.string().optional(),
  line: STRICT_LINE.optional(),
  endLine: STRICT_LINE.optional(),
  problem: text(),
  impact: text(),
  evidence: z.array(text()),
  fix: z.string().optional(),
});

/**
 * One implicit decision, read strictly: the kind is one of the four.
 *
 * A kind outside the four is no kind: it is not read as `implicit`, because a
 * value nobody could classify is a broken answer, and calling it implicit
 * would hide the mistake behind the one kind that says "somebody should look
 * at this".
 */
export const StrictDecisionSchema = closed({
  decision: text(),
  kind: z.enum(DECISION_KINDS),
  previous: text(),
  rationale: text(),
  consequence: text(),
  risk: text(),
  needsHuman: z.boolean(),
});

/**
 * The answer of a reviewer — the shape the request asks for.
 *
 * The shell is all-or-nothing and the entries are not. A closed object of two
 * lists is what the model is told to answer, and an answer of another shape —
 * a bare list, a missing key — is refused before any entry is looked at. The
 * entries are open here because the parser judges them one by one: a request
 * that constrained every entry to a whole `StrictFindingSchema` would let the
 * upstream validator reject the entire answer for one malformed finding, and
 * the partial reading the parser implements would be unreachable — the model
 * would return nothing at all instead of the findings it did produce.
 *
 * What the entries are is stated by the prompt of the stage (`prompts.ts`),
 * beside the rule that asks the model for every field; this schema states what
 * the application will accept and judge, not what a good answer looks like.
 */
export const ReviewerOutputSchema = closed({
  findings: z.array(z.unknown()),
  decisions: z.array(z.unknown()),
});

/* ── the tolerant contract of a hand-written answer ────────────────────
 *
 * Only the text parsers read these. The names say so: a caller of the
 * pipeline that reaches for one of them is doing something the pipeline never
 * does, and the mistake is visible at the import.
 */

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

/**
 * One finding of an answer that was written by hand.
 *
 * The kind of the work is the words of the report: a severity in any case, a
 * category nobody knows is `other`, and the evidence as one string or a list.
 */
export const TolerantFindingSchema = closed({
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
 * The kind of a decision, read from the words of a hand-written answer.
 *
 * A reviewer that answers in prose writes the kind as a phrase ("an explicit
 * behavioral change"), and the phrase is still the kind the schema names. A
 * phrase that carries two families is the kind of its head: "an implicit
 * assumption" is an assumption. The union of the kinds is the example of the
 * schema and never a kind — it carries all of them.
 *
 * This is the reader of the **text** parsers. The structured answer is read by
 * `StrictDecisionSchema`, which knows the four words and nothing else: a model
 * that was given the schema and answered a phrase instead broke the contract,
 * and the report names the phrase instead of guessing what it meant.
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

/** A kind of a decision, read in the words of a hand-written answer. */
const decisionKindSchema = z.preprocess(decisionKindOf, z.enum(DECISION_KINDS));

/** One implicit decision of an answer that was written by hand. */
export const TolerantDecisionSchema = closed({
  decision: text(),
  kind: decisionKindSchema,
  previous: text(),
  rationale: text(),
  consequence: text(),
  risk: text(),
  needsHuman: z.boolean(),
});
