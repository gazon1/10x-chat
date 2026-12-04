/**
 * The lifecycle of the editable definitions of a review.
 *
 * The packaged YAML is the default of the application and the source of every
 * reset. The home of the application holds the editable copies: `init`
 * materializes the packaged definitions there, and `reset` restores one of
 * them from the package.
 *
 * Two rules hold every write:
 *
 * - **nothing is overwritten by accident** — `init` never replaces a file that
 *   is already there, and `reset` only replaces the file of the id it was
 *   asked about.
 * - **nothing is written in place** — a definition is written beside its final
 *   name and moved onto it, so a reader never sees half a file. The file is
 *   private (`0600`) and its directory is private (`0700`) from the start.
 */

import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { isMissing } from '../core/trusted-files.js';
import { getAppDir, getReviewProfilesDir, getReviewPromptsDir } from '../paths.js';
import { packagedDefinitions, type ReviewDefinitionKind } from './catalog.js';
import { supersededPromptOf } from './superseded.js';

/** What a materialization did. */
export interface MaterializeResult {
  /** The files that were written. */
  readonly written: readonly string[];
  /** The files that were already there and were left alone. */
  readonly kept: readonly string[];
  /**
   * The copies of a built-in definition that a previous version wrote and that
   * were replaced by the packaged bytes.
   *
   * They are apart from the written files: a file that was there was kept —
   * which is the rule of the command — and it was kept because nobody edited
   * it, not because the user had a say in it. The reader is told which ones
   * they were, because those are the files the format change moved.
   */
  readonly upgraded: readonly string[];
}

/** The directory of the definitions of a kind in the home of the application. */
function definitionDir(kind: ReviewDefinitionKind, home: string): string {
  return kind === 'prompts' ? getReviewPromptsDir(home) : getReviewProfilesDir(home);
}

/**
 * The home of the application, created if it is not there.
 *
 * The home may be reached through a link: a user may keep the data of the
 * application anywhere, and the link is the way they say so. The definitions
 * follow the link, and the home that is resolved is the root of them.
 */
function ensureHome(home: string): string {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(home);
  } catch (error) {
    if (!isMissing(error)) throw error;
    // The home of the application does not exist yet: the first
    // initialization creates it, private from the start.
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    return home;
  }
  if (!stat.isDirectory() && !stat.isSymbolicLink()) {
    throw new Error(`${home} is not a directory`);
  }
  const resolved = realpathSync(home);
  if (!lstatSync(resolved).isDirectory()) {
    throw new Error(`${home} is not a directory`);
  }
  return resolved;
}

/**
 * The directory of the definitions, created if it is not there.
 *
 * The home of the application is the boundary of the trust, and so is every
 * directory below it: a link in the middle would move the definitions out of
 * the home while every path of them still looks ordinary. A link is refused
 * here — before a byte is written.
 */
function ensureDefinitionDir(home: string, dir: string): void {
  const relative = path.relative(home, dir);
  if (!relative || relative.startsWith('..')) {
    throw new Error(`The directory ${dir} is not inside of the home of the application`);
  }
  let current = ensureHome(home);
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    // The directory is created, and the answer of the creation is not the
    // check: two writers of one home may reach the same directory at the same
    // time, and the second one is told that it is there — the check below
    // decides what it is. A link is refused here — before a byte is written.
    try {
      mkdirSync(current, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `${current} is a symbolic link — the definitions may not live outside of the home of the application`,
      );
    }
    if (!stat.isDirectory()) {
      throw new Error(`${current} is not a directory`);
    }
    // The mode is set after the check: a directory that another writer created
    // a moment earlier is private as well — the definitions of a review are
    // the configuration of the machine, not of the world.
    chmodSync(current, 0o700);
  }
}

/**
 * Write a file in place — atomically and privately.
 *
 * The content is written beside the final name and moved onto it: a reader
 * sees the old file or the new one, never a half-written one. The temporary
 * name is unique, so two writers of one directory never share it, and it is
 * removed when the write fails.
 *
 * A file that must not replace another one is published with a link: the
 * link fails when the name is taken, so a file that appeared in the
 * meantime is never overwritten. The answer says whether the file was
 * written.
 *
 * The link is what makes two writers of one file safe: the name is taken by
 * the first one, and the second one is told that the file is there — whether
 * it is a writer of the application or the edit of the user that appeared
 * between the check and the write.
 */
export function publishDefinition(file: string, content: string, replace: boolean): boolean {
  const directory = path.dirname(file);
  const temporary = path.join(directory, `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, content, { encoding: 'utf-8', mode: 0o600 });
    chmodSync(temporary, 0o600);
    if (replace) {
      renameSync(temporary, file);
      return true;
    }
    try {
      linkSync(temporary, file);
      return true;
    } catch (error) {
      // The name is taken: the file that is there is kept, and it is not the
      // one that was written.
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  } finally {
    if (existsSync(temporary)) rmSync(temporary, { force: true });
  }
}

/**
 * Materialize the packaged definitions into the home of the application.
 *
 * The command is idempotent: a file that is already there is left alone, and
 * an edit is never overwritten by an initialization. The packaged definitions
 * stay the defaults — a home that holds no copy of them resolves to them.
 */
/**
 * The seam of the test of the race: called after a copy was classified and
 * before it is replaced.
 *
 * It is the moment another writer of the home can reach the file — an editor
 * saving, a second `init`, a user restoring a backup — and it is the moment the
 * replacement has to survive. It is a parameter of the function and not a
 * global, so nothing of the production path can call it.
 */
export interface MaterializeOptions {
  /**
   * Called after a copy of a built-in definition was classified as replaceable
   * and before the replacement is written, with the file it is about.
   */
  readonly beforeReplace?: (target: string) => void;
  /**
   * Called after the copy of a release was moved aside and before the packaged
   * bytes are published at the name.
   *
   * It is the window in which the name is free — another writer may take it,
   * and the publish is exclusive because of that.
   */
  readonly beforePublish?: (target: string) => void;
  /**
   * Called instead of the publish of the packaged bytes, when it is given.
   *
   * It is the seam of the failure path: a caller that returns `true` says the
   * publish happened, and one that throws is a publish that failed.
   */
  readonly publish?: (target: string, content: string) => boolean;
}

export function materializeBuiltinDefinitions(
  home: string = getAppDir(),
  options: MaterializeOptions = {},
): MaterializeResult {
  const beforeReplace = options.beforeReplace;
  const beforePublish = options.beforePublish;
  const publish = options.publish;
  const written: string[] = [];
  const kept: string[] = [];
  const upgraded: string[] = [];
  for (const kind of ['prompts', 'profiles'] as const) {
    const directory = definitionDir(kind, home);
    ensureDefinitionDir(home, directory);
    for (const definition of packagedDefinitions(kind)) {
      const target = path.join(directory, path.basename(definition.file));
      // The file is published with a link: a file that appears between the
      // check and the write is kept, not overwritten.
      if (publishDefinition(target, definition.content, false)) {
        written.push(target);
        continue;
      }
      // A file that is already there is kept — and an untouched copy of a
      // built-in definition of a format this version no longer reads is not an
      // edit of the user: it is what an older `init` wrote, and the packaged
      // bytes replace it. A file the user changed is still theirs, and it is
      // kept as it is.
      const copy = kind === 'prompts' ? supersededCopyOf(target, definition.content) : undefined;
      if (copy !== undefined) {
        beforeReplace?.(target);
        // The replacement keeps every byte it finds. The file that was
        // classified is moved aside — atomically, and it stays on the disk —
        // the packaged bytes are published at the name, and only then is the
        // file that was moved aside judged: unchanged means it was the copy
        // of a release and it goes; changed means somebody wrote their own
        // definition in the meantime, and it is put back.
        if (replaceCopy(target, definition.content, copy, { beforePublish, publish })) {
          upgraded.push(target);
          continue;
        }
      }
      kept.push(target);
    }
  }
  return { written, kept, upgraded };
}

/**
 * The shipped copy a file is — or nothing, when it is not one.
 *
 * Two things make a file a copy: the bytes are the ones a previous release
 * wrote (the table of `superseded.ts`), and the file is named after the
 * definition those bytes declared. A file that cannot be read is not a copy
 * of a built-in definition — it is a file nobody can vouch for, and it is
 * kept. The bytes that were read are returned with the answer: they are what
 * the replacement is conditional on.
 */
function supersededCopyOf(target: string, packaged: string): { content: string } | undefined {
  let content: string;
  try {
    content = readFileSync(target, 'utf-8');
  } catch {
    return undefined;
  }
  // A file that is already the packaged bytes is up to date: there is nothing
  // to replace, and it is kept as it is.
  if (content === packaged) return undefined;
  return supersededPromptOf(target, content) === undefined ? undefined : { content };
}

/**
 * Replace the copy of a release with the packaged bytes, and keep every byte.
 *
 * The sequence is built so that no write of another process can be lost:
 *
 * 1. the file that was classified as a copy is **moved** aside, under a
 *    temporary name of its own. The move is a `link` and an `unlink`, so the
 *    bytes are at the temporary name and then at the target — never gone;
 * 2. the packaged bytes are published at the target, exclusively: a writer
 *    that put their file there in the meantime keeps it, and the answer is
 *    that nothing was upgraded;
 * 3. the file that was moved aside is judged: unchanged means it was the copy
 *    of a release, and it is deleted; changed means a writer reached the file
 *    after it was classified, and it is **put back** at the target.
 *
 * The window that remains is the one in which a writer writes and the swap
 * puts the old file back over the new one — a write that the writer also
 * loses its own `rename` to. There is no sequence of `rename` calls on a file
 * without a compare-and-swap that closes that, and the alternative — never
 * upgrading a copy — does not serve the install the copy belongs to. What the
 * sequence does guarantee, and a bare `rename` over the target does not, is
 * that the bytes that were classified are never destroyed: they are moved,
 * and they are deleted only when they are the ones that were read.
 *
 * @returns whether the packaged definition is now the file at the target
 */
function replaceCopy(
  target: string,
  packaged: string,
  copy: { content: string },
  seams: MaterializeOptions = {},
): boolean {
  const { beforePublish, publish } = seams;
  const aside = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.copy`);
  // The move is a link and an unlink: the bytes are at two names for a moment,
  // and at one of them after. A failure leaves the file where it was.
  try {
    linkSync(target, aside);
  } catch {
    return false;
  }
  try {
    unlinkSync(target);
  } catch (error) {
    rmSync(aside, { force: true });
    throw error;
  }
  // From here the name is free, and the only copy of the bytes is the one that
  // was moved aside. A failure of the publish, of the read or of the restore
  // must not leave that file under a name nobody knows: it is put back at the
  // target before the error leaves, and only then is the temporary name gone.
  try {
    // The name is free: another writer may take it from here, and the publish
    // below is exclusive because of that.
    beforePublish?.(target);
    const published =
      publish === undefined
        ? publishDefinition(target, packaged, false)
        : publish(target, packaged);
    const asideBytes = readFileSync(aside, 'utf-8');
    const unchanged = asideBytes === copy.content;

    if (published && unchanged) {
      // The copy of a release, and nothing else was written: it is replaced.
      rmSync(aside, { force: true });
      return true;
    }

    if (!published) {
      // Another writer took the name while the copy was aside. Their file is
      // the newer one and it is not touched — the removal below is of the
      // temporary name the command made, never of the file at the target.
      rmSync(aside, { force: true });
      return false;
    }

    // The writer reached the copy itself, after it was classified: the bytes
    // that were read are put back, over the packaged ones the command just
    // published. This is the window a bare `rename` had, and it is the only
    // one that is left.
    publishDefinition(target, asideBytes, true);
    rmSync(aside, { force: true });
    return false;
  } catch (error) {
    // The bytes that were read are put back, unless another writer owns the
    // name now — the file that is there is theirs, and the temporary copy is
    // removed only when it is not the last one there is.
    try {
      if (!existsSync(target)) linkSync(aside, target);
      rmSync(aside, { force: true });
    } catch {
      // The temporary name holds the only copy and could not be moved back: it
      // is left on the disk and named, because a file nobody can find is worse
      // than a file with an odd name.
      throw new Error(
        `The copy of ${target} could not be replaced and could not be put back — its bytes are at ${aside}`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * What an entry of a directory of definitions is.
 *
 * The entry itself is read, not the file it names: a link is a link even when
 * it points to a regular file.
 */
type DefinitionEntryKind = 'file' | 'link' | 'directory' | 'other';

/**
 * The kind of an entry of a directory of definitions.
 *
 * A missing entry is no entry: it is gone, and there is nothing to remove.
 * An error that is **not** a missing file is not a missing file — it is an
 * entry nobody could check, and the caller says so instead of pretending that
 * it is gone.
 */
function entryKind(file: string): DefinitionEntryKind | undefined {
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) return 'link';
    if (stat.isFile()) return 'file';
    if (stat.isDirectory()) return 'directory';
    return 'other';
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new Error(
      `The reset cannot check ${file} — ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
}

/**
 * The obstacle a competitor of an id is when the reset may not remove it.
 *
 * A directory is never removed recursively and an entry that is not a file is
 * not a file of the user: the reset names the obstacle and says that the
 * catalog still holds an error because of it.
 */
function obstacleOf(id: string, file: string, kind: DefinitionEntryKind): string {
  const what = kind === 'directory' ? 'a directory' : 'not a regular file';
  return `The reset of "${id}" was applied, but ${file} is ${what} — a definition of the user is never removed recursively, and an entry that is not a regular file is not a definition. The catalog holds an error until that entry is gone.`;
}

/**
 * Restore one built-in definition from the package.
 *
 * The copy of the home is replaced by the packaged bytes, and only that: the
 * other definitions of the user — the custom ones and the other built-ins —
 * are not touched. A **competing definition** of the same id is removed: two
 * files of one id are an ambiguity, and the reset leaves the home with
 * exactly one.
 *
 * What competes is decided by the **extension**: a `.yaml` or a `.yml` with
 * the stem of the id. Everything else — `correctness.md`, `correctness.backup`,
 * a directory `notes/` — is not a definition, and both the catalog and the
 * reset look away from it.
 *
 * A competitor is removed when it may be removed: a regular file is deleted,
 * and a **link is deleted as a link** — the file it names is never touched.
 * A competitor that is a directory, or anything else that is not a regular
 * file, is an **obstacle**: the reset never removes a tree, and it does not
 * report a success that leaves the catalog with an error in it.
 *
 * A removal that fails is named: the reset has been applied, and the file
 * that could not be removed is still there — the id it carries is ambiguous
 * until it is gone.
 */
export function resetBuiltinDefinition(
  kind: ReviewDefinitionKind,
  id: string,
  home: string = getAppDir(),
): string {
  const { target, obstacles } = resetDefinition(kind, id, home);
  if (obstacles.length > 0) throw new Error(obstacles.join('\n'));
  return target;
}

/**
 * Restore one definition and tell what stood in the way.
 *
 * The obstacles are the competitors of the id that the reset may not remove.
 * They are collected and not thrown here: a bulk reset restores every
 * definition first and names the obstacles afterwards.
 */
function resetDefinition(
  kind: ReviewDefinitionKind,
  id: string,
  home: string,
): { target: string; obstacles: string[] } {
  const definition = packagedDefinitions(kind).find((entry) => entry.id === id);
  if (!definition) {
    throw new Error(
      `"${id}" is not a built-in ${kind} definition — nothing to reset (built-in ${kind}: ${packagedDefinitions(
        kind,
      )
        .map((entry) => entry.id)
        .join(', ')})`,
    );
  }
  const directory = definitionDir(kind, home);
  ensureDefinitionDir(home, directory);
  const target = path.join(directory, path.basename(definition.file));
  publishDefinition(target, definition.content, true);
  const obstacles: string[] = [];
  for (const entry of readdirSync(directory)) {
    const extension = path.extname(entry).toLowerCase();
    if (extension !== '.yaml' && extension !== '.yml') continue;
    const stem = entry.slice(0, entry.length - extension.length);
    if (stem !== id) continue;
    const file = path.join(directory, entry);
    if (file === target) continue;
    const kindOfEntry = entryKind(file);
    if (kindOfEntry === undefined) continue;
    if (kindOfEntry === 'directory' || kindOfEntry === 'other') {
      obstacles.push(obstacleOf(id, file, kindOfEntry));
      continue;
    }
    try {
      if (kindOfEntry === 'link') {
        // The link itself is removed — the file it names is not of the home
        // and is never touched.
        unlinkSync(file);
      } else {
        rmSync(file, { force: true });
      }
    } catch (error) {
      throw new Error(
        `The reset of "${id}" was applied, but ${file} could not be removed — ${error instanceof Error ? error.message : String(error)}. The id is ambiguous until that file is gone.`,
      );
    }
  }
  return { target, obstacles };
}

/**
 * Restore every built-in definition of a kind from the package.
 *
 * The custom definitions of the user are not touched: a reset restores the
 * defaults and never empties the directory of the user.
 *
 * Every definition is restored before an obstacle is named: a competitor that
 * the reset may not remove stops the report, never the restore of the others.
 */
export function resetBuiltinDefinitions(
  kind: ReviewDefinitionKind,
  home: string = getAppDir(),
): string[] {
  const targets: string[] = [];
  const obstacles: string[] = [];
  for (const definition of packagedDefinitions(kind)) {
    const result = resetDefinition(kind, definition.id, home);
    targets.push(result.target);
    obstacles.push(...result.obstacles);
  }
  if (obstacles.length > 0) throw new Error(obstacles.join('\n'));
  return targets;
}
