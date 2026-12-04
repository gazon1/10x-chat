/**
 * The output contract of the stages of a review — one definition for three jobs.
 *
 * A stage of the pipeline asks the backend for a structured answer, and the
 * answer is read at the trust boundary of the application. Both of those are
 * the same contract, so it is written once, in Zod:
 *
 * - the schema of the request comes from it (`z.toJSONSchema`), so the shell
 *   the CLI validates and the shell the parser accepts cannot drift apart;
 * - the parser validates with it (`safeParse`), so what the parser reads is
 *   what the schema promised — there is no second reading of the shape;
 *
 * The shell of a stage and the entry of the shell are two levels, and the
 * names say which is which: the shell is the **envelope** — the shape of the
 * answer, which is what the backend validates — and the entry is judged by
 * the **strict** schema, one entry at a time. The envelope admits an entry
 * the strict schema refuses (that is the point of the partial reading), so
 * the upstream validation guarantees the shape of the answer and not the
 * correctness of every entry of it;
 * - the TypeScript types of the parsed value are inferred from it
 *   (`z.infer`), so the model of the answer is the schema and not a copy of
 *   it that may fall out of date.
 *
 * The modules are the reader of every stage: `common` holds the primitives and
 * the words of the report, `reviewer`, `verification` and `assessment` the
 * answers, and `errors` the notes of a refusal.
 *
 * Every stage carries two readers, and the names say which is which:
 *
 * - the **strict** entry schema is what the pipeline judges an entry with —
 *   the value a schema-driven request admits, with no normalisation;
 * - the **tolerant** entry schema (`Tolerant*Schema`) normalises an answer a
 *   person wrote, and only the text parsers use it.
 *
 * The plan of the assessment has one reader and not two — `PlanItemSchema` and
 * `RejectedIdeaSchema` — because there is nothing in a plan item to normalise:
 * a schema of a plan that accepted one shape from a model and another from a
 * person would be two descriptions of one entry. The names carry no prefix and
 * the header of `assessment.ts` says why.
 *
 * The shell of a stage (`ReviewerOutputSchema`, `VerificationOutputSchema`,
 * `AssessmentOutputSchema`) is the schema of the request: closed, both lists
 * required, and the entries open. That is the one shape the request can
 * honestly ask for while the application keeps a partly readable answer: a
 * shell that bound its entries to the whole strict schema would let the
 * upstream validator reject the entire answer for one malformed entry, and the
 * entry-by-entry reading would never run.
 */

export * from './assessment.js';
export * from './common.js';
export * from './errors.js';
export * from './reviewer.js';
export * from './verification.js';

import type { z } from 'zod';
import type { AssessmentOutputSchema, PlanItemSchema, RejectedIdeaSchema } from './assessment.js';
import type {
  StrictDecisionSchema,
  StrictFindingSchema,
  TolerantDecisionSchema,
  TolerantFindingSchema,
} from './reviewer.js';
import type { StrictVerdictSchema, TolerantVerdictSchema } from './verification.js';

/** A finding as the structured contract reads it. */
export type FindingOutput = z.infer<typeof StrictFindingSchema>;
/** A finding as the text parser normalises it. */
export type TolerantFindingOutput = z.infer<typeof TolerantFindingSchema>;
/** A decision as the structured contract reads it. */
export type DecisionOutput = z.infer<typeof StrictDecisionSchema>;
/** A decision as the text parser normalises it. */
export type TolerantDecisionOutput = z.infer<typeof TolerantDecisionSchema>;
/** A verdict as the structured contract reads it. */
export type VerdictOutput = z.infer<typeof StrictVerdictSchema>;
/** A verdict as the text parser normalises it. */
export type TolerantVerdictOutput = z.infer<typeof TolerantVerdictSchema>;
/** One item of the remediation plan. */
export type PlanItemOutput = z.infer<typeof PlanItemSchema>;
/** An idea that was considered and left out of the plan. */
export type RejectedIdeaOutput = z.infer<typeof RejectedIdeaSchema>;
/** The shell of the advisory assessment — the shape of the request. */
export type AssessmentOutput = z.infer<typeof AssessmentOutputSchema>;
