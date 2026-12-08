import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDirectory, privateDirectoryRefusal } from '../core/private-dir.js';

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
function git(args: string[], cwd: string, raw = false): Promise<string> {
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
        resolve(raw ? String(stdout) : String(stdout).trim());
      },
    );
  });
}

/**
 * The worktrees of the git, as the porcelain listing names them.
 *
 * The listing is NUL separated: the path of a worktree may hold a space, a
 * quote or a newline, and the git does not quote it. Every attribute of a
 * worktree is a field of its own, and an empty field ends a worktree — the
 * name of the path is never trimmed, because a space at its end is a part of
 * it.
 */
function parseWorktrees(listing: string): GitWorktree[] {
  const worktrees: GitWorktree[] = [];
  let current: { path: string; branch: string; head: string } | undefined;
  for (const field of listing.split('\0')) {
    if (field === '') {
      // The empty field is the end of a worktree.
      if (current) worktrees.push(current);
      current = undefined;
      continue;
    }
    const separator = field.indexOf(' ');
    if (separator < 0) continue;
    const key = field.slice(0, separator);
    const value = field.slice(separator + 1);
    if (key === 'worktree') {
      if (current) worktrees.push(current);
      current = { path: value, branch: '', head: '' };
      continue;
    }
    if (!current) continue;
    if (key === 'HEAD') current.head = value;
    else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
  }
  if (current) worktrees.push(current);
  return worktrees;
}

/**
 * The worktrees of a git that names them in lines.
 *
 * The NUL separated listing needs git 2.36. An older git names the paths in
 * lines, and a path with a newline in it cannot be read there — the listing of
 * such a git is read the old way.
 */
function parseWorktreeLines(listing: string): GitWorktree[] {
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
    // The NUL separated listing names the paths as they are: the path of a
    // worktree may hold a space, a quote or a newline.
    const listing = await git(['worktree', 'list', '--porcelain', '-z'], repoPath, true).catch(
      async (error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        // A git that does not know the option is a git of 2.35 and older: the
        // listing of it is read in lines.
        if (!reason.includes('unknown option')) throw error;
        return { lines: await git(['worktree', 'list', '--porcelain'], repoPath) };
      },
    );
    if (typeof listing === 'object') return parseWorktreeLines(listing.lines);
    return parseWorktrees(listing);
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
    // The removal of a worktree is the removal of a directory: everything
    // that is in it goes with it. The state of it is read HERE, in the
    // moment of the removal, and a worktree that holds something is not
    // removed: the files that the git ignores are not even named by the
    // status of the git, and the work of the developer is not thrown away.
    // A worktree whose directory is gone holds nothing: the removal only
    // cleans the registration of the git, and the git does it by itself.
    const present = await stat(worktreePath).then(
      (info) => info.isDirectory(),
      (error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return false;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `the state of the worktree ${worktreePath} cannot be read — it is not removed: ${reason}`,
        );
      },
    );
    const residue = present
      ? await git(
          ['status', '--porcelain', '--ignored', '--untracked-files=all'],
          worktreePath,
        ).catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(
            `the state of the worktree ${worktreePath} cannot be read — it is not removed: ${reason}`,
          );
        })
      : '';
    if (residue !== '') {
      const shown = residue.split('\n').slice(0, 10).join('; ');
      throw new Error(
        `the worktree ${worktreePath} holds something that a removal would take with it (${shown}) — it is not removed`,
      );
    }
    // The git refuses the removal of a worktree that holds modified or
    // untracked files: the force is NOT used, so a file that appeared after
    // the check above is not deleted with the directory. A refusal of the
    // git is the end of the removal: the worktree stays as it is.
    await git(['worktree', 'remove', worktreePath], repoPath).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `the worktree ${worktreePath} was not removed — the git refused it (${reason}). It is left as it is.`,
      );
    });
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
  await ensurePrivateDirectory(root, {
    label: 'root of the worktrees',
    hint: `name another one with ${WORKSPACE_ENV}`,
  });
  // The parent of the root is the way in: a parent that the others — or the
  // group of the developer — may write (and that is not sticky) would let
  // them put another directory in the place of the root. A sticky parent —
  // /tmp is one — only lets the owner of the name replace it.
  const parent = await stat(path.dirname(root)).catch(() => undefined);
  if (parent && (parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0) {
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
  return privateDirectoryRefusal(
    root,
    owner,
    uid,
    'root of the worktrees',
    `name another one with ${WORKSPACE_ENV}`,
  );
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
