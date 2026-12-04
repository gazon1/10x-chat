/**
 * The contract of a verification answer — the verdict of every finding.
 *
 * The verifier judges the findings one by one, and the same rule as the rest of
 * the stages holds: the envelope is all-or-nothing and the entries are not, so
 * one verdict without evidence costs that verdict and not the answer.
 *
 * The request asks for a closed object whose list holds open entries, and the
 * parser judges every entry with `StrictVerdictSchema`. A request that bound
 * the entries to the whole strict schema would make the upstream validator
 * reject a whole answer for one malformed verdict — the partial reading would
 * be unreachable, and a confirmation would be lost because a neighbour carried
 * no evidence.
 */

import { z } from 'zod';
import { closed, freeText, text, VERIFICATIONS } from './common.js';

/** One verdict of a verification pass, read strictly. */
export const StrictVerdictSchema = closed({
  id: text(),
  verdict: z.enum(VERIFICATIONS),
  evidence: text(),
  note: z.string().optional(),
});

/** The answer of the verification — the shape the request asks for. */
export const VerificationOutputSchema = closed({
  verdicts: z.array(z.unknown()),
});

/* ── the tolerant contract of a hand-written answer ──────────────────── */

/** A verdict in any case — the report writes it in lower case. */
const verdictSchema = z.preprocess(
  (value) => (typeof value === 'string' ? value.trim().toLowerCase() : value),
  z.enum(VERIFICATIONS),
);

/** One verdict of an answer that was written by hand. */
export const TolerantVerdictSchema = closed({
  id: text(),
  verdict: verdictSchema,
  evidence: text(),
  note: freeText().optional(),
});
