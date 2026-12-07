import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * The worktrees of a workflow — the service of the Git of the checkout.
 *
 * The worktree of a workflow is a worktree of Git and nothing else: the
 * runtime of the agent works in a directory, and the git of the repository is
 * what owns it. There is no registry of worktrees beside the git — a
 * worktree that the git does not know is not a worktree of the workflow.
 */

/** One worktree of a repository, as the git of it names it. */
export interface GitWorktree {
  /** The path of the checkout. */
  readonly path: string;
  /** The branch of the worktree — empty when it is detached. */
  readonly branch: string;
  /** The commit the worktree is at. */
  readonly head: string;
}

/** The worktrees of a repository — the narrow seam of the workflow. */
export interface WorkflowWorktrees {
  /** The worktrees of the repository of a checkout — the main one is the first. */
  list(repoPath: string): Promise<GitWorktree[]>;
  /** Create a worktree on a branch, from a ref. */
  create(
    repoPath: string,
    options: { path: string; branch: string; baseRef: string },
  ): Promise<void>;
  /** Remove a worktree of the repository. */
  remove(repoPath: string, worktreePath: string): Promise<void>;
}

/** Run git and return what it says. */
function git(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      { cwd, maxBuffer: 32 * 1024 * 1024, timeout: 60_000, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => {
        if (error) {
          const reason = String(stderr).trim() || error.message;
          reject(new Error(`git ${args.join(' ')} failed: ${reason}`));
          return;
        }
        resolve(String(stdout).trim());
      },
    );
  });
}

/** The worktrees of the git, as the porcelain listing names them. */
function parseWorktrees(listing: string): GitWorktree[] {
  const worktrees: GitWorktree[] = [];
  let current: { path: string; branch: string; head: string } | undefined;
  for (const line of listing.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) worktrees.push(current);
      current = { path: line.slice('worktree '.length).trim(), branch: '', head: '' };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim();
    else if (line.startsWith('branch ')) {
      current.branch = line
        .slice('branch '.length)
        .trim()
        .replace(/^refs\/heads\//, '');
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

/** The worktrees of the real git. */
export const nodeWorkflowWorktrees: WorkflowWorktrees = {
  async list(repoPath) {
    return parseWorktrees(await git(['worktree', 'list', '--porcelain'], repoPath));
  },

  async create(repoPath, options) {
    const exists = await git(
      ['rev-parse', '--verify', '--quiet', `refs/heads/${options.branch}`],
      repoPath,
    ).catch(() => '');
    // A branch that is already there is checked out, and a branch that is
    // not there is created from the ref of the workflow. The commit of the
    // worktree is checked by the workflow — the answer of the git is not the
    // proof of the worktree.
    const args =
      exists === ''
        ? ['worktree', 'add', '--quiet', '-b', options.branch, options.path, options.baseRef]
        : ['worktree', 'add', '--quiet', options.path, options.branch];
    await git(args, repoPath);
  },

  async remove(repoPath, worktreePath) {
    await git(['worktree', 'remove', '--force', worktreePath], repoPath);
  },
};

/**
 * The environment variable that names the root of the worktrees.
 *
 * The root is the one place where the worktrees of the workflows live, and
 * the host may name another one: a machine that keeps them on a volume of
 * its own says so here.
 */
export const WORKSPACE_ENV = 'TEN_X_CHAT_WORKSPACE';

/**
 * The root of the worktrees of the workflows.
 *
 * It is OUTSIDE of the home of the developer: the agent of the workflow
 * works in the worktree, and the account of the agent must never reach the
 * home of the developer — the keys, the tokens and the history of the shell
 * are there. On Linux the root is under /var/tmp, which is outside of the
 * home of everybody; elsewhere it is the temporary directory of the host.
 */
export function workspaceRoot(): string {
  const named = process.env[WORKSPACE_ENV]?.trim();
  if (named) return path.resolve(named);
  if (process.platform === 'linux') return '/var/tmp/10x-chat/worktrees';
  return path.join(os.tmpdir(), '10x-chat-worktrees');
}

/**
 * The root of the worktrees, ready to hold them.
 *
 * The root is private and it belongs to the developer who runs the CLI: a
 * root that another user owns would let them read the worktrees — and the
 * changes of the Issues of the developer are in them.
 */
export async function ensureWorkspaceRoot(): Promise<string> {
  const root = workspaceRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`the root of the worktrees is not a directory of yours: ${root}`);
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const refusal = workspaceOwnerRefusal(root, info.uid, process.getuid());
    if (refusal) throw new Error(refusal);
  }
  // The mode of `mkdir` is the mode of a directory it CREATES: a root that is
  // already there keeps the rights it had. A root that is readable by the
  // others would let them read the worktrees — and the changes of the Issues
  // of the developer are in them — so the rights are brought back, and a root
  // that cannot be brought back is not used.
  await chmod(root, 0o700);
  const mode = (await lstat(root)).mode & 0o777;
  if (mode !== 0o700) {
    throw new Error(
      `the root of the worktrees is not private: ${root} — it is ${mode.toString(8)}, and the worktrees of the workflows are not readable by the others`,
    );
  }
  // The parent of the root is the way in: a parent that the others may write
  // (and that is not sticky) would let them put another directory in the place
  // of the root. A sticky parent — /tmp is one — only lets the owner of the
  // name replace it.
  const parent = await stat(path.dirname(root)).catch(() => undefined);
  if (parent && (parent.mode & 0o002) !== 0 && (parent.mode & 0o1000) === 0) {
    throw new Error(
      `the parent of the root of the worktrees may be written by the others: ${path.dirname(root)} — name another one with ${WORKSPACE_ENV}`,
    );
  }
  return root;
}

/**
 * The reason why the root of the worktrees may not be used — nothing when it may.
 *
 * The root holds the worktrees of the workflows: the changes of the Issues of
 * the developer are in them, and a root that belongs to another user would
 * let that user read them.
 */
export function workspaceOwnerRefusal(
  root: string,
  owner: number,
  uid: number,
): string | undefined {
  if (owner === uid) return undefined;
  return `the root of the worktrees belongs to another user: ${root} — name another one with ${WORKSPACE_ENV}`;
}

/**
 * The path of the worktree of a workflow.
 *
 * The name of the workflow is the name of the directory: the path of the
 * worktree IS the mark of its owner. A worktree of another workflow is
 * another directory, and a worktree that carries the name of a workflow of
 * this one is a worktree that somebody else made.
 */
export function worktreePathOf(workflowId: string, root = workspaceRoot()): string {
  return path.join(root, workflowId);
}

/**
 * The workflow that owns a worktree — the name of its directory.
 *
 * The empty string when the path is not under the root of the worktrees:
 * a worktree of somebody else is a worktree of nobody here.
 */
export function ownerOfPath(worktreePath: string, root = workspaceRoot()): string {
  const relative = path.relative(root, path.resolve(worktreePath));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return '';
  const parts = relative.split(path.sep);
  return parts.length === 1 ? parts[0] : '';
}
