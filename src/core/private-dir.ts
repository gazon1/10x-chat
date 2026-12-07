import { chmod, lstat, mkdir } from 'node:fs/promises';

/**
 * The options of a private directory of the runtime.
 */
export interface PrivateDirectoryOptions {
  /**
   * The name of the directory in the messages — "the root of the worktrees",
   * "the directory of the checkpoints".
   */
  readonly label: string;
  /**
   * What the user may do when the directory may not be used — the name of
   * the variable that names another one.
   */
  readonly hint?: string;
}

/**
 * The reason why a directory may not be used — nothing when it may.
 *
 * A directory of the runtime holds the work of the developer: the worktrees
 * of the workflows, the history of the threads of the agents. A directory
 * that another user owns would let that user read them.
 */
export function privateDirectoryRefusal(
  target: string,
  owner: number,
  uid: number,
  label: string,
  hint?: string,
): string | undefined {
  if (owner === uid) return undefined;
  const tail = hint ? ` — ${hint}` : '';
  return `the ${label} belongs to another user: ${target}${tail}`;
}

/**
 * Make a directory of the runtime private, and refuse it when it cannot be.
 *
 * The mode of `mkdir` is the mode of a directory it CREATES: a directory that
 * is already there keeps the rights it had. A directory that the others may
 * read would let them read what is in it, so the rights are brought back, and
 * a directory that cannot be brought back is not used.
 *
 * A link in the place of the directory is refused: the identity of a
 * directory is the directory it really is.
 */
export async function ensurePrivateDirectory(
  target: string,
  options: PrivateDirectoryOptions,
): Promise<void> {
  const label = options.label;
  const hint = options.hint ? ` — ${options.hint}` : '';
  await mkdir(target, { recursive: true, mode: 0o700 });
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`the ${label} is not a directory of yours: ${target}${hint}`);
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const refusal = privateDirectoryRefusal(
      target,
      info.uid,
      process.getuid(),
      label,
      options.hint,
    );
    if (refusal) throw new Error(refusal);
  }
  // The rights are brought back, and a directory that cannot hold them is
  // not used: an error of the change is an error, never a warning.
  await chmod(target, 0o700);
  const mode = (await lstat(target)).mode & 0o777;
  if (mode !== 0o700) {
    throw new Error(`the ${label} is not private: ${target} — it is ${mode.toString(8)}${hint}`);
  }
}
