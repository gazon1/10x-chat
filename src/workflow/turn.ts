import type { CodingAgentOutcome } from '../coding-agent/contract.js';
import type { WorkflowIteration, WorkflowOperation } from './types.js';

/**
 * The result of the turn of the agent.
 *
 * The turn of the agent has two faces, and they are told apart:
 *
 * - the OUTCOME of the turn — what the agent did: it succeeded, it failed,
 *   it was stopped, or nobody can say;
 * - the STATE of the operation — what MAY have happened: it never started,
 *   it started, it is over, or nobody can say.
 *
 * A turn that is OVER is not a turn that SUCCEEDED: a turn that failed is
 * over, and a turn that nobody can say anything about is over too. The
 * resolution is the one place that reads both and says what the workflow does
 * next — the ordinary run of a turn and the recovery of an interrupted one
 * ask the same question and get the same answer.
 */
export type TurnResolution =
  /** The turn never reached its side effect — it may be asked again. */
  | { kind: 'retryable' }
  /** The turn is over and it succeeded — the change waits for its review. */
  | { kind: 'succeeded' }
  /** The turn is over and it failed — the workflow blocks. */
  | { kind: 'failed'; reason: string }
  /** The turn was stopped — the stop of the workflow owns the outcome. */
  | { kind: 'stopped'; reason: string }
  /** Nobody can say what happened — the turn is reconciled before anything else. */
  | { kind: 'reconcile'; reason?: string };

/**
 * The resolution of a turn that just ended — it is never a turn that may be
 * asked again: the runtime has already answered for it.
 */
export type TurnOutcome = Exclude<TurnResolution, { kind: 'retryable' }>;

/**
 * The resolution of a turn that just ended — the answer of the runtime.
 *
 * The runtime says how the turn ended, and the workflow believes it: a turn
 * that completed succeeded, a turn that failed failed, and a turn that was
 * cancelled was stopped on purpose. A turn that nobody can say anything about
 * is reconciled — nobody may read it as a success.
 */
export function resolutionOfOutcome(outcome: CodingAgentOutcome, iteration: number): TurnOutcome {
  if (outcome.kind === 'completed') return { kind: 'succeeded' };
  if (outcome.kind === 'failed') {
    return {
      kind: 'failed',
      reason: `the agent of the iteration ${iteration} failed — ${outcome.message ?? 'it reported no reason'}`,
    };
  }
  if (outcome.kind === 'cancelled') {
    return {
      kind: 'stopped',
      reason: `the agent of the iteration ${iteration} was stopped — ${outcome.message ?? 'the turn ended without a change'}`,
    };
  }
  return {
    kind: 'reconcile',
    reason: `the outcome of the agent of the iteration ${iteration} is unknown — ${outcome.message ?? 'the runtime cannot say what happened'}`,
  };
}

/**
 * The resolution of a turn that is on the disk.
 *
 * The outcome of the iteration is the result of the turn: it is the answer of
 * the runtime, and it is what the workflow acts on. A record without an
 * outcome is a record of a turn that never reached the runtime — the state of
 * the operation is all there is, and nobody may assume that a turn that is
 * over succeeded.
 */
export function resolveTurn(
  operation: WorkflowOperation,
  iteration: WorkflowIteration,
): TurnResolution {
  const index = iteration.index;
  switch (iteration.agentOutcome) {
    case 'succeeded':
      return { kind: 'succeeded' };
    case 'failed':
      return {
        kind: 'failed',
        reason: `the agent of the iteration ${index} failed — ${operation.detail ?? 'it reported no reason'}`,
      };
    case 'stopped':
      return {
        kind: 'stopped',
        reason: `the agent of the iteration ${index} was stopped — ${operation.detail ?? 'the turn ended without a change'}`,
      };
    case 'unknown':
      return { kind: 'reconcile', reason: operation.detail };
    default:
      break;
  }
  // No outcome: the state of the operation is what there is.
  if (operation.state === 'intent') return { kind: 'retryable' };
  if (operation.state === 'started' || operation.state === 'unknown') {
    return {
      kind: 'reconcile',
      reason: `the turn of the agent of the iteration ${index} is in doubt — nobody can say what it did`,
    };
  }
  // A turn that is over without an outcome is a record of another version:
  // the workflow cannot say that it succeeded, and it reconciles the turn.
  return {
    kind: 'reconcile',
    reason: `the outcome of the turn of the agent of the iteration ${index} was not written down`,
  };
}

/**
 * The outcome of the iteration — the words of the record of the workflow.
 *
 * The resolution says what the workflow does next; the outcome says what the
 * record of the workflow holds. A turn nobody can say anything about is an
 * unknown one — never a success.
 */
export function outcomeOfResolution(
  resolution: TurnResolution,
): 'succeeded' | 'failed' | 'stopped' | 'unknown' {
  switch (resolution.kind) {
    case 'succeeded':
      return 'succeeded';
    case 'failed':
      return 'failed';
    case 'stopped':
      return 'stopped';
    default:
      return 'unknown';
  }
}
