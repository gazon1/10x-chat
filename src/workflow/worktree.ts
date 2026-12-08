import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdir, rename, rmdir, stat, unlink } from 'node:fs/promises';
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
/**
 * Whether a path is a directory.
 *
 * The path that is not there is not a directory: a worktree whose
 * directory is gone holds nothing, and a state that cannot be read is a
 * doubt.
 */
async function isDirectory(target: string): Promise<boolean> {
  return stat(target).then(
    (info) => info.isDirectory(),
    (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return false;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`the state of the worktree ${target} cannot be read: ${reason}`);
    },
  );
}

/**
 * What a removal of the worktree would take with it.
 *
 * The empty string when the worktree holds nothing that the git does not
 * know: the files that the git ignores are named here, and the status of
 * the git does not name them by itself.
 */
async function residueOf(worktreePath: string): Promise<string> {
  const status = await git(
    ['status', '--porcelain', '--ignored', '--untracked-files=all'],
    worktreePath,
  ).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `the state of the worktree ${worktreePath} cannot be read — it is not removed: ${reason}`,
    );
  });
  if (status === '') return '';
  return status.split('\n').slice(0, 10).join('; ');
}

/**
 * The name of the directory a worktree is moved aside to.
 *
 * The name is in the directory of the worktree itself: the move is a
 * rename, and a rename cannot cross a file system. The name is hidden and
 * carries a random tail — nothing else writes there, and nobody guesses
 * it.
 */
function quarantinePathOf(worktreePath: string): string {
  const tail = randomBytes(6).toString('hex');
  return path.join(
    path.dirname(worktreePath),
    `.quarantine-${path.basename(worktreePath)}-${tail}`,
  );
}

/**
 * The worktrees the developer locked.
 *
 * A locked worktree is a worktree that is kept on purpose: the git refuses
 * the removal of it, and the workflow refuses it too.
 */
async function isLocked(repoPath: string, worktreePath: string): Promise<boolean> {
  const listing = await git(['worktree', 'list', '--porcelain', '-z'], repoPath, true).catch(
    async (error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      // A git that does not know the option is a git of 2.35 and older: the
      // listing of it is read in lines.
      if (!reason.includes('unknown option')) throw error;
      return { lines: await git(['worktree', 'list', '--porcelain'], repoPath) };
    },
  );
  const locked =
    typeof listing === 'object' ? lockedPathsOfLines(listing.lines) : lockedPathsOf(listing);
  return locked.has(worktreePath);
}

/** The locked worktrees of the NUL separated listing. */
function lockedPathsOf(listing: string): Set<string> {
  const locked = new Set<string>();
  let current = '';
  for (const field of listing.split('\0')) {
    if (field === '') {
      current = '';
      continue;
    }
    if (field.startsWith('worktree ')) {
      current = field.slice('worktree '.length);
      continue;
    }
    // The field carries the reason of the lock, when there is one: the
    // name of it is the beginning of the field.
    if ((field === 'locked' || field.startsWith('locked ')) && current !== '') locked.add(current);
  }
  return locked;
}

/** The locked worktrees of the listing of a git that names them in lines. */
function lockedPathsOfLines(listing: string): Set<string> {
  const locked = new Set<string>();
  let current = '';
  for (const line of listing.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = line.slice('worktree '.length).trim();
      continue;
    }
    if ((line.trim() === 'locked' || line.startsWith('locked ')) && current !== '')
      locked.add(current);
  }
  return locked;
}

/**
 * Drop the registration of a worktree of the git.
 *
 * The directory of the worktree is gone, and the git removes the
 * registration of a worktree that is not there — it deletes nothing, and
 * the path is checked first, so a directory that appeared in its place is
 * never the target of a removal of the git.
 */
async function forgetWorktree(repoPath: string, worktreePath: string): Promise<void> {
  if (await isDirectory(worktreePath)) {
    throw new Error(
      `the worktree ${worktreePath} is there — the git does not forget a worktree that is on the disk`,
    );
  }
  await git(['worktree', 'remove', worktreePath], repoPath).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `the registration of the worktree ${worktreePath} was not dropped — the git refused it (${reason}). It is left as it is.`,
    );
  });
}

/**
 * Drop the registration of a worktree and say what happened.
 *
 * The registration is a record of the git: the directory of the worktree
 * is gone (or moved aside), and the record of it may be dropped by the git
 * itself. A git that refuses it is a doubt, and the doubt is told — the
 * files of the developer are kept either way.
 */
async function dropRegistration(repoPath: string, worktreePath: string): Promise<string> {
  try {
    await forgetWorktree(repoPath, worktreePath);
    return '';
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    return ` (the registration of the worktree is not dropped: ${reason})`;
  }
}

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
    // that is in it goes with it. The work of the developer is never thrown
    // away, and the git cannot be trusted to keep it: `git worktree remove`
    // deletes a worktree that holds files the git ignores — the `build/` of
    // a build, the `node_modules/` of a project — and it deletes them
    // without a force. The removal is therefore done here, and the only
    // thing it ever deletes is an EMPTY directory.
    //
    // A worktree whose directory is gone holds nothing: the removal only
    // cleans the registration of the git, and the git does it by itself.
    if (!(await isDirectory(worktreePath))) {
      await forgetWorktree(repoPath, worktreePath);
      return;
    }
    // The state of the worktree is read HERE, in the moment of the removal:
    // the changes that are not committed, the files that are not tracked and
    // the files that the git ignores are what the removal would take away.
    const residue = await residueOf(worktreePath);
    if (residue !== '') {
      throw new Error(
        `the worktree ${worktreePath} holds something that a removal would take with it (${residue}) — it is not removed`,
      );
    }
    // A locked worktree is a worktree the developer keeps: the git refuses
    // the removal of it, and so does the workflow.
    if (await isLocked(repoPath, worktreePath)) {
      throw new Error(
        `the worktree ${worktreePath} was not removed — the git refused it (it is locked). It is left as it is.`,
      );
    }
    // The worktree is moved aside BEFORE anything is deleted, and the move
    // is a rename: the whole directory goes with it, and everything that is
    // in it — including what appears in it while the removal runs — goes
    // with it too. Nothing is deleted by the move, and the name of the
    // quarantine is a name that nobody else writes.
    const quarantine = quarantinePathOf(worktreePath);
    await rename(worktreePath, quarantine);
    // The tracked files are recoverable from the commit: they go. The git
    // refuses to remove a file that was changed, and a change is the work
    // of the developer — it is not thrown away.
    const removed = await git(['rm', '-r', '--quiet', '--', '.'], quarantine).then(
      () => true,
      () => false,
    );
    // What is left in the quarantine is what the git does not know: the
    // files of the developer. They are never deleted, and they are the
    // reason the quarantine is kept. A directory that cannot be read is a
    // doubt, and a doubt keeps the quarantine too.
    const left = await readdir(quarantine).catch(() => undefined);
    const extra = left === undefined ? [] : left.filter((name) => name !== '.git');
    if (!removed || extra.length > 0 || left === undefined) {
      // The tracked files are put back, so the quarantine is a worktree
      // again: the git refused the removal of a file that was changed, so
      // the put-back throws away nothing of the developer.
      if (removed) {
        await git(['reset', '--hard', '--quiet'], quarantine).catch(() => undefined);
      }
      // The registration of the worktree is dropped: the branch of the
      // workflow is free, and the files of the developer stay where they
      // are — in the quarantine, whose path is in the message.
      const dropped = await dropRegistration(repoPath, worktreePath);
      await unlink(path.join(quarantine, '.git')).catch(() => undefined);
      const kept = !removed
        ? 'the change of a tracked file'
        : left === undefined
          ? 'what is in it could not be read'
          : `what is in it (${extra.join(', ')})`;
      throw new Error(
        `the worktree ${worktreePath} was not removed — it was moved aside to ${quarantine}, and ${kept} is kept there${dropped}`,
      );
    }
    // The quarantine is empty now but for the pointer of the git. The
    // pointer is moved out of the way and the EMPTY directory goes — the
    // only thing this removal ever deletes. A directory that is not empty
    // is not removed at all: what appeared in it while the removal ran is
    // kept, and the pointer is put back.
    const pointer = path.join(quarantine, '.git');
    const aside = `${quarantine}.git`;
    await rename(pointer, aside);
    try {
      await rmdir(quarantine);
    } catch {
      await rename(aside, pointer).catch(() => undefined);
      const dropped = await dropRegistration(repoPath, worktreePath);
      throw new Error(
        `the worktree ${worktreePath} was not removed — it was moved aside to ${quarantine}, and what appeared in it is kept there${dropped}`,
      );
    }
    await unlink(aside).catch(() => undefined);
    // The directory is gone: the git has nothing to remove but its own
    // record of the worktree.
    await forgetWorktree(repoPath, worktreePath);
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
