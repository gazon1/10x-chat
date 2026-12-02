/**
 * The boundary of the trust — the checks every foreign file passes.
 *
 * The application reads files that somebody else wrote: the definitions of the
 * home of the user, the assets of a repository, the skills of a repository.
 * Every one of them passes the same checks — the path is inside the directory
 * it belongs to, a link is not followed, the file is a regular file, it is not
 * bigger than the limit and its bytes are UTF-8.
 *
 * The checks live here and not in the callers, because a boundary that is
 * written twice is a boundary that drifts: the catalog, the skills of a
 * repository and the materialization of the definitions have to hold the same
 * line.
 *
 * What the boundary does not promise: it holds against a file that is a link,
 * a special file, a broken file or a file that was replaced while it was read.
 * It does not hold against a process that rewrites a whole directory tree at
 * the same moment — Node.js has no `openat`/`openat2`, so the walk from the
 * root to the file cannot be pinned to one set of directory descriptors.
 */

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';

/** The chunk the reader reads at once. */
const READ_CHUNK_BYTES = 64 * 1024;

/** Whether an error says that a path is not there. */
export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/** The message of an error. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* ── the directories ─────────────────────────────────────────────────── */

/** What is wrong with a directory. */
export type DirectoryProblemKind =
  /** The directory is not there — the user simply has none. */
  | 'missing'
  /** The directory is a link — it may point anywhere. */
  | 'link'
  /** The path is not a directory. */
  | 'not-a-directory'
  /** The directory is not inside the directory it belongs to. */
  | 'outside-the-root'
  /** The directory resolves outside of the directory it belongs to. */
  | 'outside'
  /** The directory cannot be read. */
  | 'unreadable';

/** What is wrong with a directory — and where. */
export interface DirectoryProblem {
  readonly kind: DirectoryProblemKind;
  /** The path the problem is about. */
  readonly path: string;
  /** The message of the failure — for a directory that cannot be read. */
  readonly message?: string;
}

/** The outcome of the check of a directory. */
export type DirectoryCheck =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly problem: DirectoryProblem };

/** The stat of a path — or the reason there is none. */
function lstatOf(
  target: string,
): { ok: true; stat: Stats } | { ok: false; problem: DirectoryProblem } {
  try {
    return { ok: true, stat: lstatSync(target) };
  } catch (error) {
    if (isMissing(error)) return { ok: false, problem: { kind: 'missing', path: target } };
    return {
      ok: false,
      problem: { kind: 'unreadable', path: target, message: errorMessage(error) },
    };
  }
}

/** The resolved path of a directory — or the reason there is none. */
function realpathOf(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

/**
 * Check a directory that has to live inside another one.
 *
 * Every directory between the two is checked: a link in the middle moves the
 * files out of the root while every path of them still looks ordinary. The
 * target of the path is checked too: a directory that was replaced by a link
 * between the two checks resolves outside of the root.
 *
 * A directory that does not exist is not a mistake — the user has no file
 * there yet — and the check says so instead of failing.
 */
export function checkContainedDirectory(root: string, dir: string): DirectoryCheck {
  const relative = path.relative(root, dir);
  if (!relative || relative.startsWith('..')) {
    return { ok: false, problem: { kind: 'outside-the-root', path: dir } };
  }

  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = lstatOf(current);
    if (!stat.ok) return stat;
    if (stat.stat.isSymbolicLink()) {
      return { ok: false, problem: { kind: 'link', path: current } };
    }
    if (!stat.stat.isDirectory()) {
      return { ok: false, problem: { kind: 'not-a-directory', path: current } };
    }
  }

  const resolvedRoot = realpathOf(root);
  if (resolvedRoot === undefined) {
    return { ok: false, problem: { kind: 'missing', path: root } };
  }
  const target = realpathOf(current);
  if (target === undefined) {
    return { ok: false, problem: { kind: 'unreadable', path: current } };
  }
  if (!target.startsWith(resolvedRoot + path.sep)) {
    return { ok: false, problem: { kind: 'outside', path: current } };
  }
  return { ok: true, path: current };
}

/**
 * Check a directory that is the root of the assets of a repository.
 *
 * The directory itself may not be a link: a link would move the assets out of
 * the repository, and the boundary the reader holds would be a fiction. The
 * directory that holds it may be reached through a link — the checkout of the
 * user is theirs — and the assets are compared with its resolved target.
 */
export function checkTrustedRoot(root: string, dir: string): DirectoryCheck {
  const stat = lstatOf(dir);
  if (!stat.ok) return stat;
  if (stat.stat.isSymbolicLink()) {
    return { ok: false, problem: { kind: 'link', path: dir } };
  }
  if (!stat.stat.isDirectory()) {
    return { ok: false, problem: { kind: 'not-a-directory', path: dir } };
  }
  const resolvedRoot = realpathOf(root);
  const target = realpathOf(dir);
  if (resolvedRoot === undefined || target === undefined) {
    return { ok: false, problem: { kind: 'unreadable', path: dir } };
  }
  if (!target.startsWith(resolvedRoot + path.sep)) {
    return { ok: false, problem: { kind: 'outside', path: dir } };
  }
  return { ok: true, path: dir };
}

/* ── the files ───────────────────────────────────────────────────────── */

/** What is wrong with a file. */
export type TrustedFileKind =
  /** The file is a link — it may point anywhere. */
  | 'link'
  /** The file is not a regular file. */
  | 'not-a-file'
  /** The file is bigger than the limit. */
  | 'too-large'
  /** The bytes of the file are not UTF-8. */
  | 'not-utf8'
  /** The file cannot be read. */
  | 'unreadable'
  /** The file was replaced while it was being read. */
  | 'replaced';

/** The failure of the reading of a file. */
export class TrustedFileError extends Error {
  constructor(
    /** What is wrong with the file. */
    readonly kind: TrustedFileKind,
    /** The message — the wording of the boundary, not of the operating system. */
    readonly reason: string,
    /** The file the failure is about. */
    readonly file: string,
  ) {
    super(reason);
    this.name = 'TrustedFileError';
  }
}

/** How the file is read. */
export interface TrustedFileOptions {
  /** The identity the file must have — the one it had when it was found. */
  readonly expected?: { readonly dev: number; readonly ino: number };
  /** The seam of the reader — a test can hand the reader a file that grows. */
  readonly readChunk?: (handle: number, buffer: Buffer) => number;
  /** Whether a link may be opened. */
  readonly noFollow?: boolean;
}

/**
 * Read the text of a file — bounded, strict and once.
 *
 * The file is opened once and read from that handle: a file that is replaced
 * between the check and the read is not the file that was checked, and the
 * identity of the file is compared before its content is read.
 *
 * The read is bounded too, chunk by chunk: a file that grows while it is read
 * is refused as soon as the limit is passed, so the reader never holds more of
 * it than the limit allows. The bytes are UTF-8, and a byte that is not is
 * refused by name instead of being replaced with a mark that nobody wrote.
 */
export function readTrustedText(
  file: string,
  maxBytes: number,
  options: TrustedFileOptions = {},
): string {
  let handle: number;
  try {
    // `O_NONBLOCK` keeps the open of a special file from waiting for a writer
    // that never comes: a FIFO in the place of a definition would hang the
    // reader instead of being refused by name.
    handle = openSync(
      file,
      fsConstants.O_RDONLY |
        fsConstants.O_NONBLOCK |
        (options.noFollow ? fsConstants.O_NOFOLLOW : 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
      throw new TrustedFileError('link', 'is a symbolic link', file);
    }
    throw new TrustedFileError('unreadable', `cannot be read — ${errorMessage(error)}`, file);
  }
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile()) {
      throw new TrustedFileError('not-a-file', 'is not a regular file', file);
    }
    if (
      options.expected &&
      (stat.dev !== options.expected.dev || stat.ino !== options.expected.ino)
    ) {
      throw new TrustedFileError('replaced', 'was replaced while it was being read', file);
    }
    if (stat.size > maxBytes) {
      throw new TrustedFileError(
        'too-large',
        `is larger than the limit of ${maxBytes} bytes`,
        file,
      );
    }

    const readChunk =
      options.readChunk ??
      ((handle: number, buffer: Buffer): number =>
        readSync(handle, buffer, 0, buffer.length, null));
    const chunks: Buffer[] = [];
    let total = 0;
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (true) {
      // Never read past the limit: the file may have grown since it was
      // measured, and the reader must not hold more than it promises.
      const wanted = Math.min(buffer.length, maxBytes + 1 - total);
      if (wanted <= 0) {
        throw new TrustedFileError(
          'too-large',
          `is larger than the limit of ${maxBytes} bytes`,
          file,
        );
      }
      const read = readChunk(
        handle,
        wanted === buffer.length ? buffer : buffer.subarray(0, wanted),
      );
      if (read <= 0) break;
      total += read;
      if (total > maxBytes) {
        throw new TrustedFileError(
          'too-large',
          `is larger than the limit of ${maxBytes} bytes`,
          file,
        );
      }
      chunks.push(Buffer.from(buffer.subarray(0, read)));
    }

    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    } catch (error) {
      throw new TrustedFileError('not-utf8', `is not valid UTF-8 — ${errorMessage(error)}`, file);
    }
  } finally {
    closeSync(handle);
  }
}
