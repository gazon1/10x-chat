/**
 * The recovery of a review run from the record it left behind.
 *
 * A run that was interrupted keeps its evidence in `review.json`: the steps it
 * ran, the id of the request of every step that reached the backend and the
 * stage it was — the stage says which schema the request carried. The session
 * of the run is in the record too.
 *
 * The recovery rebuilds the request of a step from that record: the id of the
 * request, the session of the run and the path of the schema of its stage. The
 * path of the schema is derived from the stage and not read from the record,
 * so a record written on another machine — or before the app dir moved — still
 * names the schema the request asked for.
 *
 * The record never holds a prompt: what a request asked is not written down,
 * and a recovery that cannot repeat the question can still look up the answer
 * of the request it lost.
 */

import { isStructuredStage, schemaHashOf, schemaPathFor } from './schemas.js';
import type { ReviewRun } from './types.js';

/** The request of a step, rebuilt from the record of a run. */
export interface RecoveryRequest {
  /** The id of the request — what a `status`, a `resume` or a `cancel` targets. */
  requestId: string;
  /** The ChatGPT session of the run, when it had one. */
  chatgptSession?: string;
  /** The path of the schema the request asked for. */
  outputSchemaPath: string;
}

/**
 * The request of a step of a run, rebuilt from the record of it.
 *
 * Absent when the record does not name the step, or when the step never
 * reached the backend: there is no request to continue in that case, and a
 * recovery that guessed one would ask the model a second time.
 *
 * Absent as well when the schema of the stage is not the schema the request
 * was made with: the record carries the identity of the schema, and a
 * request that was interrupted under another schema is not continued under
 * this one — the answer of the model would be judged against a contract it
 * was never asked for. A record that names no identity of the schema is
 * refused as well: the schema it was made with cannot be established, and a
 * recovery that guesses it would resume a request under a contract nobody
 * asked for. The check fails closed.
 */
export async function recoveryRequestOf(
  run: ReviewRun,
  stepId: string,
): Promise<RecoveryRequest | undefined> {
  const step = run.steps.find((candidate) => candidate.id === stepId);
  if (!step?.requestId || !step.stage) return undefined;
  // A record that names a stage the application does not own is a record of
  // another version: the schema of such a stage is unknown, and a recovery
  // that resolved one would continue the request under a contract nobody
  // asked for. The check fails closed.
  if (!isStructuredStage(step.stage)) return undefined;
  // Fail closed: a record that names no identity of the schema cannot prove
  // that the request was made with the schema of the stage, and a request
  // that was made with another schema must not be continued under this one.
  if (step.schemaHash !== schemaHashOf(step.stage)) {
    return undefined;
  }
  return {
    requestId: step.requestId,
    ...(run.chatgptSession ? { chatgptSession: run.chatgptSession } : {}),
    outputSchemaPath: await schemaPathFor(step.stage),
  };
}
