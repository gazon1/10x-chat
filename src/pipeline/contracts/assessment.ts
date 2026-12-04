/**
 * The contract of the advisory assessment — the remediation plan.
 *
 * The answer is a closed object of two lists, and its entries are open: the
 * plan is advice, and one item that misses a field must cost that item and
 * not the advice next to it. The parser judges every entry with
 * `PlanItemSchema` / `RejectedIdeaSchema`.
 *
 * These two entry schemas carry no `Strict`/`Tolerant` prefix, and that is
 * deliberate rather than an omission: they are the one reader of a plan item,
 * used by the structured path and by the text one alike. The difference the
 * naming marks elsewhere is the normalisation of an answer a person wrote —
 * a severity in any case, the evidence as one string — and a plan item has
 * none: its fields are the ones the answer asked for, and the `priority` of
 * an item is normalised by `PlanItemSchema` itself because the report writes
 * it in capitals. Two copies of it, one strict and one tolerant, would be two
 * descriptions of one entry for the sake of a prefix.
 */

import { z } from 'zod';
import { closed, IMPROVEMENT_PRIORITIES, text, texts } from './common.js';

/** A boolean that a hand-written answer may carry as a word. */
const looseBoolean = (yes: readonly string[], no: readonly string[]) =>
  z.preprocess((value) => {
    if (typeof value !== 'string') return value;
    const word = value.trim().toLowerCase();
    if (yes.includes(word)) return true;
    if (no.includes(word)) return false;
    return value;
  }, z.boolean());
export const RejectedIdeaSchema = closed({
  title: text(),
  reason: text(),
});

/**
 * The id of a plan item — a key, not a text.
 *
 * The id is a key: the dependencies of the other items name it. A key with a
 * space in it is a text that pretends to be a key, and the dependencies of it
 * would never match — so it is no id. The prompt asks for a short slug in
 * lower case and dashes, and the schema says so.
 */
const planIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'an id is a slug of lowercase words and dashes');

/** The part of a plan item every kind of work carries. */
const planItemParts = {
  id: planIdSchema,
  title: text(),
  rationale: text(),
  evidence: texts().min(1),
  benefit: text(),
  scope: text(),
  priority: z.preprocess(
    (value) => (typeof value === 'string' ? value.trim().toUpperCase() : value),
    z.enum(IMPROVEMENT_PRIORITIES),
  ),
  findingIds: texts(),
  separateWork: looseBoolean(['true', 'yes'], ['false', 'no']),
  dependsOn: texts().optional(),
  acceptanceCriteria: texts().min(1),
  nonGoals: texts(),
};

/** A maintained library or an existing capability of the project, if any. */
const existingSolution = z
  .preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    text(),
  )
  .optional();

/**
 * One item of the remediation plan.
 *
 * The work that adopts an existing solution names it, and the schema says so
 * structurally: the `reuse` branch requires `existingSolution`, so the
 * conditional field of the JSON Schema is a discriminated union here and not a
 * rule the parser has to remember.
 */
export const PlanItemSchema = z.discriminatedUnion('kind', [
  closed({ ...planItemParts, kind: z.literal('reuse'), existingSolution: text() }),
  closed({ ...planItemParts, kind: z.literal('fix'), existingSolution }),
  closed({ ...planItemParts, kind: z.literal('refactor'), existingSolution }),
  closed({ ...planItemParts, kind: z.literal('test'), existingSolution }),
  closed({ ...planItemParts, kind: z.literal('docs'), existingSolution }),
]);

/**
 * The answer of the advisory assessment — the one contract of the stage.
 *
 * This is the schema of the request: it is what `chatgpt-use --output-schema`
 * validates the answer of the model against, before 10x-chat sees it. The
 * answer is a closed object of two lists and nothing else.
 *
 * The entries are left open on purpose (`z.unknown()` — no constraint in the
 * emitted JSON Schema, and a value the inferred type makes the caller check
 * before it uses it). The plan is advice, and a plan item that misses a
 * field is a defect of that item, not of the advice next to it: the parser
 * judges each entry with `PlanItemSchema` / `RejectedIdeaSchema` and keeps
 * the entries it can read. A request schema that required a whole
 * `PlanItemSchema` would make the upstream validator reject the entire answer
 * for one broken item, and the partial reading the parser implements would be
 * unreachable through the real backend — two contracts that disagree about
 * whether a partly readable answer is readable at all.
 *
 * Neither list has a default: a Zod default fills an absent key at parse time,
 * but the schema of a request has no such notion — `required` is the
 * contract — and a parser that accepts what its request leaves out is a second
 * contract. An absent list is an absent list, reported as such: an answer
 * without its lists is not a plan that was partly read, it is an answer of
 * another shape, and nothing of it is read.
 */
export const AssessmentOutputSchema = closed({
  recommendations: z.array(z.unknown()),
  rejected: z.array(z.unknown()),
});
