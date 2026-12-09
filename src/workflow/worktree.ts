import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, readdir, readFile, realpath, rename, rmdir, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensurePrivateDirectory, privateDirectoryRefusal } from '../core/private-dir.js';
import { inspectWorktreeResidue, type SubmoduleRef } from './residue.js';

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
      // The path is the rest of the line as it is: a space at the end of
      // a path belongs to the path, and the git does not quote it. A path
      // with a newline in it cannot be read in lines at all — the NUL
      // separated listing is the one that names it.
      current = { path: line.slice('worktree '.length), branch: '', head: '' };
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
 * What a path is — read WITHOUT following a symbolic link.
 *
 * The link is not the directory it names: a path that is a link is refused
 * by everything that removes a worktree, because the git commands that run
 * in a path that is a link run in the directory the link names — the
 * checkout of the developer, perhaps. The path that is not there is not a
 * directory: a worktree whose directory is gone holds nothing, and a state
 * that cannot be read is a doubt.
 */
async function kindOf(
  target: string,
): Promise<'missing' | 'directory' | 'symbolic-link' | 'other'> {
  const info = await lstat(target).catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`the state of the worktree ${target} cannot be read: ${reason}`);
  });
  if (!info) return 'missing';
  if (info.isSymbolicLink()) return 'symbolic-link';
  if (info.isDirectory()) return 'directory';
  return 'other';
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
      // The path is the rest of the line as it is: a space at the end of a
      // path belongs to the path, and the git does not quote it.
      current = line.slice('worktree '.length);
      continue;
    }
    // The field carries the reason of the lock, when there is one.
    if ((line === 'locked' || line.startsWith('locked ')) && current !== '') locked.add(current);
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
  if ((await kindOf(worktreePath)) !== 'missing') {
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
  // The git confirmed it — the worktree is not listed any more. A git that
  // holds it still is a doubt, and a doubt is not a removal.
  const listed = await listWorktrees(repoPath);
  if (listed.some((entry) => samePath(entry.path, worktreePath))) {
    throw new Error(
      `the registration of the worktree ${worktreePath} was not dropped — the git still holds it`,
    );
  }
}

/**
 * Whether the pointer of the git in a directory is the pointer of a worktree
 * of THIS repository.
 *
 * The pointer of a worktree is a FILE that names the record of the git, and
 * the record of a worktree lives in the admin directory of the repository:
 * `<the common git dir>/worktrees/<the name>`. A directory that holds
 * another pointer — or the checkout of the developer itself, whose `.git`
 * is a directory and not a file — is not a worktree of this repository, and
 * the git commands of a removal must not run in it.
 */
async function pointerNamesRepository(repoPath: string, dirPath: string): Promise<boolean> {
  const pointer = path.join(dirPath, '.git');
  const info = await lstat(pointer).catch(() => undefined);
  if (!info || !info.isFile()) return false;
  const text = await readFile(pointer, 'utf-8').catch(() => undefined);
  if (text === undefined) return false;
  const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!match) return false;
  const common = await git(['rev-parse', '--git-common-dir'], repoPath).catch(() => '');
  if (common === '') return false;
  const admin = path.resolve(repoPath, common, 'worktrees');
  const named = path.resolve(dirPath, match[1]);
  return named === admin || named.startsWith(admin + path.sep);
}

/**
 * Keep the quarantine of a worktree that is not removed.
 *
 * The registration of the worktree is dropped FIRST: the pointer of the git
 * is a link to a record of the git, and it is a link only while the git
 * holds the record. A git that refuses to drop the registration keeps the
 * pointer and the quarantine — the state of it can be repaired by hand
 * (`git worktree repair`).
 */
async function keepQuarantine(
  repoPath: string,
  worktreePath: string,
  quarantine: string,
): Promise<string> {
  try {
    await forgetWorktree(repoPath, worktreePath);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    return `; the registration of the worktree is not dropped: ${reason} — the pointer of the git and the files are kept in ${quarantine}`;
  }
  await unlink(path.join(quarantine, '.git')).catch(() => undefined);
  return '';
}

/** Whether two paths are the same checkout. */
function samePath(left: string, right: string): boolean {
  return path.resolve(left) === path.resolve(right);
}

/**
 * The tracked files of a checkout — and whether the git could say.
 *
 * The answer of the git is either the list of the tracked files or a
 * failure, and the two are NOT the same thing: a git that cannot read its
 * own index — a gitdir that is broken, a directory that cannot be read, a
 * right that is missing — does not say that the checkout holds no tracked
 * file. A removal that reads a failure as an empty list removes the files it
 * cannot see, and the state of the repository is not known then: `unknown`
 * is never `clean`.
 */
async function trackedFilesOf(
  args: string[],
  cwd: string,
): Promise<{ ok: true; files: string } | { ok: false; reason: string }> {
  return git(args, cwd).then(
    (files) => ({ ok: true as const, files }),
    (error: unknown) => ({
      ok: false as const,
      reason: error instanceof Error ? error.message : String(error),
    }),
  );
}

/**
 * Empty the submodules of a worktree that was moved aside.
 *
 * A submodule is a repository of its own: the git of the worktree removes
 * the LINK of a submodule and takes the directory of it with it — the files
 * that the git of the submodule does not know go with it. The files of a
 * submodule are recoverable from the commit of the submodule, and they are
 * removed by the git of the submodule: the removal runs with the directory
 * of THAT git and with the worktree of the submodule, because the worktree
 * was moved and the git of the submodule still points at the old path.
 *
 * The deepest submodule goes first: a submodule of a submodule is emptied
 * before the submodule that holds it.
 *
 * The empty string when every submodule is empty, the reason of the refusal
 * when one of them is not.
 */
/**
 * The directory of a submodule, if it is a real directory inside the quarantine.
 *
 * The lexical check of a path is not enough: a path that goes through a link
 * is a path of somewhere else, and the git of that somewhere else is not the
 * git of the worktree that was moved aside. The directory is checked with
 * `lstat` (a link is not a directory there) and its resolved path is compared
 * with the resolved path of the quarantine.
 *
 * The check is made every time the directory is used — before the state of
 * the submodule is read, before its files are removed and before the pointer
 * of its git is unlinked: a directory that is replaced by a link in the
 * window between two of them is a directory of somewhere else, and the
 * removal does not empty a repository that the workflow never touched.
 */
async function submoduleDirectoryOf(
  quarantine: string,
  relative: string,
): Promise<{ ok: true; at: string } | { ok: false; reason: string }> {
  const base = path.resolve(quarantine);
  const at = path.join(quarantine, relative);
  const resolved = path.resolve(at);
  if (!resolved.startsWith(base + path.sep)) {
    return {
      ok: false,
      reason: `the submodule ${relative} is outside of the worktree that was moved aside`,
    };
  }
  const info = await lstat(at).catch(() => undefined);
  if (!info) {
    return { ok: false, reason: `the submodule ${relative} is gone` };
  }
  if (info.isSymbolicLink()) {
    return { ok: false, reason: `the submodule ${relative} is a link, not a directory` };
  }
  if (!info.isDirectory()) {
    return { ok: false, reason: `the submodule ${relative} is not a directory` };
  }
  const resolvedBase = await realpath(quarantine).catch(() => undefined);
  const resolvedAt = await realpath(at).catch(() => undefined);
  if (!resolvedBase || !resolvedAt) {
    return {
      ok: false,
      reason: `the directory of the submodule ${relative} could not be resolved`,
    };
  }
  if (!resolvedAt.startsWith(path.resolve(resolvedBase) + path.sep)) {
    return {
      ok: false,
      reason: `the submodule ${relative} is outside of the worktree that was moved aside`,
    };
  }
  return { ok: true, at };
}

async function emptySubmodules(
  quarantine: string,
  submodules: SubmoduleRef[],
): Promise<{ ok: true } | { ok: false; reason: string; whole: boolean }> {
  const ordered = [...submodules].sort((left, right) => right.path.length - left.path.length);
  // The state of every submodule is read FIRST, and nothing is removed
  // before it is known: a git that cannot say what is tracked in its
  // submodule is a git whose state is not known, and the pointer of that
  // submodule is NOT removed on the word of a git that could not answer.
  // The quarantine is untouched then — it is whole, and the worktree can be
  // put back by hand.
  const tracked: string[] = [];
  for (const submodule of ordered) {
    // The path of a submodule is a path UNDER the quarantine: a path that
    // leaves it names a directory of somewhere else, and the git of that
    // somewhere else would empty a repository that the workflow never
    // touched. The check is made here as well as in the inspection — the
    // removal of a submodule is a removal of files, and it is made only on
    // a path that is inside the worktree that was moved aside.
    const directory = await submoduleDirectoryOf(quarantine, submodule.path);
    if (!directory.ok) {
      return {
        ok: false,
        whole: true,
        reason: directory.reason,
      };
    }
    const listed = await trackedFilesOf(
      ['--git-dir', submodule.gitDir, '--work-tree', directory.at, 'ls-files'],
      quarantine,
    );
    if (!listed.ok) {
      return {
        ok: false,
        whole: true,
        reason: `the tracked files of the submodule ${submodule.path} could not be read — ${listed.reason}`,
      };
    }
    tracked.push(listed.files);
  }
  for (const [index, submodule] of ordered.entries()) {
    // The directory is checked AGAIN, right before it is used: it was a
    // directory of the worktree that was moved aside when the state of it was
    // read, and it is checked again here because the removal of files is a
    // removal of files of SOMEWHERE ELSE when the directory is a link now.
    const directory = await submoduleDirectoryOf(quarantine, submodule.path);
    if (!directory.ok) {
      return { ok: false, whole: true, reason: directory.reason };
    }
    const at = directory.at;
    // The tracked files of the submodule go: they are recoverable from the
    // commit of the submodule. The git refuses to remove a tracked file that
    // was changed — and it removes nothing at all then.
    // A submodule without tracked files has nothing to remove, and the git
    // refuses the removal of nothing.
    const files = tracked[index] ?? '';
    if (files !== '') {
      const removed = await git(
        ['--git-dir', submodule.gitDir, '--work-tree', at, 'rm', '-r', '--quiet', '--', '.'],
        quarantine,
      ).then(
        () => true,
        () => false,
      );
      if (!removed) {
        return {
          ok: false,
          whole: false,
          reason: `the tracked files of the submodule ${submodule.path} could not be removed`,
        };
      }
    }
    // The pointer of the git of the submodule goes with them, and it goes
    // only out of a directory that is still the directory of the submodule:
    // a link in the place of the directory would make the unlink reach a file
    // of somewhere else.
    const again = await submoduleDirectoryOf(quarantine, submodule.path);
    if (!again.ok) {
      return { ok: false, whole: true, reason: again.reason };
    }
    // The pointer of the git of the submodule goes with them: the directory
    // of the submodule has to be empty for the quarantine to go, and the
    // pointer is not a file of the developer.
    await unlink(path.join(at, '.git')).catch(() => undefined);
    const left = await readdir(at).catch(() => undefined);
    if (left === undefined || left.length > 0) {
      return {
        ok: false,
        whole: false,
        reason: `the submodule ${submodule.path} still holds something that a removal would take with it`,
      };
    }
  }
  return { ok: true };
}

/**
 * Remove the empty directories of a directory and name what is left.
 *
 * Only an EMPTY directory is removed: `rmdir` refuses a directory that holds
 * something, and the refusal is the answer. The files are never removed —
 * the removal of a worktree deletes empty directories and nothing else.
 *
 * The names of what is left — the files and the directories that hold them.
 * `undefined` when the directory cannot be read at all.
 */
async function removeEmptyDirectories(dir: string): Promise<string[] | undefined> {
  const names = await readdir(dir).catch(() => undefined);
  if (names === undefined) return undefined;
  const left: string[] = [];
  for (const name of names) {
    // The pointer of the git is not a directory: it is moved aside at the
    // end of the removal, and it is not a file of the developer.
    if (name === '.git') continue;
    const at = path.join(dir, name);
    const info = await lstat(at).catch(() => undefined);
    if (!info) continue;
    if (!info.isDirectory()) {
      left.push(name);
      continue;
    }
    const inner = await removeEmptyDirectories(at);
    if (inner === undefined || inner.length > 0) {
      left.push(name);
      continue;
    }
    await rmdir(at).catch(() => undefined);
    if (await lstat(at).catch(() => undefined)) left.push(name);
  }
  return left;
}

/**
 * The worktrees of the repository — the listing, read as names.
 *
 * The NUL separated listing names the paths as they are: a path of a
 * worktree may hold a space, a quote or a newline. A git that does not know
 * the option is a git of 2.35 and older: the listing of it is read in lines,
 * and a path with a newline in it cannot be read there.
 */
async function listWorktrees(repoPath: string): Promise<GitWorktree[]> {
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
}

export const nodeWorkflowWorktrees: WorkflowWorktrees = {
  async list(repoPath) {
    return listWorktrees(repoPath);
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
    // The path of the worktree is resolved ONCE: the files of the disk are
    // read against the working directory of the process, and the git reads
    // its arguments against the repository — a relative path means two
    // different places to the two of them.
    const target = path.resolve(worktreePath);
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
    // A path that is a LINK is not a worktree: the git commands of the
    // removal would run in the directory the link names, and the checkout of
    // the developer is a directory like any other.
    const kind = await kindOf(target);
    if (kind === 'missing') {
      await forgetWorktree(repoPath, target);
      return;
    }
    if (kind === 'symbolic-link') {
      throw new Error(
        `the path ${target} is a symbolic link — it is not a worktree that may be removed.`,
      );
    }
    if (kind !== 'directory') {
      throw new Error(`the path ${target} is not a directory — it is not removed.`);
    }
    // The path must be a worktree of THIS repository: the checkout of the
    // repository is the first entry of the listing, and it is not a worktree
    // that may be removed — it is the repository itself. A checkout of
    // another repository is not in the listing at all, and the removal of it
    // would take the files of another repository with it.
    const listed = await listWorktrees(repoPath);
    const main = listed[0];
    if (main && samePath(main.path, target)) {
      throw new Error(
        `the path ${target} is the checkout of the repository — it is not a worktree that may be removed.`,
      );
    }
    if (!listed.some((entry) => samePath(entry.path, target))) {
      throw new Error(
        `the path ${target} is not a worktree of the repository ${repoPath} — it is not removed.`,
      );
    }
    // The state of the worktree is read HERE, in the moment of the removal:
    // the changes that are not committed, the files that are not tracked and
    // the files that the git ignores are what the removal would take away.
    // The submodules are read with it: the status of a parent does not name
    // what is inside a submodule, and the removal of the parent takes the
    // directory of the submodule with it.
    const residue = await inspectWorktreeResidue(target);
    if (residue.verdict === 'residue') {
      throw new Error(
        `the worktree ${target} holds something that a removal would take with it (${residue.detail}) — it is not removed`,
      );
    }
    if (residue.verdict === 'unknown') {
      throw new Error(
        `the worktree ${target} was not removed — ${residue.detail}. The state of it is not known, and a removal that does not know what it deletes deletes it anyway.`,
      );
    }
    if (residue.uninitialized.length > 0) {
      throw new Error(
        `the worktree ${target} was not removed — the submodule ${residue.uninitialized.join(', ')} is not initialized, and the state of it is not the state of a checkout. Initialize it (git submodule update --init --recursive) or remove the worktree by hand.`,
      );
    }
    // A locked worktree is a worktree the developer keeps: the git refuses
    // the removal of it, and so does the workflow.
    if (await isLocked(repoPath, target)) {
      throw new Error(
        `the worktree ${target} was not removed — the git refused it (it is locked). It is left as it is.`,
      );
    }
    // The worktree is moved aside BEFORE anything is deleted, and the move
    // is a rename: the whole directory goes with it, and everything that is
    // in it — including what appears in it while the removal runs — goes
    // with it too. Nothing is deleted by the move, and the name of the
    // quarantine is a name that nobody else writes.
    const quarantine = quarantinePathOf(target);
    // The identity of the worktree is read BEFORE the move: the move is a
    // rename, and a rename keeps the inode of the directory. The identity of
    // the quarantine is read AFTER it — a path that was replaced by a link in
    // the window between the check and the move carries another inode, and
    // the git commands must not run in it.
    const before = await lstat(target);
    await rename(target, quarantine);
    const moved = await kindOf(quarantine);
    const after = moved === 'directory' ? await lstat(quarantine) : undefined;
    if (moved !== 'directory' || after?.dev !== before.dev || after?.ino !== before.ino) {
      throw new Error(
        `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and it is not the directory that was checked. It is kept there, and the registration of it is kept too.`,
      );
    }
    // The pointer of the git must be the pointer of a worktree of THIS
    // repository: a directory that carries the pointer of another one is
    // not a worktree of this repository, and the git commands of the removal
    // must not run in it.
    if (!(await pointerNamesRepository(repoPath, quarantine))) {
      throw new Error(
        `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and it does not carry the pointer of a worktree of ${repoPath}. It is kept there, and the registration of it is kept too.`,
      );
    }
    // The tracked files of the worktree are read BEFORE anything is removed:
    // a git that cannot say what is tracked in the worktree is a git whose
    // state is not known, and nothing is removed on the word of a git that
    // could not answer. The quarantine is whole then — the registration of
    // the worktree and the pointer of the git stay where they are, and the
    // worktree can be put back by hand.
    const tracked = await trackedFilesOf(['ls-files'], quarantine);
    if (!tracked.ok) {
      throw new Error(
        `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and the tracked files of it could not be read — ${tracked.reason}. It is kept there, and the registration of it is kept too.`,
      );
    }
    // The submodules of the worktree are emptied HERE, in the quarantine: a
    // submodule is a repository of its own, and the git of the worktree does
    // not delete the files of it — `git rm` of the parent removes the LINK
    // of the submodule and takes the directory with it. The files of a
    // submodule are recoverable from the commit of the submodule, and they
    // are removed by the git of the submodule, which is reached through the
    // directory of ITS git — the one that does not move with the worktree.
    //
    // The state of every submodule was read before the move: what is in it
    // now is what it held then, and a file that appeared in it in between is
    // a file the removal does not delete — the directory of the submodule has
    // to be EMPTY for the quarantine to go.
    const emptied = await emptySubmodules(quarantine, residue.submodules);
    if (!emptied.ok) {
      if (emptied.whole) {
        // Nothing was removed: the quarantine is whole, and so is the
        // registration of the worktree. The state of the git is not known,
        // and a removal that does not know what it deletes deletes it
        // anyway — the worktree can be put back by hand, and the removal can
        // be tried again when the git can answer.
        throw new Error(
          `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and ${emptied.reason} — it is kept there, and the registration of it is kept too.`,
        );
      }
      const kept = await keepQuarantine(repoPath, target, quarantine);
      throw new Error(
        `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and ${emptied.reason} — it is kept there${kept}`,
      );
    }
    // The state is read AGAIN, in the quarantine: what appeared in the
    // window between the check and the move is here now, and it is the work
    // of the developer.
    const appeared = await inspectWorktreeResidue(quarantine);
    if (appeared.verdict === 'residue') {
      const kept = await keepQuarantine(repoPath, target, quarantine);
      throw new Error(
        `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and what is in it (${appeared.detail}) is kept there${kept}`,
      );
    }
    if (appeared.verdict === 'unknown') {
      const kept = await keepQuarantine(repoPath, target, quarantine);
      throw new Error(
        `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and what is in it cannot be read (${appeared.detail}) — it is kept there${kept}`,
      );
    }
    // The quarantine holds the tracked files and nothing else: they are
    // recoverable from the commit, so they go. The git refuses to remove a
    // tracked file that was changed — and it removes nothing at all then, so
    // the quarantine keeps the work of the developer whole. NOTHING is put
    // back: a `reset --hard` would overwrite a file that appeared while the
    // removal ran, and the work of the developer is not worth that.
    //
    // A worktree without a tracked file has nothing to remove, and the git
    // refuses the removal of nothing: the list of the tracked files is read
    // first.
    if (tracked.files !== '') {
      const removed = await git(['rm', '-r', '--quiet', '--', '.'], quarantine).then(
        () => true,
        () => false,
      );
      if (!removed) {
        const kept = await keepQuarantine(repoPath, target, quarantine);
        throw new Error(
          `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and the change of a tracked file is kept there${kept}`,
        );
      }
    }
    // Nothing is left but the pointer of the git. The directories that are
    // EMPTY go with it: `rmdir` removes an empty directory and nothing else,
    // and a directory that holds something stays — the file in it is the work
    // of the developer, and the removal does not delete it.
    const extra = await removeEmptyDirectories(quarantine);
    if (extra === undefined || extra.length > 0) {
      const kept = await keepQuarantine(repoPath, target, quarantine);
      throw new Error(
        `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and what appeared in it is kept there${kept}`,
      );
    }
    // The registration of the worktree is dropped BEFORE the pointer of the
    // git is unlinked: the pointer is a link to a record of the git, and it
    // is a link only while the git holds the record. A git that refuses to
    // drop the registration leaves the pointer and the quarantine alone, and
    // the state of it can be repaired by hand.
    try {
      await forgetWorktree(repoPath, target);
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${reason} — the files and the pointer of the git are kept in ${quarantine}`);
    }
    const pointer = path.join(quarantine, '.git');
    const aside = `${quarantine}.git`;
    await rename(pointer, aside);
    try {
      await rmdir(quarantine);
    } catch {
      // Something appeared in the quarantine while the removal ran: the
      // quarantine is kept WHOLE — the pointer of the git goes back into it,
      // so the state of it can be inspected and repaired by hand.
      await rename(aside, pointer).catch(() => undefined);
      throw new Error(
        `the worktree ${target} was not removed — it was moved aside to ${quarantine}, and what appeared in it is kept there`,
      );
    }
    await unlink(aside).catch(() => undefined);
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
  //
  // The OWNER of the parent may replace the root whatever the rights of the
  // parent are — the sticky bit does not stop the owner of the directory
  // from removing the name of another one: only the owner of the name, the
  // owner of the directory and the superuser may do it. The parent must
  // therefore belong to the developer or to root, and root can do anything
  // anyway.
  const parent = await stat(path.dirname(root)).catch(() => undefined);
  const uid = process.platform === 'win32' ? undefined : process.getuid?.();
  const refusal = parent ? workspaceParentRefusal(parent, uid) : undefined;
  if (refusal) {
    throw new Error(
      `the parent of the root of the worktrees ${refusal}: ${path.dirname(root)} — name another one with ${WORKSPACE_ENV}`,
    );
  }
  return root;
}

/**
 * The reason why the parent of the root of the worktrees may not be used —
 * nothing when it may.
 *
 * The parent is the way in: the others may put another directory in the
 * place of the root when they may write it, and the OWNER of the parent may
 * replace the root whatever the rights of it are. A parent that belongs to
 * neither the developer nor root is a parent that another user owns.
 */
export function workspaceParentRefusal(
  parent: { mode: number; uid: number },
  uid: number | undefined,
): string | undefined {
  // The sticky bit stops the others from replacing the root: only the owner
  // of the name, the owner of the parent and the superuser may do it.
  const sticky = (parent.mode & 0o1000) !== 0;
  // The owner of the parent is the first question: the owner of a
  // directory may replace the name of another one whatever the rights of
  // the directory are — the sticky bit does not stop the owner.
  if (uid !== undefined && parent.uid !== uid && parent.uid !== 0) {
    return 'belongs to another user';
  }
  if (!sticky && (parent.mode & 0o022) !== 0) return 'may be written by the others';
  return undefined;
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
