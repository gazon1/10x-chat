import type { WorkflowState } from './types.js';

/**
 * The transitions of a workflow.
 *
 * A workflow moves through its states in a fixed order, and every step of it
 * is recorded. A transition that is not listed here is a bug of the workflow,
 * not a state the workflow may reach: the states are the contract between the
 * steps, and a step that skips one leaves a record that nobody can read.
 */
const TRANSITIONS: Record<WorkflowState, WorkflowState[]> = {
  created: ['issue-loaded', 'blocked', 'cancelled', 'stopping'],
  'issue-loaded': ['worktree-created', 'blocked', 'cancelled', 'stopping'],
  'worktree-created': ['implementation-running', 'blocked', 'cancelled', 'stopping'],
  'implementation-running': ['awaiting-review', 'blocked', 'cancelled', 'stopping'],
  'awaiting-review': ['review-running', 'blocked', 'cancelled', 'stopping'],
  'review-running': ['completed', 'fixes-requested', 'blocked', 'cancelled', 'stopping'],
  'fixes-requested': ['implementation-running', 'blocked', 'cancelled', 'stopping'],
  // The stop marks the workflow before it stops the workers: a process that
  // starts an agent at that moment sees the mark and does not start a second
  // agent in a workflow that is on its way out.
  stopping: ['cancelled', 'blocked'],
  completed: [],
  // A blocked workflow is over for everybody — `isTerminal()` says so. The ways
  // out are the ones a human allows: the workflow that was blocked at the
  // review of the change continues at the review of it (`--new-review`), and
  // the one that was blocked for the missing thread of the agent continues at
  // the implementation that opens it (`--new-thread`). Nothing else moves a
  // blocked workflow.
  blocked: ['awaiting-review', 'implementation-running'],
  cancelled: [],
};

/** The states a workflow cannot leave on its own. */
const TERMINAL: WorkflowState[] = ['completed', 'blocked', 'cancelled'];

/** The states a workflow cannot leave. */
export function isTerminal(state: WorkflowState): boolean {
  return TERMINAL.includes(state);
}

/** Whether a workflow may move from one state to another. */
export function canTransition(from: WorkflowState, to: WorkflowState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Refuse a transition a workflow may not make. */
export function assertTransition(from: WorkflowState, to: WorkflowState): void {
  if (!canTransition(from, to)) {
    throw new Error(`The workflow cannot move from '${from}' to '${to}'.`);
  }
}
