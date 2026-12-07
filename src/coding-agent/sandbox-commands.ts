/**
 * The shell of the sandbox — the commands it runs and the answers it reads.
 *
 * The commands are the words of the protocol of DeepAgents: the adapter
 * translates them into the shell of the account of the agent. This file
 * holds the two commands of the transfers and the markers of the answers —
 * nothing else, and no state.
 */

/**
 * The marker of the answer of the shell about the kind of a path.
 *
 * The shell answers with a line that starts with it when the path is not a
 * file that can be read or written. The marker is not in the alphabet of
 * the base64, so a file of the agent can never be mistaken for the marker.
 */
export const KIND_MARKER = '__10x_kind__:';

/**
 * The kind of a path, as the shell of the sandbox sees it.
 *
 * - `file_not_found` — there is nothing at that path;
 * - `is_directory` — the path is a directory, and a directory is neither
 *   read nor written by a transfer;
 * - `not_a_regular_file` — the path is a FIFO, a socket or a device: a
 *   FIFO without a writer would hold the read forever, and none of them is
 *   a file that can be carried;
 * - `too_large` — the file is bigger than the bound of a transfer;
 * - `unreadable` — the file is there and it could not be read.
 */
export type PathKind =
  | 'file_not_found'
  | 'is_directory'
  | 'not_a_regular_file'
  | 'too_large'
  | 'unreadable';

/**
 * The kind of a path, read out of the answer of the shell.
 *
 * The answer of a path that is a file is the content of it — the base64 of
 * it — and the marker is never in it.
 */
export function kindOf(stdout: string): PathKind | undefined {
  if (!stdout.startsWith(KIND_MARKER)) return undefined;
  const line = stdout.slice(KIND_MARKER.length).split('\n', 1)[0].trim();
  if (
    line === 'file_not_found' ||
    line === 'is_directory' ||
    line === 'not_a_regular_file' ||
    line === 'too_large' ||
    line === 'unreadable'
  ) {
    return line;
  }
  return undefined;
}

/**
 * Quote a path for the shell of the sandbox.
 *
 * The path is an argument of a command of the sandbox — the shell runs
 * under the account of the agent, and the path never reaches a command line
 * of the host.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The command that reads a file of the sandbox.
 *
 * The kind of the path is asked FIRST: a pipeline would answer with the
 * exit code of its last command, and a file that is not there would look
 * like an empty file that was read. The base64 of the file is the answer
 * of the shell, and the node decodes it — the line breaks of the base64
 * are not a problem for the decoder.
 *
 * Only a REGULAR file is read. A FIFO would hold the read until a writer
 * comes, and a socket or a device is not a file at all — the path is refused
 * instead of being read.
 *
 * The read is BOUNDED: the content is copied into a file of its own and the
 * copy stops one byte after the bound of a transfer. The size of the file
 * is measured by the copy and not by a `stat` — a stat is a moment of the
 * past, and a file that grows while it is read would slip through it.
 *
 * The temporary file is created by the shell itself, with the name it
 * chooses and the mode it gives it (0600), and it is removed by a trap on
 * every way out — the copy that failed, the check that failed, the encoding
 * that failed and the process that was killed. The status of the encoding
 * is the status of the command: the trap does not hide it behind the status
 * of the removal.
 */
export function downloadCommand(host: string, maxBytes: number): string {
  const p = shellQuote(host);
  return [
    `p=${p}`,
    `if [ -d "$p" ]; then printf '%s\\n' '${KIND_MARKER}is_directory'; exit 0; fi`,
    `if [ ! -e "$p" ]; then printf '%s\\n' '${KIND_MARKER}file_not_found'; exit 0; fi`,
    `if [ ! -f "$p" ]; then printf '%s\\n' '${KIND_MARKER}not_a_regular_file'; exit 0; fi`,
    // The copy is a file of its own, in the directory of the file — the
    // tree of the agent is the place the policy of a project lets it write.
    // The temporary directory is the second choice: it may be read-only
    // under the policy.
    'd=$(dirname "$p")',
    `t=$(mktemp "$d/.10x-chat-dl.XXXXXX" 2>/dev/null) || t=$(mktemp "\${TMPDIR:-/tmp}/10x-chat-dl.XXXXXX" 2>/dev/null) || exit 1`,
    // The trap removes the copy on every way out — the answer of the
    // command is not the status of the removal. A signal ends the script
    // with a status of its own, so a stopped transfer never continues into
    // the encoding of a copy that is not whole.
    `trap 'rm -f "$t"' EXIT`,
    `trap 'rm -f "$t"; exit 143' TERM`,
    `trap 'rm -f "$t"; exit 130' INT`,
    `trap 'rm -f "$t"; exit 129' HUP`,
    `if ! head -c ${maxBytes + 1} -- "$p" > "$t" 2>/dev/null; then printf '%s\\n' '${KIND_MARKER}unreadable'; exit 0; fi`,
    `size=$(wc -c < "$t" | tr -d '[:space:]')`,
    `if [ -z "$size" ]; then printf '%s\\n' '${KIND_MARKER}unreadable'; exit 0; fi`,
    `if [ "$size" -gt ${maxBytes} ]; then printf '%s\\n' '${KIND_MARKER}too_large'; exit 0; fi`,
    // The encoding is the LAST command of the shell and its status is the
    // status of the whole command: a cleanup that succeeded must not hide
    // a failed encoding behind its own zero. The status is saved and given
    // back explicitly, so it is the status of the ENCODING and not the
    // status of the trap.
    'base64 < "$t"',
    'status=$?',
    'exit $status',
  ].join('\n');
}

/**
 * The command that writes a file of the sandbox.
 *
 * The parents of the file are created by the shell, under the account of the
 * agent: the file tools of the runtime write into a directory that may not
 * be there yet, and the directory has to be created by the account that
 * writes the file. The directory is checked before the write — a directory
 * that is not there or that may not be written in is a refusal, not a half
 * written file.
 *
 * The temporary file is created by the shell itself, in the directory of the
 * file, with the mode it gives it (0600): the name is the one the
 * shell chooses, so two transfers of the same path cannot collide, and a
 * name that a caller made up is not a name that another process can guess.
 *
 * The temporary file stays in THAT directory and nowhere else: the move onto
 * the path has to be a rename on one filesystem, and a file of another
 * filesystem would be COPIED — a copy is not atomic, and a half written file
 * would be a file of the agent. A directory that cannot hold the temporary
 * file is a refusal, never a fallback to another directory.
 *
 * The content is written to that file and the file is MOVED onto the path:
 * the move replaces the path itself, so a link that points out of the tree
 * is replaced and never written through. A `>` on the path would follow
 * such a link.
 *
 * The trap removes the temporary file on every way out — the decoding that
 * failed and the process that was killed included — and the status of the
 * decoding is the status of the command.
 */
export function uploadCommand(host: string): string {
  const p = shellQuote(host);
  return [
    `p=${p}`,
    `if [ -d "$p" ]; then printf '%s\\n' '${KIND_MARKER}is_directory'; exit 0; fi`,
    'd=$(dirname "$p")',
    // The parents are created under the account of the agent, and the
    // directory is checked before anything is written in it.
    'mkdir -p "$d" || exit 1',
    'if [ ! -d "$d" ] || [ ! -w "$d" ]; then exit 1; fi',
    // The temporary file is created in the directory of the file and NOWHERE
    // ELSE: the move onto the path has to be a rename on one filesystem.
    `t=$(mktemp "$d/.10x-chat-upload.XXXXXX" 2>/dev/null) || exit 1`,
    `trap 'rm -f "$t"' EXIT`,
    `trap 'rm -f "$t"; exit 143' TERM`,
    `trap 'rm -f "$t"; exit 130' INT`,
    `trap 'rm -f "$t"; exit 129' HUP`,
    'base64 -d > "$t" || exit 1',
    // `mv -T` treats the destination as a file and never as a directory:
    // a link to a directory is not a place to put a file in.
    'mv -fT "$t" "$p" || exit 1',
  ].join('\n');
}
