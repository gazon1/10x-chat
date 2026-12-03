/**
 * The output contract of the stages of a review — one definition for three jobs.
 *
 * A stage of the pipeline asks the backend for a structured answer, and the
 * answer is read at the trust boundary of the application. Both of those are
 * the same contract, so it is written once, in Zod:
 *
 * - the schema of the request comes from it (`z.toJSONSchema`), so the value
 *   the CLI validates and the value the parser accepts cannot drift apart;
 * - the parser validates with it (`safeParse`), so what the parser reads is
 *   what the schema promised — there is no second reading of the shape;
 * - the TypeScript types of the parsed value are inferred from it
 *   (`z.infer`), so the model of the answer is the schema and not a copy of
 *   it that may fall out of date.
 *
 * The modules are the reader of every stage: `common` holds the primitives and
 * the words of the report, `reviewer`, `verification` and `assessment` the
 * answers, and `errors` the notes of a refusal. Each stage carries two
 * readers — the strict one is what the request asked for and what the pipeline
 * reads, the tolerant one normalises an answer a person wrote, and only the
 * text parsers use it.
 */

export * from './assessment.js';
export * from './common.js';
export * from './errors.js';
export * from './reviewer.js';
export * from './verification.js';

import type { z } from 'zod';
import type { AssessmentOutputSchema, PlanItemSchema, RejectedIdeaSchema } from './assessment.js';
import type { DecisionSchema, FindingSchema, ReviewerOutputSchema } from './reviewer.js';
import type { VerdictSchema, VerificationOutputSchema } from './verification.js';

/** The parsed values of the contracts — the types of the pipeline. */
export type FindingOutput = z.infer<typeof FindingSchema>;
export type DecisionOutput = z.infer<typeof DecisionSchema>;
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;
export type VerdictOutput = z.infer<typeof VerdictSchema>;
export type VerificationOutput = z.infer<typeof VerificationOutputSchema>;
export type PlanItemOutput = z.infer<typeof PlanItemSchema>;
export type RejectedIdeaOutput = z.infer<typeof RejectedIdeaSchema>;
export type AssessmentOutput = z.infer<typeof AssessmentOutputSchema>;
