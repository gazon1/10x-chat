/**
 * The structured API of the parsers — what the pipeline is allowed to call.
 *
 * Every answer has two readers: the strict one that reads the value a
 * schema-driven request was validated by, and the tolerant one that
 * normalises an answer a person wrote. Only the first may be used by the
 * pipeline; the second is a public helper of the package, and reaching for it
 * from a stage of a review would read an answer the request never asked for.
 *
 * The rule used to be a comment: the pipeline imported the parsers by name
 * from `findings.ts`, and the tolerant ones were there to be picked by
 * mistake. This module is the rule — it exports the structured readers and
 * nothing else, and `review.ts` imports from here. A tolerant parser is not
 * reachable through this name, so the mistake cannot be made by an import
 * that looks like every other one.
 *
 * The names say what they are: `parseStructured*` reads a validated value,
 * and an import of it is a statement that the caller has one.
 */

export {
  type ParsedDecisions,
  type ParsedFindings,
  type ParsedImprovements,
  type ParsedVerdicts,
  parseAssessmentFromValue as parseStructuredAssessment,
  parseReviewerDecisionsFromValue as parseStructuredDecisions,
  parseReviewerFindingsFromValue as parseStructuredFindings,
  parseVerdictsFromValue as parseStructuredVerdicts,
  type VerificationVerdict,
} from '../findings.js';

// The plan and the identity of a finding are not parsers: they are the
// meaning of a value that was parsed, and they read no answer. They are
// exported here so that a stage of the pipeline has one import for the
// structured side of the review and cannot drift into the other one by
// accident.
export { groundRequirements, orderPlan, reconcilePlan } from './plan.js';
export { decisionId, findingId, normalizeDecision, normalizeTitle } from './text.js';
