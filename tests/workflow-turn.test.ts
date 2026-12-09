import { describe, expect, it } from 'vitest';
import type { CodingAgentOutcome } from '../src/coding-agent/contract.js';
import { outcomeOfResolution, resolutionOfOutcome, resolveTurn } from '../src/workflow/turn.js';
import type { WorkflowIteration, WorkflowOperation } from '../src/workflow/types.js';

/**
 * The tests of the resolution of the turn of the agent.
 *
 * The resolution is the one place that reads the outcome of a turn and the
 * state of its operation: a turn that is over is not a turn that succeeded,
 * and a record without the proof that the turn ended is read the conservative
 * way.
 */

/** An operation of a turn of the agent. */
function anOperation(state: WorkflowOperation['state'], turnEnded?: boolean): WorkflowOperation {
  return {
    id: 'issue-59:agent-turn:1:1',
    kind: 'agent-turn',
    iteration: 1,
    sequence: 1,
    state,
    ...(turnEnded !== undefined ? { turnEnded } : {}),
  };
}

/** An iteration with an outcome — or without one. */
function anIteration(outcome?: WorkflowIteration['agentOutcome']): WorkflowIteration {
  return {
    index: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    baseSha: 'base-sha',
    ...(outcome ? { agentOutcome: outcome } : {}),
  };
}

describe('the resolution of the turn of the agent', () => {
  it('reads the outcome of the iteration as the result of the turn', () => {
    expect(resolveTurn(anOperation('completed', true), anIteration('succeeded')).kind).toBe(
      'succeeded',
    );
    expect(resolveTurn(anOperation('completed', false), anIteration('failed')).kind).toBe('failed');
    expect(resolveTurn(anOperation('completed', true), anIteration('stopped')).kind).toBe(
      'stopped',
    );
    expect(resolveTurn(anOperation('unknown'), anIteration('unknown')).kind).toBe('reconcile');
  });

  it('never reads a turn that is over as a turn that succeeded', () => {
    // The state of the operation says what MAY have happened; the outcome says
    // what DID happen. A turn without an outcome is reconciled — nobody may
    // assume that it succeeded.
    expect(resolveTurn(anOperation('completed', true), anIteration()).kind).toBe('reconcile');
    expect(resolveTurn(anOperation('started'), anIteration()).kind).toBe('reconcile');
    expect(resolveTurn(anOperation('unknown'), anIteration()).kind).toBe('reconcile');
    // A turn that was never asked is the only one that may be asked again.
    expect(resolveTurn(anOperation('intent'), anIteration()).kind).toBe('retryable');
  });

  it('believes the runtime about the turn that just ended', () => {
    const outcome = (kind: CodingAgentOutcome['kind'], message?: string): CodingAgentOutcome => ({
      kind,
      invocationId: 'issue-59-i1',
      threadId: 'thread-of-the-run',
      submission: 'submitted',
      ...(message ? { message } : {}),
    });

    expect(resolutionOfOutcome(outcome('completed'), 1).kind).toBe('succeeded');
    expect(resolutionOfOutcome(outcome('failed', 'the tests do not run'), 1)).toEqual({
      kind: 'failed',
      reason: 'the agent of the iteration 1 failed — the tests do not run',
    });
    expect(resolutionOfOutcome(outcome('cancelled'), 1).kind).toBe('stopped');
    expect(resolutionOfOutcome(outcome('unknown'), 1).kind).toBe('reconcile');
  });

  it('never writes a turn nobody can say anything about as a success', () => {
    expect(outcomeOfResolution({ kind: 'reconcile' })).toBe('unknown');
    expect(outcomeOfResolution({ kind: 'succeeded' })).toBe('succeeded');
    expect(outcomeOfResolution({ kind: 'failed', reason: 'it failed' })).toBe('failed');
    expect(outcomeOfResolution({ kind: 'stopped', reason: 'it was stopped' })).toBe('stopped');
  });
});
