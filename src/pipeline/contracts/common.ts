/**
 * The primitives every contract of a stage is written from.
 *
 * A text of the report, a closed object, a list of texts, and the words the
 * report knows: a severity, a category, a verification, a kind of decision
 * and a kind of work. A module of `contracts/` names them and never repeats
 * them, and the model of the pipeline names the same values instead of
 * declaring a second copy.
 */

import { z } from 'zod';

/** The pattern of a text that is not only whitespace. */
export const NON_EMPTY = /\S/;

/**
 * The keys of an answer and nothing else.
 *
 * A closed schema forbids the keys it does not declare. The JSON Schema of the
 * request says so already, but an answer that reaches the parser has passed
 * it only when the CLI of the backend did the validation — a plain object off
 * the disk, or an answer of the text parser, has not. The keys are therefore
 * dropped here, in the one definition both of them use: a closed schema in the
 * request and a closed schema in the parser cannot disagree.
 *
 * `z.strictObject` is the whole of it: it refuses an unknown key at parse
 * time and emits `additionalProperties: false`, so a `.catchall(z.never())`
 * beside it would restate the same rule and change nothing.
 */
export const closed = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape);

/**
 * A text the pipeline reads: the ends are trimmed, and it is not empty.
 *
 * The pattern is what the JSON Schema of the request carries: `minLength: 1`
 * accepts a single space, and `trim()` alone leaves the emitted schema saying
 * nothing about the whitespace the parser refuses. `.regex` is the only way
 * to put `\\S` into the schema, so it is not redundant — it is the contract
 * the model is held to. Together they accept exactly a string of one character
 * that is not whitespace, which is what `\\S` and `minLength: 1` mean.
 */
export const text = () => z.string().trim().min(1).regex(NON_EMPTY);

/** A text that may be empty or absent. */
export const freeText = () => z.string().trim();

/** A list of texts, each one not empty. */
export const texts = () => z.array(text());

/** A value the very schema above emits, as a JSON Schema. */
export function toJsonSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io: 'output',
    reused: 'inline',
  }) as Record<string, unknown>;
}

/** The severities of the report format, from the most to the least grave. */
export const SEVERITIES = ['BLOCKING', 'MAJOR', 'MINOR', 'INFO'] as const;

/** The categories a finding can carry. */
export const CATEGORIES = [
  'correctness',
  'security',
  'architecture',
  'maintainability',
  'tests',
  'compatibility',
  'scope',
  'other',
] as const;

/** The states a verification can produce. */
export const VERIFICATIONS = ['unverified', 'confirmed', 'rejected'] as const;

/**
 * The kinds of an implicit decision.
 *
 * A kind that is not one of these four is no kind: the schema refuses it, and
 * the step of the role fails. It is not read as `implicit` — a value nobody
 * could classify is a broken answer, and calling it implicit would hide the
 * mistake behind the one kind that says "somebody should look at this".
 */
export const DECISION_KINDS = ['behavior_change', 'intended', 'implicit', 'assumption'] as const;

/** The kinds of the work of a plan item. */
export const IMPROVEMENT_KINDS = ['fix', 'refactor', 'reuse', 'test', 'docs'] as const;

/** How urgent the work of a plan item is. */
export const IMPROVEMENT_PRIORITIES = ['REQUIRED', 'RECOMMENDED', 'OPTIONAL'] as const;

export type FindingSeverity = (typeof SEVERITIES)[number];
export type FindingCategory = (typeof CATEGORIES)[number];
export type FindingVerification = (typeof VERIFICATIONS)[number];
export type DecisionKind = (typeof DECISION_KINDS)[number];
export type ImprovementKind = (typeof IMPROVEMENT_KINDS)[number];
export type ImprovementPriority = (typeof IMPROVEMENT_PRIORITIES)[number];
