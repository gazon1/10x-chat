import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { acquireLock } from '../core/lock.js';
import { getWorkflowDir, getWorkflowsDir } from '../paths.js';
import { migrateLegacyRecord } from './migration.js';
import type { WorkflowEvent, WorkflowRecord, WorkflowState } from './types.js';

/**
 * The store of the workflows.
 *
 * Every workflow is a directory of its own: the record of the workflow, the
 * history of its events, the review of every iteration and the report of the
 * whole run. The files belong to their owner alone and are written atomically:
 * a workflow that was interrupted must leave a readable record behind, never a
 * half-written one.
 */

/**
 * The version of the format of the record.
 *
 * The second version is the one of the ledger of the operations. A record of
 * the first version named a dispatcher of the agent and held no proof of the
 * side effects of a run: read as a record of the second version, it would say
 * that no operation ever ran — and a workflow that never ran one is a
 * workflow that may be started again, while a workflow whose operations are
 * unknown must not.
 *
 * The old format is MIGRATED, not refused: the identity of the workflow, its
 * iterations and its history are preserved, and the operations of a run of
 * the old format are `unknown` — a doubt is never a proof, and the absence of
 * an operation is not the absence of a run. A record that cannot be migrated
 * is refused with the reason, and the file on the disk is left as it is.
 */
const RECORD_VERSION = 2;

/** The states a record may name. */
const STATES: WorkflowState[] = [
  'created',
  'issue-loaded',
  'worktree-created',
  'implementation-running',
  'awaiting-review',
  'review-running',
  'fixes-requested',
  'stopping',
  'completed',
  'blocked',
  'cancelled',
];

/**
 * The workflow is not there.
 *
 * A record that is not there and a record that cannot be read are two
 * different failures: the first one is a workflow that has not started, the
 * second one is a workflow whose evidence is broken. Only the first one may
 * be treated as an empty store.
 */
export class WorkflowNotFoundError extends Error {
  constructor(id: string) {
    super(`Workflow not found: ${id}`);
    this.name = 'WorkflowNotFoundError';
  }
}

/** The file of the record of a workflow. */
function recordPath(id: string): string {
  return path.join(getWorkflowDir(id), 'workflow.json');
}

/** The file of the history of a workflow. */
function eventsPath(id: string): string {
  return path.join(getWorkflowDir(id), 'events.jsonl');
}

/** Write a file atomically — a temp file and a rename. */
async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, { encoding: 'utf-8', mode: 0o600 });
    if (process.platform !== 'win32') await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Make a directory private — the records of a workflow are its owner's. */
async function privateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700);
}

/**
 * Refuse a link in the store of the workflows.
 *
 * `chmod()` and `readFile()` follow a link: a link in the store would take the
 * read outside of it, into a file of somebody else.
 */
async function refuseLinks(file: string): Promise<void> {
  const root = getWorkflowsDir();
  const parts = path.relative(root, file).split(path.sep);
  let current = root;
  for (const [index, part] of ['', ...parts].entries()) {
    if (part !== '') current = path.join(current, part);
    const info = await lstat(current).catch(() => undefined);
    // A part that is not there yet is a part that is still to be created.
    if (!info) continue;
    if (info.isSymbolicLink()) {
      throw new Error(`the store of the workflows must not hold a symbolic link: ${current}`);
    }
    const last = index === parts.length;
    if (last ? !info.isFile() : !info.isDirectory()) {
      throw new Error(
        `the store of the workflows must hold ${last ? 'a file' : 'a directory'}: ${current}`,
      );
    }
  }
}

/**
 * Keep the directory of the store private — before every read of it.
 *
 * The names of the workflows are evidence too: a store that was restored with
 * wide permissions tells everybody which Issues were worked on, even when the
 * records inside of it are private. The directory is made private on the way
 * in, and a store that is not there yet holds nothing to keep private.
 */
async function enforceDirPrivacy(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    const info = await lstat(dir);
    // The path is not a directory: there is nothing to keep private, and the
    // listing of it fails on its own.
    if (!info.isDirectory()) return;
    await chmod(dir, 0o700);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Keep the store private — before every read, not only after every write.
 *
 * A store that was restored with wide permissions, or a record that was
 * replaced by hand, is a store that holds the evidence of a run for everybody:
 * the privacy of the store is enforced on the way in, not only on the way out.
 */
async function enforcePrivacy(file: string): Promise<void> {
  if (process.platform === 'win32') return;
  const dir = path.dirname(file);
  try {
    await chmod(getWorkflowsDir(), 0o700);
    await chmod(path.dirname(dir), 0o700);
    await chmod(dir, 0o700);
    await chmod(file, 0o600);
  } catch (error) {
    // A store that is not there yet holds no record: there is nothing to keep
    // private.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/**
 * Whether the value is a record of a workflow.
 *
 * The whole record is checked: a record that lost a field is not a record,
 * and a workflow that read one would move through states it never entered.
 */
function isWorkflowRecord(value: unknown): value is WorkflowRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Partial<WorkflowRecord>;
  if (record.version !== RECORD_VERSION) return false;
  if (typeof record.id !== 'string' || record.id === '') return false;
  if (typeof record.state !== 'string' || !STATES.includes(record.state as WorkflowState)) {
    return false;
  }
  // The repository is unknown until the Issue is read: a workflow that was
  // interrupted before it holds no repository yet.
  if (typeof record.repository !== 'string') return false;
  if (record.state !== 'created' && record.repository === '') return false;
  if (typeof record.agent !== 'string' || typeof record.backend !== 'string') return false;
  if (typeof record.maxIterations !== 'number' || !Number.isFinite(record.maxIterations)) {
    return false;
  }
  if (!Array.isArray(record.iterations)) return false;
  // The ledger of the operations is a part of the format: a record of the
  // second version without it is a record that lost its evidence, and a lost
  // ledger is never an empty one.
  if (!Array.isArray(record.operations)) return false;
  if (typeof record.createdAt !== 'string' || Number.isNaN(Date.parse(record.createdAt))) {
    return false;
  }
  if (typeof record.updatedAt !== 'string' || Number.isNaN(Date.parse(record.updatedAt))) {
    return false;
  }
  const issue = record.issue;
  if (typeof issue !== 'object' || issue === null) return false;
  if (typeof issue.number !== 'number' || typeof issue.hash !== 'string') return false;
  if (typeof issue.title !== 'string' || typeof issue.body !== 'string') return false;
  if (typeof issue.url !== 'string') return false;
  // A record that holds the version of the Issue was read from it, and the
  // identity it keeps is the whole of it: the number, the URL a human reads it
  // on, the title and the body. A workflow that failed before it managed to
  // read the Issue holds no version and no identity — it is blocked with the
  // reason, and there is nothing to name.
  if (issue.hash !== '' && issue.url === '') return false;
  return true;
}

/** Write the record of a workflow. */
export async function saveWorkflow(record: WorkflowRecord): Promise<void> {
  // A record is written only when it can be read back: a record that the
  // reader would refuse is evidence that nobody can inspect, and `status` would
  // report a broken workflow where a broken write happened.
  const written = { ...record, version: RECORD_VERSION };
  if (!isWorkflowRecord(written)) {
    throw new Error(
      `The workflow ${record.id} cannot be written: the record has another format (state '${record.state}', repository '${record.repository}').`,
    );
  }
  const dir = getWorkflowDir(record.id);
  // The links of the store are refused before the write: `mkdir()` and
  // `chmod()` follow a link, and a link in the store would take the record
  // outside of it.
  await refuseLinks(recordPath(record.id));
  await privateDir(getWorkflowsDir());
  await privateDir(dir);
  await writeAtomic(recordPath(record.id), `${JSON.stringify(written, null, 2)}\n`);
}

/** Read the record of a workflow. */
export async function loadWorkflow(id: string): Promise<WorkflowRecord> {
  const file = recordPath(id);
  let content: string;
  try {
    await refuseLinks(file);
    await enforcePrivacy(file);
    // The file is opened without following a link and without waiting for a
    // writer: the record belongs to its owner alone.
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      content = await handle.readFile('utf-8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new WorkflowNotFoundError(id);
    }
    throw new Error(
      `Cannot read the workflow ${id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(
      `The workflow ${id} is broken: its record cannot be parsed — ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isWorkflowRecord(parsed)) {
    const version = (parsed as { version?: unknown } | null)?.version;
    if (version === 1) {
      // The first format of the record is migrated, not refused: the identity
      // of the workflow, its iterations and its history are preserved, and the
      // facts that the first format did not hold are `unknown` — a doubt is
      // never a proof, and the absence of an operation is not the absence of a
      // run. A record that cannot be migrated is refused with the reason.
      const migrated = migrateLegacyRecord(parsed);
      if (!migrated) {
        throw new Error(
          `The workflow ${id} was written in the format 1 and cannot be migrated — the record cannot be read as a record of the current format. It is left as it is: look at it, and start a new workflow for the Issue.`,
        );
      }
      if (!isWorkflowRecord(migrated)) {
        throw new Error(
          `The workflow ${id} was written in the format 1 and cannot be migrated — the migrated record is not a record of the current format. It is left as it is: look at it, and start a new workflow for the Issue.`,
        );
      }
      return migrated;
    }
    if (typeof version === 'number' && version !== RECORD_VERSION) {
      throw new Error(
        `The workflow ${id} was written in the format ${version} and cannot be resumed — the current format is ${RECORD_VERSION}. Start a new workflow for the Issue instead.`,
      );
    }
    throw new Error(`The workflow ${id} is broken: its record has another format`);
  }
  return parsed;
}

/**
 * The ids of the workflows of the store — sorted by their id.
 *
 * The id of a workflow carries its Issue and the moment of its creation, so
 * the order of the ids is the order of the runs.
 *
 * A store that is not there yet holds no workflow. A store that cannot be
 * read holds an unknown number of them: the error is not swallowed, because
 * an empty list would let a second workflow of an Issue start next to the
 * first one.
 */
export async function listWorkflows(): Promise<string[]> {
  let entries: string[];
  try {
    // The listing is a read of the store: the privacy of the store is
    // enforced before it, and not only after a write.
    await enforceDirPrivacy(getWorkflowsDir());
    entries = await readdir(getWorkflowsDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(
      `The workflows cannot be listed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return entries.sort();
}

/**
 * Write a file of a workflow — the report of the run, for example.
 *
 * The file belongs to its owner alone: the links of the store are refused
 * before the write, the directory is made private, and the file is written
 * atomically with the mode of a private file. A report that is a link to
 * another file would write outside of the store.
 */
export async function writeWorkflowFile(
  id: string,
  name: string,
  content: string,
): Promise<string> {
  const file = path.join(getWorkflowDir(id), name);
  await refuseLinks(file);
  await privateDir(getWorkflowsDir());
  await privateDir(getWorkflowDir(id));
  await writeAtomic(file, content);
  return file;
}

/**
 * Append an event to the history of a workflow.
 *
 * The history is a part of the evidence of the run: it stays in the store, it
 * is a file of the owner alone, and it is never a link to another file.
 *
 * The appends of one workflow are serialized by a lock: the repair of the tail,
 * the append and the count of the events are one step, and two writers that
 * interleave would lose an event or write a count that does not match.
 */
export async function appendEvent(id: string, event: WorkflowEvent): Promise<void> {
  const dir = getWorkflowDir(id);
  const file = eventsPath(id);
  // The links are refused before the directory is touched: `mkdir()` and
  // `chmod()` follow a link, and a refused append must not change anything
  // outside of the store either.
  await refuseLinks(file);
  await privateDir(dir);
  await enforcePrivacy(file);
  const lock = await acquireLock(dir, 'events.lock', {
    timeoutMs: 30_000,
    hint: 'Another process is writing the history of this workflow — try again in a moment.',
  });
  try {
    // A process that died in the middle of an append left a line without its
    // newline: the next append would land in that same line and make it
    // unreadable too. The tail is cut back to its last whole line first.
    await repairHistoryTail(file);
    const handle = await open(
      file,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      if (process.platform !== 'win32') await handle.chmod(0o600);
      await handle.writeFile(`${JSON.stringify(event)}\n`, 'utf-8');
    } finally {
      await handle.close();
    }
    // The count is written AFTER the event: a reader that has it knows that the
    // history it read is complete. It is the count of the events on the disk,
    // never the old count plus one (a count that was reserved ahead would stay
    // ahead for ever). A count that cannot be written is not fatal for the
    // event, and a reader that has no count waits for the history to settle
    // instead of being told that it is complete.
    await readEvents(id)
      .then((events) => writeEventCount(id, events.length))
      .catch(() => undefined);
  } finally {
    await lock.release();
  }
}

/**
 * Cut the unfinished tail of the history back to its last whole line.
 *
 * A line is whole when it ends with a newline and parses as an event. The
 * repair keeps the longest prefix of whole lines and cuts the rest: a history
 * that is whole is left as it is, and a history that was cut twice is cut back
 * to its last good line.
 */
async function repairHistoryTail(file: string): Promise<void> {
  let content: string;
  try {
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      content = await handle.readFile('utf-8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let keep = 0;
  let offset = 0;
  for (const line of content.split('\n')) {
    const next = offset + line.length + 1;
    // The last segment has no newline after it: it is not a whole line.
    if (next > content.length) break;
    try {
      JSON.parse(line);
    } catch {
      break;
    }
    keep = next;
    offset = next;
  }
  if (keep === content.length) return;
  const handle = await open(file, constants.O_WRONLY | constants.O_NOFOLLOW);
  try {
    await handle.truncate(keep);
  } finally {
    await handle.close();
  }
}

/**
 * The history of a workflow — the events, in the order they happened.
 *
 * A workflow that has no history yet has no file of events: that is an empty
 * history. Every other failure is an error — a history that cannot be read is
 * evidence that cannot be seen, and it is never reported as an empty one.
 *
 * The privacy of the history is enforced on the way in, not only on the way
 * out: a history that was restored from a backup, or whose mode was widened by
 * hand, is a history that everybody on the machine may read — and the read
 * itself makes it private again. The file is opened without following a link,
 * so a link that replaces it between the check and the read does not take the
 * read outside of the store.
 */
export async function readEvents(id: string): Promise<WorkflowEvent[]> {
  const file = eventsPath(id);
  let content: string;
  try {
    await refuseLinks(file);
    await enforcePrivacy(file);
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      content = await handle.readFile('utf-8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(
      `Cannot read the history of the workflow ${id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const events: WorkflowEvent[] = [];
  for (const line of content.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line) as WorkflowEvent;
      if (typeof parsed?.at === 'string' && typeof parsed?.detail === 'string') {
        events.push(parsed);
      }
    } catch {
      // A broken line is a line that was cut: the events before it still count.
    }
  }
  return events;
}

/**
 * The events that were appended after a byte offset.
 *
 * The follow of a history reads only what is new: the offset is the byte
 * position that was consumed, and a line that has no newline yet is left for
 * the next read (its offset is returned unchanged, so it is read again whole).
 * A file that is shorter than the offset was replaced or truncated, and the
 * read starts over from the beginning.
 */
export async function readEventsSince(
  id: string,
  offset: number,
): Promise<{ events: WorkflowEvent[]; offset: number }> {
  const file = eventsPath(id);
  let content: string;
  try {
    await refuseLinks(file);
    await enforcePrivacy(file);
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (info.size <= offset) {
        // Nothing new, or the file was replaced by a shorter one.
        return { events: [], offset: info.size < offset ? 0 : offset };
      }
      const length = info.size - offset;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, offset);
      content = buffer.toString('utf-8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { events: [], offset: 0 };
    throw new Error(
      `Cannot read the history of the workflow ${id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const events: WorkflowEvent[] = [];
  let consumed = offset;
  let start = 0;
  for (;;) {
    const newline = content.indexOf('\n', start);
    if (newline === -1) break;
    const line = content.slice(start, newline);
    consumed += Buffer.byteLength(line, 'utf-8') + 1;
    start = newline + 1;
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line) as WorkflowEvent;
      if (typeof parsed?.at === 'string' && typeof parsed?.detail === 'string') {
        events.push(parsed);
      }
    } catch {
      // A broken line is a line that was cut: the events around it still count.
    }
  }
  return { events, offset: consumed };
}

/**
 * The file of the count of the history.
 *
 * The count is kept beside the history: `appendEvent()` writes the count of
 * the event AFTER the event is on the disk, so a reader that has the count can
 * tell a history that is complete from one whose last event is still being
 * written. A file that is not there is 0.
 */
function countPath(id: string): string {
  return path.join(getWorkflowDir(id), 'events.count');
}

/** The number of events that are on the disk, or 0 when nothing was written. */
export async function readEventCount(id: string): Promise<number> {
  const file = countPath(id);
  try {
    await refuseLinks(file);
    await enforcePrivacy(file);
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const raw = (await handle.readFile('utf-8')).trim();
      const value = Number(raw);
      return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw new Error(
      `Cannot read the count of the history of the workflow ${id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Write the count of the events of a workflow.
 *
 * It is written AFTER the event, never before: a count that is ahead of the
 * history would let a reader believe that an event is there when it is not.
 * A count that cannot be written is not fatal for the event (the event is on
 * the disk), but it is returned to the caller: a reader then waits for the
 * history to settle instead of being told that it is complete.
 */
export async function writeEventCount(id: string, count: number): Promise<void> {
  const file = countPath(id);
  await refuseLinks(file);
  await writeAtomic(file, `${count}\n`);
}
