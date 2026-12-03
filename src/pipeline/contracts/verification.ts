/**
 * The contract of a verification answer — the verdict of every finding.
 *
 * The verifier judges the findings one by one, and the same rule as the rest
 * of the stages holds: the envelope is all-or-nothing and the entries are not,
 * so one verdict without evidence costs that verdict and not the answer.
 */

import { z } from 'zod';
import { closed, freeText, text, VERIFICATIONS } from './common.js';

/** A verdict in any case — the report writes it in lower case. */
const verdictSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
  z.enum(VERIFICATIONS),
);

/** One verdict of a verification pass. */
export const VerdictSchema = closed({
  id: text(),
  verdict: verdictSchema,
  evidence: text(),
  note: freeText().optional(),
});

/** The answer of a verification pass. */
export const VerificationOutputSchema = closed({
  verdicts: z.array(VerdictSchema),
});

// ── the strict contract of a structured answer ──────────────────────────

/** One verdict of the verification, read strictly. */
export const StrictVerdictSchema = closed({
  id: text(),
  verdict: z.enum(VERIFICATIONS),
  evidence: text(),
  note: z.string().optional(),
});

/** The answer of the verification, read strictly: its list of verdicts. */
export const StrictVerificationOutputSchema = closed({
  verdicts: z.array(StrictVerdictSchema),
});

/**
 * The shell of the verification answer.
 *
 * The same rule as the reviewer and the assessment: the envelope is checked
 * as a whole and the entries one by one, so a verifier that malformed one
 * verdict still settles the others — a confirmation is not lost because a
 * neighbour carried no evidence.
 */
export const StrictVerificationShellSchema = closed({
  verdicts: z.array(z.unknown()),
});
