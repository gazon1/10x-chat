import { DEFAULT_AGENT, type WorkflowOperation, type WorkflowRecord } from './types.js';

/**
 * The migration of a record of the first format into the second one.
 *
 * The first format of the record named a dispatcher of the agent and held no
 * proof of the side effects of a run. Read as a record of the second format,
 * it would say that no operation ever ran — and a workflow whose operations
 * are unknown must not look like a workflow that never ran one: the second
 * agent would start in the worktree of the first one.
 *
 * The record of the first format is therefore MIGRATED, not refused:
 *
 * - the identity of the workflow, its Issue, its iterations, its history and
 *   the names of the objects of Orca are preserved;
 * - every turn of the agent becomes an operation whose facts are `unknown` —
 *   a doubt is never a proof, and the absence of an operation is not the
 *   absence of a run;
 * - a workflow whose agent ran is blocked: the turn of the agent may still be
 *   running, nobody holds the scope of it, and a second agent never starts in
 *   a worktree that another agent may still work in;
 * - a workflow whose agent never ran keeps its state: nothing happened, and
 *   nothing has to be doubted.
 *
 * A record that cannot be migrated safely is not migrated at all: the caller
 * refuses it, and the file on the disk is left as it is.
 */

/** The record of the first format — the fields the migration reads. */
interface LegacyRecord {
  version: 1;
  id: string;
  state: WorkflowRecord['state'];
  repository: string;
  issue: WorkflowRecord['issue'];
  worktree?: {
    path: string;
    branch: string;
    baseRef: string;
    baseSha: string;
    id?: string;
  };
  orca?: unknown;
  agent: string;
  baseRef?: string;
  backend: string;
  backendName?: string;
  model?: string;
  chatgptProject?: string;
  maxIterations: number;
  iterations: WorkflowRecord['iterations'];
  revision?: number;
  blocked?: string;
  createdAt: string;
  updatedAt: string;
}

/** The states a record of the first format may name. */
const LEGACY_STATES: WorkflowRecord['state'][] = [
  'created',
  'issue-loaded',
  'worktree-created',
  'implementation-running',
  'awaiting-review',
  'review-running',
  'fixes-requested',
  'stopping',
  'completed',
  'blocked',
  'cancelled',
];

/** Whether the value is a record of the first format. */
function isLegacyRecord(value: unknown): value is LegacyRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Partial<LegacyRecord>;
  if (record.version !== 1) return false;
  if (typeof record.id !== 'string' || record.id === '') return false;
  if (typeof record.state !== 'string' || !LEGACY_STATES.includes(record.state)) return false;
  if (typeof record.repository !== 'string') return false;
  if (typeof record.agent !== 'string' || typeof record.backend !== 'string') return false;
  if (typeof record.maxIterations !== 'number' || !Number.isFinite(record.maxIterations)) {
    return false;
  }
  if (!Array.isArray(record.iterations)) return false;
  if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) {
    return false;
  }
  if (typeof record.updatedAt !== 'string' || Number.isNaN(Date.parse(record.updatedAt))) {
    return false;
  }
  const issue = record.issue;
  if (typeof issue !== 'object' || issue === null) return false;
  if (typeof issue.number !== 'number' || typeof issue.hash !== 'string') return false;
  if (typeof issue.title !== 'string' || typeof issue.body !== 'string') return false;
  if (typeof issue.url !== 'string') return false;
  const worktree = record.worktree;
  if (worktree !== undefined) {
    if (typeof worktree !== 'object' || worktree === null) return false;
    if (typeof worktree.path !== 'string' || worktree.path === '') return false;
    if (typeof worktree.branch !== 'string' || typeof worktree.baseSha !== 'string') return false;
    if (typeof worktree.baseRef !== 'string') return false;
  }
  return true;
}

/**
 * Migrate a record of the first format into a record of the second one.
 *
 * The record that is returned is a record of the second format: it holds the
 * ledger of the operations, and the operations of a run of the first format
 * are `unknown`. Nothing is returned when the record cannot be read — the
 * caller refuses it then, and the file on the disk is left as it is.
 */
export function migrateLegacyRecord(parsed: unknown): WorkflowRecord | undefined {
  if (!isLegacyRecord(parsed)) return undefined;
  const legacy = parsed;

  // The ledger of the operations: every turn of the agent of the first
  // format becomes an operation whose facts are unknown. The identity of the
  // operation is derived from the workflow and the iteration, so the same
  // operation has the same identity after the migration.
  const operations: WorkflowOperation[] = [];
  for (const iteration of legacy.iterations) {
    operations.push({
      id: `${legacy.id}:agent-turn:${iteration.index}:1`,
      kind: 'agent-turn',
      iteration: iteration.index,
      sequence: 1,
      state: 'unknown',
      submission: 'unknown',
      detail:
        'the workflow was written in the first format of the record — it held no proof of the turn of the agent, and nobody can say what the turn did',
    });
    if (iteration.review) {
      operations.push({
        id: `${legacy.id}:review:${iteration.index}:1`,
        kind: 'review',
        iteration: iteration.index,
        sequence: 1,
        state: 'completed',
        detail:
          'the result of the review of the iteration is in the record of the iteration — the review of the first format is over',
      });
    }
  }

  const agentRan = legacy.iterations.length > 0;
  // The outcome of the agent of an iteration is `unknown` after the
  // migration: the record of the first format held no proof of the turn of
  // the agent, and the operations of the migrated record say so. An
  // iteration that keeps the outcome it had would contradict the ledger
  // beside it — and the report of the workflow would tell a human that the
  // agent succeeded while the record says that nobody can say what it did.
  const iterations = legacy.iterations.map((iteration) =>
    iteration.agentOutcome ? { ...iteration, agentOutcome: 'unknown' as const } : iteration,
  );
  const state: WorkflowRecord['state'] = agentRan ? 'blocked' : legacy.state;
  const blocked = agentRan
    ? `The workflow was written in the first format of the record: the agent of it was a dispatcher of Orca, and the record held no proof of the operations of the run. ` +
      `The facts of the turn of the agent (${operations.map((operation) => operation.id).join(', ')}) are unknown: the agent may still work in the worktree, and nobody holds the scope of it. ` +
      'The workflow is not continued — start a new workflow for the Issue.'
    : legacy.blocked;

  return {
    version: 2,
    id: legacy.id,
    state,
    repository: legacy.repository,
    issue: legacy.issue,
    ...(legacy.worktree
      ? {
          worktree: {
            path: legacy.worktree.path,
            branch: legacy.worktree.branch,
            baseRef: legacy.worktree.baseRef,
            baseSha: legacy.worktree.baseSha,
          },
        }
      : {}),
    operations,
    agent: DEFAULT_AGENT,
    ...(legacy.baseRef ? { baseRef: legacy.baseRef } : {}),
    backend: legacy.backend,
    ...(legacy.backendName ? { backendName: legacy.backendName } : {}),
    ...(legacy.model ? { model: legacy.model } : {}),
    ...(legacy.chatgptProject ? { chatgptProject: legacy.chatgptProject } : {}),
    maxIterations: legacy.maxIterations,
    iterations,
    ...(legacy.revision !== undefined ? { revision: legacy.revision } : {}),
    ...(blocked ? { blocked } : {}),
    legacy: {
      format: 1,
      agent: legacy.agent,
      ...(legacy.orca !== undefined ? { orca: legacy.orca } : {}),
      ...(legacy.worktree?.id ? { worktreeId: legacy.worktree.id } : {}),
    },
    createdAt: legacy.createdAt,
    updatedAt: legacy.updatedAt,
  };
}
