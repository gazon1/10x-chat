import os from 'node:os';

/**
 * The report of the spike is committed: the paths of the machine must not be
 * part of it. The paths of the worktrees, of the temporary directory and of
 * the home of the user are replaced by their role.
 */
export function makeSanitizer(roots = []) {
  const pairs = [
    [os.tmpdir(), '<tmp>'],
    ...roots.filter(Boolean).map((root) => [root, '<spike-work>']),
    [os.homedir(), '~'],
  ].sort((a, b) => b[0].length - a[0].length);

  const walk = (value) => {
    if (typeof value === 'string') {
      let out = value;
      for (const [from, to] of pairs) {
        out = out.split(from).join(to);
      }
      return out;
    }
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)]));
    }
    return value;
  };
  return walk;
}
