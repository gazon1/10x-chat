import { execFile } from 'node:child_process';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * The residue of a checkout — what a removal of it would take with it.
 *
 * Three answers, and the third one is never the first one:
 *
 * - `clean` — the tree was read and it holds nothing the git does not know;
 * - `residue` — the tree holds something: a change that is not committed, a
 *   file that is not tracked or a file the git ignores;
 * - `unknown` — the tree could NOT be read. A doubt is never a clean tree.
 */
export type ResidueVerdict = 'clean' | 'residue' | 'unknown';

/**
 * A submodule of a checkout.
 *
 * The path is the path of the submodule under the checkout it was found in,
 * and the gitdir is the directory of the git of the submodule — the place
 * where the state of it lives. The gitdir is empty when the submodule is not
 * initialized: there is no git of it then.
 */
export interface SubmoduleRef {
  readonly path: string;
  readonly gitDir: string;
}

/** What an inspection of a checkout found. */
export interface ResidueReport {
  /** What the inspection found. */
  readonly verdict: ResidueVerdict;
  /** The entries of the residue — the porcelain lines of the status. */
  readonly entries: string[];
  /** Why the tree could not be read — the reason of an `unknown`. */
  readonly detail: string;
  /**
   * The submodules that are not initialized.
   *
   * A submodule that is not initialized holds nothing — its directory was
   * read and it is empty — but the state of the repository it names is not
   * the state of a checkout. A removal that does not know what a submodule
   * holds is a removal that does not know what it deletes.
   */
  readonly uninitialized: string[];
  /**
   * The submodules of the tree — the ones that are initialized, and the git
   * of each of them.
   *
   * A submodule is a repository of its own: the removal of the checkout that
   * holds it does not delete the files of it, and the git of the checkout
   * does not recurse into it. The files of a submodule are removed by the git
   * of the submodule, and the path of it is needed to find them.
   */
  readonly submodules: SubmoduleRef[];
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
 * The entries of `git status --porcelain -z`.
 *
 * The names are NUL separated: a name with a space, a quote or a newline in
 * it is a name and not a line of a text. A rename carries the name it had
 * before in the next field, and that field is a part of the entry, not an
 * entry of its own.
 */
function parseStatus(output: string): string[] {
  const fields = output.split('\0');
  const entries: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? '';
    if (field === '') continue;
    entries.push(field);
    const code = field.slice(0, 2);
    if (code.includes('R') || code.includes('C')) index += 1;
  }
  return entries;
}

/** The reason of a failure of the git. */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The submodules of a repository — the gitlinks of its index.
 *
 * A submodule is a directory the git knows as a link: the index holds it
 * with the mode of a link (`160000`), and the paths of `.gitmodules` name
 * the ones that are declared. Both are read: a submodule that is declared
 * and not linked is a directory that may hold files, and a submodule that is
 * linked and not declared is one all the same.
 */
async function submodulesOf(dir: string, root: string): Promise<string[]> {
  const found = new Set<string>();
  // The names are FULL: they are the names of the repository, and the
  // repository of a submodule is a repository of its own. A name that is
  // relative to the directory the git was asked in is a name of the parent
  // — and the parent of a submodule is the worktree that holds it, and the
  // walk would go round and round it.
  const staged = await git(['ls-files', '--stage', '--full-name', '-z'], dir, true);
  for (const record of staged.split('\0')) {
    if (record === '') continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const mode = record.slice(0, tab).split(' ')[0];
    if (mode !== '160000') continue;
    const name = record.slice(tab + 1);
    // A link of a submodule is a path UNDER the checkout that holds it: a
    // path that leaves it is not a path of this checkout, and a removal
    // that follows it would empty another repository.
    if (!isContained(root, name)) {
      throw new Error(
        `the submodule ${name} is linked outside of the checkout ${root} — the state of it is not known`,
      );
    }
    found.add(name);
  }
  for (const declared of await declaredSubmodulesOf(root)) found.add(declared);
  return [...found];
}

/**
 * The submodules that `.gitmodules` declares.
 *
 * The file is the declaration of the submodules of a repository. A file that
 * cannot be read is a doubt: the state of the tree cannot be verified.
 */
async function declaredSubmodulesOf(dir: string): Promise<string[]> {
  const file = path.join(dir, '.gitmodules');
  const text = await readFile(file, 'utf-8').catch((error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    throw new Error(`the submodules of ${dir} cannot be read: ${reasonOf(error)}`);
  });
  if (text === undefined) return [];
  const declared: string[] = [];
  for (const line of text.split('\n')) {
    const match = /^\s*path\s*=\s*(.+?)\s*$/.exec(line);
    if (!match?.[1]) continue;
    // `.gitmodules` is a file of the checkout, and the file can say
    // anything: a path that leaves the checkout names a directory of
    // somewhere else, and a removal that follows it would empty the
    // repository of somewhere else. The declaration is a doubt then — the
    // state of the checkout is not known, and `unknown` is never `clean`.
    if (!isContained(dir, match[1])) {
      throw new Error(
        `the submodule ${match[1]} is declared outside of the checkout ${dir} — the state of it is not known`,
      );
    }
    declared.push(match[1]);
  }
  return declared;
}

/**
 * Whether a relative path stays under a directory.
 *
 * A path of a submodule is a path UNDER the checkout that holds it: an
 * absolute path, a path with a `..` in it and a path that resolves outside
 * of the checkout name somewhere else, and the git of that somewhere else
 * is not the git of this checkout. The check is made on the RESOLVED path,
 * because `a/../../b` resolves outside of the checkout while it does not
 * begin with a `..`.
 */
function isContained(root: string, relative: string): boolean {
  if (relative === '') return false;
  if (path.isAbsolute(relative)) return false;
  const base = path.resolve(root);
  const resolved = path.resolve(base, relative);
  return resolved !== base && resolved.startsWith(base + path.sep);
}

/**
 * Whether a directory holds a file.
 *
 * The directory of a submodule that is not initialized is not a repository:
 * the git of the parent does not see what is in it — the status of the
 * parent does not name the files of a submodule — so the directory itself
 * is read.
 */
async function holdsFile(dir: string): Promise<boolean> {
  const names = await readdir(dir).catch((error: unknown) => {
    throw new Error(`the directory ${dir} cannot be read: ${reasonOf(error)}`);
  });
  for (const name of names) {
    // The `.git` of a submodule is the link to the repository of it, not a
    // file of the work of the developer.
    if (name === '.git') continue;
    const entry = path.join(dir, name);
    const info = await lstat(entry).catch((error: unknown) => {
      throw new Error(`the directory ${dir} cannot be read: ${reasonOf(error)}`);
    });
    if (info.isDirectory()) {
      if (await holdsFile(entry)) return true;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * The root of the repository of a directory.
 *
 * The root is the top level of the repository the directory belongs to: it
 * is the directory the git reads the paths against, and a submodule has a
 * root of its own. The empty string when the directory belongs to no
 * repository at all.
 */
async function toplevelOf(dir: string): Promise<string> {
  const top = await git(['rev-parse', '--show-toplevel'], dir).catch(() => '');
  return top === '' ? '' : path.resolve(top);
}

/**
 * Whether a directory is the root of a repository of its own.
 *
 * A directory inside a repository is NOT a repository: the git of the parent
 * answers for it, and the status of the parent does not name what is in it.
 * A submodule is a repository of its own — its root is the directory itself.
 */
async function isRepository(dir: string): Promise<boolean> {
  const top = await toplevelOf(dir);
  return top !== '' && top === path.resolve(dir);
}

/**
 * The directory of the git of a submodule.
 *
 * It is the place where the state of the submodule lives, and it does not
 * move with the worktree that holds it: the removal of a worktree empties a
 * submodule through the git of the submodule, and the path of that git is
 * what is needed to reach it.
 */
async function gitDirOf(dir: string): Promise<string> {
  return git(['rev-parse', '--absolute-git-dir'], dir).catch(() => '');
}

/** The state of one repository of the tree. */
interface Walked {
  readonly verdict: ResidueVerdict;
  readonly entries: string[];
  readonly detail: string;
  readonly uninitialized: string[];
  readonly submodules: SubmoduleRef[];
}

/**
 * Read the state of a directory of the tree.
 *
 * The status of the directory is read first: it names the changes that are
 * not committed, the files that are not tracked and the files the git
 * ignores. Then every submodule of it is read: the status of a parent does
 * NOT name what is inside a submodule — an ignored file of a submodule is
 * invisible to the parent, and `git rm -r` of the parent takes the directory
 * of the submodule with it.
 */
async function walk(
  dir: string,
  prefix: string,
  uninitialized: string[],
  submodules: SubmoduleRef[],
): Promise<Walked> {
  // The root of the repository of the directory: the names of the git are
  // the names of the repository, and a submodule is a repository of its own
  // with a root of its own.
  const root = await toplevelOf(dir);
  if (root === '') {
    return {
      verdict: 'unknown',
      entries: [],
      detail: `the state of ${prefix || dir} cannot be read — it is not a repository`,
      uninitialized,
      submodules,
    };
  }
  let status: string;
  try {
    status = await git(
      ['status', '--porcelain', '--ignored', '--untracked-files=all', '-z'],
      dir,
      true,
    );
  } catch (error) {
    return {
      verdict: 'unknown',
      entries: [],
      detail: `the state of ${prefix || dir} cannot be read: ${reasonOf(error)}`,
      uninitialized,
      submodules,
    };
  }
  const entries = parseStatus(status);
  if (entries.length > 0) {
    return {
      verdict: 'residue',
      entries: entries.map((entry) => withPrefix(entry, prefix)),
      detail: '',
      uninitialized,
      submodules,
    };
  }
  let paths: string[];
  try {
    paths = await submodulesOf(dir, root);
  } catch (error) {
    return {
      verdict: 'unknown',
      entries: [],
      detail: `the submodules of ${prefix || dir} cannot be read: ${reasonOf(error)}`,
      uninitialized,
      submodules,
    };
  }
  for (const submodule of paths) {
    const at = path.join(root, submodule);
    const name = `${prefix}${submodule}`;
    const info = await lstat(at).catch((error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return undefined;
      throw new Error(`the submodule ${name} cannot be read: ${reasonOf(error)}`);
    });
    // A submodule that is not there holds nothing — but it is not
    // initialized either, and the state of the repository it names is not
    // the state of a checkout. The removal does not remove what it cannot
    // account for.
    if (!info) {
      uninitialized.push(name);
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      return {
        verdict: 'unknown',
        entries: [],
        detail: `the submodule ${name} is not a directory that can be read — the state of it is not known`,
        uninitialized,
        submodules,
      };
    }
    if (await isRepository(at)) {
      submodules.push({ path: name, gitDir: await gitDirOf(at) });
      const inner = await walk(at, `${name}/`, uninitialized, submodules);
      if (inner.verdict !== 'clean') return inner;
      continue;
    }
    // The submodule is not initialized: its directory is not a repository.
    // The parent does not see what is in it, so the directory is read.
    let holds: boolean;
    try {
      holds = await holdsFile(at);
    } catch (error) {
      return {
        verdict: 'unknown',
        entries: [],
        detail: reasonOf(error),
        uninitialized,
        submodules,
      };
    }
    if (holds) {
      return {
        verdict: 'residue',
        entries: [`?? ${name}/`],
        detail: '',
        uninitialized,
        submodules,
      };
    }
    // The directory is there and it is empty: it holds nothing, but the
    // submodule is not initialized.
    uninitialized.push(name);
  }
  return { verdict: 'clean', entries: [], detail: '', uninitialized, submodules };
}

/**
 * The path of an entry of the status, under the path of the submodule it is
 * in.
 *
 * An entry of the porcelain status is the status of the file and its path:
 * `!! build/`. The path is the part after the status, and only that part
 * is under the submodule the entry was read in.
 */
function withPrefix(entry: string, prefix: string): string {
  if (prefix === '') return entry;
  return `${entry.slice(0, 3)}${prefix}${entry.slice(3)}`;
}

/**
 * The residue of a checkout — the state of the tree, the submodules
 * included.
 *
 * ONE inspection, used by every caller: the recovery of a workflow asks it
 * whether the turn of the agent left something behind, and the removal of a
 * worktree asks it whether the removal would take something away. The two
 * questions have one answer, and two implementations of it would answer
 * them differently one day.
 *
 * A doubt is never a clean tree: a state that could not be read is
 * `unknown`, and `unknown` is never `clean`.
 */
export async function inspectWorktreeResidue(dir: string): Promise<ResidueReport> {
  const uninitialized: string[] = [];
  const submodules: SubmoduleRef[] = [];
  const walked = await walk(dir, '', uninitialized, submodules);
  if (walked.verdict === 'unknown') {
    return {
      verdict: 'unknown',
      entries: walked.entries,
      detail: walked.detail,
      uninitialized,
      submodules,
    };
  }
  if (walked.verdict === 'residue') {
    return {
      verdict: 'residue',
      entries: walked.entries,
      detail: walked.entries.slice(0, 10).join('; '),
      uninitialized,
      submodules,
    };
  }
  return { verdict: 'clean', entries: [], detail: '', uninitialized, submodules };
}
