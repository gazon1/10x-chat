import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const APP_DIR_NAME = '.10x-chat';

/** Root directory for all 10x-chat data: ~/.10x-chat */
export function getAppDir(): string {
  return process.env.TEN_X_CHAT_HOME ?? path.join(os.homedir(), APP_DIR_NAME);
}

/** Sessions root: ~/.10x-chat/sessions */
export function getSessionsDir(): string {
  return path.join(getAppDir(), 'sessions');
}

/** Reviews root: ~/.10x-chat/reviews */
export function getReviewsDir(): string {
  return path.join(getAppDir(), 'reviews');
}

/** Requirements root: ~/.10x-chat/requirements */
export function getRequirementsDir(): string {
  return path.join(getAppDir(), 'requirements');
}

/** Workflows root: ~/.10x-chat/workflows */
export function getWorkflowsDir(): string {
  return path.join(getAppDir(), 'workflows');
}

/**
 * The checkpoints of the coding agents: ~/.10x-chat/agents
 *
 * They are the state of the threads of the runtime — one database per
 * thread. They are not a part of the record of a workflow: the record names
 * the thread, and the runtime keeps it.
 */
export function getAgentsDir(): string {
  return path.join(getAppDir(), 'agents');
}

/**
 * The review definitions of the user: ~/.10x-chat/review/profiles
 *
 * They are not the browser profiles of `~/.10x-chat/profiles` — those hold the
 * cookies of a browser, and these hold the definitions of a review.
 */
export function getReviewProfilesDir(appDir: string = getAppDir()): string {
  return path.join(appDir, 'review', 'profiles');
}

/** The review prompts of the user: ~/.10x-chat/review/prompts */
export function getReviewPromptsDir(appDir: string = getAppDir()): string {
  return path.join(appDir, 'review', 'prompts');
}

/**
 * The root of the Git worktree the process runs in.
 *
 * The lookup walks up from the working directory: the root of a worktree is
 * the directory that holds `.git` — a directory in a normal clone, a file in a
 * linked worktree. A directory that is not inside a worktree has no
 * repository: the project assets are absent, and that is not an error.
 */
export function findWorktreeRoot(cwd: string = process.cwd()): string | undefined {
  let current = path.resolve(cwd);
  while (true) {
    if (existsSync(path.join(current, '.git'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** The project assets of a repository: <worktree>/.agents */
export function getProjectAgentsDir(worktree: string): string {
  return path.join(worktree, '.agents');
}

/** The project skills of a repository: <worktree>/.agents/skills */
export function getProjectSkillsDir(worktree: string): string {
  return path.join(getProjectAgentsDir(worktree), 'skills');
}

/** The project review prompts of a repository: <worktree>/.agents/10x-chat/review/prompts */
export function getProjectReviewPromptsDir(worktree: string): string {
  return path.join(getProjectAgentsDir(worktree), '10x-chat', 'review', 'prompts');
}

/** The project review profiles of a repository: <worktree>/.agents/10x-chat/review/profiles */
export function getProjectReviewProfilesDir(worktree: string): string {
  return path.join(getProjectAgentsDir(worktree), '10x-chat', 'review', 'profiles');
}

/** Workflow directory of a run: ~/.10x-chat/workflows/<id> */
export function getWorkflowDir(workflowId: string): string {
  assertStoreId(workflowId, 'Workflow id');
  return path.join(getWorkflowsDir(), workflowId);
}

/**
 * The identifier of a run — a single name, not a path.
 *
 * The identifier names the directory of the run under the reviews root. A
 * name that carries a separator or a `..` would write the run outside of
 * that root, so it is refused the way a name of a profile is refused.
 */
function assertReviewId(runId: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(runId) || runId === '.' || runId === '..') {
    throw new Error('Review id must contain only letters, numbers, dots, dashes, or underscores');
  }
}

/** The identifier of a store of the app — a single name, not a path. */
function assertStoreId(id: string, what: string): void {
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') {
    throw new Error(`${what} must contain only letters, numbers, dots, dashes, or underscores`);
  }
}

/** Review directory of a run: ~/.10x-chat/reviews/<id> */
export function getReviewDir(runId: string): string {
  assertReviewId(runId);
  return path.join(getReviewsDir(), runId);
}

/** Session directory for a specific session: ~/.10x-chat/sessions/<id> */
export function getSessionDir(sessionId: string): string {
  return path.join(getSessionsDir(), sessionId);
}

/** Config file path: ~/.10x-chat/config.json */
export function getConfigPath(): string {
  return path.join(getAppDir(), 'config.json');
}

/** Secrets file path: ~/.10x-chat/secrets.json */
export function getSecretsPath(): string {
  return path.join(getAppDir(), 'secrets.json');
}
