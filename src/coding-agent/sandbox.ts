import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type {
  ExecuteResponse,
  FileDownloadResponse,
  FileUploadResponse,
  SandboxBackendProtocolV2,
} from 'deepagents';
import type { AgentAccountRunner } from '../backend/agent-account-runner.js';
import { sessionIdIn } from '../backend/launcher-client.js';
import type { ProcessResult } from '../backend/process-runner.js';
import { downloadCommand, kindOf, uploadCommand } from './sandbox-commands.js';
import { errorOfKind, responseOf, transferSucceeded } from './sandbox-results.js';

/**
 * The sandbox of the coding agent: the official `BaseSandbox` of DeepAgents
 * over the account of the agent.
 *
 * DeepAgents owns the filesystem tools — `read`, `write`, `edit`, `ls`,
 * `glob`, `grep` and `delete` — and implements them over three primitives:
 * `execute`, `uploadFiles` and `downloadFiles`. This adapter implements
 * exactly those three, and every one of them runs under the launcher of the
 * account of the agent: the developer never runs a command of the agent and
 * never writes a file of its tree.
 *
 * The adapter is bound to ONE worktree — the worktree of the run — and the
 * root never changes while the adapter lives: the agent may not move its
 * own project.
 */

/** The options of the sandbox of the account of the agent. */
export interface AgentAccountSandboxOptions {
  /**
   * The runner of the agent-controlled processes.
   *
   * It is the runner of the account of the agent: a missing launcher, a
   * policy that is not in force or a worktree the launcher does not approve
   * refuses the run — there is no fallback to the host.
   *
   * It is not an arbitrary runner: it is the runner of the account, and it
   * declares the boundary it runs behind. The sandbox needs the policy of
   * a **project** — the account of the agent alone does not confine the
   * agent to the tree of the worktree, and a command of the model would
   * read whatever the account may read. A runner that declares another
   * isolation is refused, and a run that comes back without the isolation
   * of a project is refused too: the declaration is the intent, the level
   * of the result is the proof.
   */
  readonly runner: AgentAccountRunner;
  /**
   * The worktree of the run — the only tree the agent may work in.
   *
   * It is the project of the run: the launcher applies the policy of the
   * project that holds it, and the command runs in it.
   */
  readonly worktree: string;
  /** The bound of one command, in milliseconds. */
  readonly timeoutMs?: number;
  /**
   * The bound of one transfer of a file, in milliseconds.
   *
   * A transfer has its own bound because it waits for something the model
   * does not control: a file that never ends, a pipe that has no writer.
   * The bound of a command is not a bound of a transfer — a sandbox without
   * a bound of a command would let a download wait forever.
   *
   * The effective bound of a transfer is the smaller of this one and the
   * bound of a command.
   */
  readonly transferTimeoutMs?: number;
  /**
   * The size of the biggest file a transfer may carry, in bytes.
   *
   * The bound is on the bytes that are READ, not on the bytes that are
   * captured: a file that grows while it is read is refused, and it is not
   * read to its end.
   */
  readonly maxTransferBytes?: number;
  /**
   * The abort of the run.
   *
   * A cancelled run takes the command down with it: the stop of the
   * invocation goes through the account, and the tree of it is the tree of
   * the scope of the session.
   */
  readonly signal?: AbortSignal;
  /**
   * A run of the agent reached a scope of the launcher.
   *
   * The scope is the unit of the cleanup: it holds the whole tree of the
   * run, and a descendant that left the group of the processes is still in
   * it. The id is published by the launcher BEFORE the program of the agent
   * starts, and it is reported here as soon as it is known — a stop that
   * happens after the death of the CLI needs the scope to stop the tree of
   * the agent, and a scope that was never written down cannot be stopped.
   *
   * The answer may be a promise: the caller writes the scope down, and the
   * sandbox waits for that answer before the next run of the agent starts —
   * a command that runs while its scope is not written down is a command
   * that nobody could stop.
   */
  readonly onScope?: (scopeId: string) => void | Promise<void>;
  /**
   * A command of the agent is about to run — or it has run.
   *
   * The command of the model can have an effect outside of the worktree: a
   * push, a call of an API. The worktree does not hold the trace of it, and
   * a recovery that asks the turn again repeats the effect. The caller
   * writes the state of the command down, and the sandbox waits for the
   * answer before the command runs and before the next one does.
   *
   * A write that fails refuses the command: a command that nobody can
   * account for is a command that nobody may repeat.
   */
  readonly onCommand?: (command: string, phase: 'intent' | 'completed') => void | Promise<void>;
  /**
   * The cleanup of a run could not be confirmed.
   *
   * A run that leaves a process behind is not a run that is over: the caller
   * says so instead of claiming that the work of the agent is done.
   */
  readonly onUnconfirmed?: (reason: string) => void;
}

/**
 * The bound of a command of the model, when the caller gave none.
 *
 * A command that never ends holds the account of the agent against every
 * other run, so the bound is not optional: the caller may raise it, never
 * remove it.
 */
const DEFAULT_COMMAND_TIMEOUT_MS = 300_000;

/**
 * The bound of a transfer of a file, when the caller gave none.
 *
 * A transfer is short by nature: it moves the bytes of one file. A minute
 * is generous for a file that fits the bound of its size.
 */
const DEFAULT_TRANSFER_TIMEOUT_MS = 60_000;

/**
 * The size of the biggest file a transfer may carry, when the caller gave
 * none: four mebibytes.
 *
 * The base64 of the file is a third bigger than the file, and it has to fit
 * the capture of the runner (eight mebibytes) — the bound keeps the two
 * apart.
 */
const DEFAULT_MAX_TRANSFER_BYTES = 4 * 1024 * 1024;

/**
 * The bound of a sandbox, checked before it is used.
 *
 * A bound is a number of milliseconds or a number of bytes, and it goes
 * into a command of the shell: a bound that is not a number would become
 * a word of a command line, and a bound of zero would remove the bound
 * itself — a transfer without a bound waits for a file that never ends.
 * A bound that is not a positive whole number is refused here, where the
 * caller can see it, and not inside a shell.
 */
function boundOf(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(
      `The ${name} of the sandbox is ${String(value)} — a bound is a positive whole number of milliseconds or bytes, ` +
        'and a bound that is not one is refused: it would change the effective boundary of the sandbox.',
    );
  }
  return value;
}

/**
 * The DeepAgents runtime.
 *
 * It is loaded on demand: the CLI does not need the runtime of the coding
 * agent to chat or to review, and the heavy stack of the agent belongs to
 * the runtime that drives it.
 */
async function loadDeepAgents(): Promise<typeof import('deepagents')> {
  try {
    return await import('deepagents');
  } catch (error) {
    throw new Error(
      'The runtime of the coding agent is not installed — the sandbox reuses the official ' +
        'BaseSandbox of DeepAgents, and it is never reimplemented. ' +
        `The import failed: ${(error as Error).message}`,
    );
  }
}

/**
 * Whether a path is inside a root.
 *
 * The root itself is inside it: the root of the worktree is a path of the
 * worktree.
 */
function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}

/**
 * The real path of a target — the symlinks of it resolved.
 *
 * The target does not have to exist: the longest existing prefix of it is
 * resolved and the rest is appended, so the path of a file that is about to
 * be written is checked as well.
 */
async function realPathOf(target: string): Promise<string> {
  let current = target;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return path.join(real, ...rest.slice().reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) return target;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * The sandbox of the coding agent over the account of the agent.
 *
 * The factory is asynchronous because the runtime of DeepAgents is loaded
 * on demand — the class extends the official `BaseSandbox`, and the
 * filesystem helpers of the package are the ones that run.
 */
export async function createAgentAccountSandbox(
  options: AgentAccountSandboxOptions,
): Promise<SandboxBackendProtocolV2> {
  const { BaseSandbox } = await loadDeepAgents();
  // The root of the sandbox is the real path of the worktree: a symlink
  // that names it must not become a way out of it.
  const root = await realpath(path.resolve(options.worktree));
  // The boundary of the sandbox is asked BEFORE anything runs: a runner
  // that does not declare the policy of a project is refused, and so is a
  // runner whose stop does not reach the whole tree of a run. The account
  // of the agent alone is not enough: a command of the model would read
  // whatever the account may read, and the checks of the paths of this
  // adapter do not confine a shell.
  if (options.runner.isolation !== 'project') {
    throw new Error(
      'The sandbox of a coding agent needs the isolation of a project — the runner declares ' +
        `the isolation '${options.runner.isolation}', and the account of the agent alone does not confine the agent to the tree of the worktree. ` +
        'The sandbox is refused: a command of the model would read whatever the account may read.',
    );
  }
  if (options.runner.lifecycle !== 'session') {
    throw new Error(
      'The sandbox of a coding agent needs the lifecycle of a session — the runner declares ' +
        `the lifecycle '${options.runner.lifecycle}', and the group of the processes does not hold a descendant that left it. ` +
        'The sandbox is refused: the cleanup of a run of the agent could not be confirmed.',
    );
  }
  // The bounds of the sandbox: a command always has one, a transfer has
  // its own and it is never longer than the bound of a command. The caller
  // may give its own bounds; the defaults are the ones that are always
  // there.
  const commandTimeoutMs = boundOf('timeoutMs', options.timeoutMs, DEFAULT_COMMAND_TIMEOUT_MS);
  const transferTimeoutMs = Math.min(
    boundOf('transferTimeoutMs', options.transferTimeoutMs, DEFAULT_TRANSFER_TIMEOUT_MS),
    commandTimeoutMs,
  );
  const maxTransferBytes = boundOf(
    'maxTransferBytes',
    options.maxTransferBytes,
    DEFAULT_MAX_TRANSFER_BYTES,
  );

  class AgentAccountSandbox extends BaseSandbox {
    readonly id: string;
    readonly #options: AgentAccountSandboxOptions;
    readonly #root: string;
    /**
     * The reason why a scope of the sandbox was lost.
     *
     * A scope that could not be written down is a tree of processes that
     * nobody could stop: the sandbox refuses every command after it, and the
     * agent does not run anything else in the worktree.
     */
    #scopeLost: string | undefined;
    /**
     * The reason why the state of a command was lost.
     *
     * A command that is not written down is a command that nobody can
     * account for: it may have had an effect outside of the worktree, and a
     * recovery that asks the turn again repeats it. The sandbox refuses every
     * command after it.
     */
    #ledgerLost: string | undefined;
    /**
     * The reason why the cleanup of a run was not confirmed.
     *
     * A run whose cleanup was not confirmed may have left a tree of
     * processes behind: the end of the command is not known, and the tree
     * may still be working in the worktree. The end of such a command is
     * NOT counted — the ledger keeps it, and a recovery that asks the turn
     * again does not repeat it — and the sandbox refuses every command
     * after it: a command that runs beside a tree that nobody could stop
     * is a command nobody may account for.
     */
    #unconfirmed: string | undefined;

    constructor(sandboxOptions: AgentAccountSandboxOptions, sandboxRoot: string) {
      super();
      this.#options = sandboxOptions;
      this.#root = sandboxRoot;
      this.id = `agent-account:${sandboxRoot}`;
    }

    /**
     * The path of the sandbox that names a path of the model.
     *
     * The model works with the paths of the worktree — the absolute ones it
     * was told about, or the relative ones that mean the same thing. A path
     * that leaves the worktree is refused: an absolute path of another
     * project, a traversal, or a symlink that points out of the tree.
     *
     * The check is a defense in depth and not the boundary: the boundary is
     * the policy of the project, which the launcher applies. A check that
     * ran before the use of the path is not one atomic act with it, and the
     * shell of the agent is free to try another path — the launcher is what
     * refuses it.
     *
     * The name of a path is the name as it is: a space at its beginning or
     * at its end is a part of the name in POSIX, and trimming the path would
     * read one file and write another.
     *
     * A path that cannot be resolved is a path that is not valid — a
     * component that is not a directory, a link that loops, a name that is
     * too long — and it is the error of THAT path: the other paths of the
     * batch are not lost by it.
     */
    async #hostPath(sandboxPath: string): Promise<string | undefined> {
      if (typeof sandboxPath !== 'string') return undefined;
      const raw = sandboxPath;
      if (raw === '') return undefined;
      // A path with a null byte is not a path: no file system can open it,
      // and the shell would cut the command at the byte.
      if (raw.includes('\0')) return undefined;
      let relative: string | undefined;
      if (path.isAbsolute(raw)) {
        relative = isInside(this.#root, raw) ? path.relative(this.#root, raw) : undefined;
      } else {
        relative = raw;
      }
      if (relative === undefined) return undefined;
      const host = path.resolve(this.#root, relative);
      if (!isInside(this.#root, host)) return undefined;
      // The symlinks are resolved: a link inside the worktree that points
      // out of it does not open the tree it points at.
      let real: string;
      try {
        real = await realPathOf(host);
      } catch {
        // The path cannot be resolved, so it is not a path of the worktree:
        // `invalid_path` for this file, and the rest of the batch goes on.
        return undefined;
      }
      if (!isInside(this.#root, real)) return undefined;
      return host;
    }

    /**
     * Run a command of the model under the account of the agent.
     *
     * The command is the string of the model and it is run by the shell of
     * the sandbox — it is an argument of the launcher, never a part of a
     * command line of the host.
     *
     * The level of the isolation of the run is checked here: the run of an
     * agent that did not have the policy of a project answers nothing that
     * the sandbox may hand over — the command would have run as far as the
     * account of the agent reaches.
     *
     * This check is the second net: the runner of the account refuses such a
     * run BEFORE the program starts (the policy of the project is not in
     * force), so the command of the agent has not run when the answer is
     * refused here.
     *
     * The bound of the run is always there: a run without a bound waits for
     * a command that never ends, and a command that never ends holds the
     * account of the agent against every other run.
     */
    async #run(command: string, timeoutMs: number, input?: string): Promise<ProcessResult> {
      // A scope that could not be written down is a tree of processes that
      // nobody could stop: the agent does not run another command.
      if (this.#scopeLost !== undefined) throw new Error(this.#scopeLost);
      // A command that could not be written down is a command that nobody
      // may repeat: the agent does not run another command.
      if (this.#ledgerLost !== undefined) throw new Error(this.#ledgerLost);
      // A run whose cleanup was not confirmed may have left a tree of
      // processes behind: the agent does not run another command beside a
      // tree that nobody could stop.
      if (this.#unconfirmed !== undefined) throw new Error(this.#unconfirmed);
      // The intent of the command is written down BEFORE the command runs:
      // a command that has an effect outside of the worktree leaves no trace
      // in it, and the end of it is not known either when the process dies
      // in the middle of it.
      await this.#noteCommand(command, 'intent');
      // The stderr of the run is watched for the id of the scope: the
      // launcher publishes it before the program of the agent starts, and a
      // scope that is known is a scope that a stop can reach.
      let pending = '';
      /** The handoffs of the scopes — they are waited for before the run ends. */
      const handoffs = new Map<Promise<void>, string>();
      /** The failure of a durable write — a scope that is nowhere. */
      let scopeFailure: string | undefined;
      const noteScope = (id: string): void => {
        const handover = this.#options.onScope?.(id);
        if (!handover) return;
        // The promise STAYS in the map: a promise that is rejected before the
        // run ends must not be forgotten — the run looks at the handoffs when
        // it ends, and a rejection that is not there any more is a failure
        // that nobody sees. The catch marks it as handled (nobody else waits
        // for it) and remembers it: the end of the runner is not the proof
        // that the scope is on the disk.
        handoffs.set(handover, id);
        void handover.catch((error: unknown) => {
          scopeFailure = `the scope ${id} of the run of the agent could not be written down — ${error instanceof Error ? error.message : String(error)}`;
        });
      };
      const result = await this.#options.runner.run('/bin/sh', ['-c', command], {
        cwd: this.#root,
        timeoutMs,
        ...(this.#options.signal !== undefined ? { signal: this.#options.signal } : {}),
        ...(input !== undefined ? { input } : {}),
        stderrObserver: (chunk: string): void => {
          pending += chunk;
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            const id = sessionIdIn(line);
            if (id) noteScope(id);
          }
        },
      });
      if (result.sessionId) noteScope(result.sessionId);
      // The scope of the run is on the disk before the answer of the run is
      // used: the next command of the agent must not start while the scope of
      // this one is not written down.
      const waited = await Promise.allSettled([...handoffs.keys()]);
      const failedAt = waited.findIndex((one) => one.status === 'rejected');
      if (failedAt >= 0 || scopeFailure !== undefined) {
        // A handoff that failed is a failure of the run, and it is raised
        // whether the promise is still in the map or not: a rejection that
        // came before the end of the runner is the failure of the run too.
        const failure = failedAt >= 0 ? (waited[failedAt] as PromiseRejectedResult) : undefined;
        const reason = failure
          ? failure.reason instanceof Error
            ? failure.reason.message
            : String(failure.reason)
          : (scopeFailure as string);
        // The scope is lost: the agent does not run another command, and the
        // turn of it is not a turn that succeeded.
        this.#scopeLost = `The scope of the run of the agent could not be written down — the run is refused: ${reason}`;
        throw new Error(this.#scopeLost);
      }
      // The end of the command is written down as well: a command that ran
      // and whose end nobody knows is a command that may still be running.
      // The answer of the run is refused when the run was not isolated —
      // but the command RAN, and the ledger says so.
      // A command that was KILLED — a timeout, a cancellation — did not end:
      // it may have had its effect outside of the worktree, and nobody can
      // say that it is over. The end of it is NOT counted, the ledger keeps
      // the command in it, and the turn is not a turn that succeeded.
      const killed = result.timedOut === true || result.cancelled === true;
      // A run whose CLEANUP was not confirmed did not end either: the tree
      // of it may be there, and nobody can say that it is over. Its end is
      // not counted either — a ledger that counts it is a ledger that says
      // that the command is over, and a recovery would ask the turn again
      // and repeat the effect of the command.
      const unconfirmed = result.orphaned === true || result.cleanupError !== undefined;
      if (unconfirmed) {
        // The tree of the run may be there: the caller is told instead of
        // hearing that the work of the agent is over — and the sandbox does
        // not run another command beside it.
        const reason = result.cleanupError ?? 'the tree of the run may still be there';
        this.#unconfirmed = `The cleanup of the run of the agent was not confirmed — the run is refused: ${reason}`;
        this.#options.onUnconfirmed?.(
          `the cleanup of the run of the agent was not confirmed — ${reason}`,
        );
      } else if (killed) {
        this.#options.onUnconfirmed?.(
          'the command of the agent was killed — its end is not known, and its effect may be outside of the worktree',
        );
      } else {
        // The end of the command is written down as well: a command that ran
        // and whose end nobody knows is a command that may still be running.
        // The answer of the run is refused when the run was not isolated —
        // but the command RAN, and the ledger says so.
        await this.#noteCommand(command, 'completed');
      }
      if (result.isolationLevel !== 'project') {
        throw new Error(
          'The run of the command did not have the isolation of a project — the launcher did not apply ' +
            'the policy of the project, and the command would have run as far as the account of the agent reaches. ' +
            'The answer is refused.',
        );
      }
      if (result.lifecycleLevel !== 'session') {
        throw new Error(
          'The run of the command was not bound to the scope of a session of the launcher — the stop of the run ' +
            'would not have reached a descendant that left the group of the processes. The answer is refused.',
        );
      }
      return result;
    }

    /**
     * Write the state of a command down — and refuse the run when it fails.
     *
     * The answer of the caller is the proof that the state of the command is
     * on the disk: a state that is not written down is a state that nobody
     * knows, and the command that follows it would run beside a doubt.
     */
    async #noteCommand(command: string, phase: 'intent' | 'completed'): Promise<void> {
      const note = this.#options.onCommand;
      if (!note) return;
      try {
        await note(command, phase);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        // The state of the command is lost: the command does not run (or its
        // end is not known), and the next command does not run either.
        this.#ledgerLost = `the state of the command of the agent could not be written down — ${reason}`;
        // The turn is not over then: the caller is told instead of hearing
        // that the work of the agent is done.
        this.#options.onUnconfirmed?.(this.#ledgerLost);
        throw new Error(this.#ledgerLost);
      }
    }

    async execute(command: string): Promise<ExecuteResponse> {
      if (typeof command !== 'string' || command.trim() === '') {
        return {
          output: 'Error: Command must be a non-empty string.',
          exitCode: 1,
          truncated: false,
        };
      }
      if (command.includes('\0')) {
        return {
          output: 'Error: Command must not hold a null byte.',
          exitCode: 1,
          truncated: false,
        };
      }
      try {
        // A launcher that is missing, a policy that is not in force or a
        // worktree that is not approved refuses the run: the error travels
        // up to the caller — the command of the agent never runs on the
        // host.
        const result = await this.#run(command, commandTimeoutMs);
        return responseOf(result, commandTimeoutMs);
      } catch (error) {
        return {
          output: `Error: ${(error as Error).message}`,
          exitCode: null,
          truncated: false,
        };
      }
    }

    async uploadFiles(files: Array<[string, Uint8Array]>): Promise<FileUploadResponse[]> {
      const responses: FileUploadResponse[] = [];
      for (const [filePath, content] of files) {
        // The bound of a transfer is on the bytes that travel: a file that
        // does not fit it is refused before anything is written.
        if (content.byteLength > maxTransferBytes) {
          responses.push({ path: filePath, error: 'permission_denied' });
          continue;
        }
        const host = await this.#hostPath(filePath);
        if (host === undefined) {
          responses.push({ path: filePath, error: 'invalid_path' });
          continue;
        }
        // The file is written under the account of the agent: the developer
        // never writes a file of the tree of the agent.
        //
        // The content goes to a file of the same directory — the shell
        // creates it with `mktemp`, so the name is one the shell chose and
        // two transfers of the same path cannot collide — and that file is
        // MOVED onto the path: the move replaces the path itself, so a
        // link that points out of the tree is replaced and never written
        // through.
        let result: ProcessResult;
        try {
          result = await this.#run(
            uploadCommand(host),
            transferTimeoutMs,
            Buffer.from(content).toString('base64'),
          );
        } catch (error) {
          // The run was refused: the launcher is missing, the policy of the
          // project is not in force or the cleanup of the run could not be
          // confirmed. The operator has to see it — the model only sees the
          // error of the file.
          console.error(
            `WARNING: the transfer of ${filePath} was refused — ${(error as Error).message}`,
          );
          responses.push({ path: filePath, error: 'permission_denied' });
          continue;
        }
        const kind = kindOf(result.stdout);
        if (kind !== undefined) {
          responses.push({ path: filePath, error: errorOfKind(kind) });
          continue;
        }
        // A transfer that did not really finish is not a transfer: a
        // timeout, a cancellation or an unconfirmed cleanup means that the
        // file may be half written — or that a process of the run may still
        // be writing it.
        if (!transferSucceeded(result)) {
          responses.push({ path: filePath, error: 'permission_denied' });
          continue;
        }
        responses.push({ path: filePath, error: null });
      }
      return responses;
    }

    async downloadFiles(paths: string[]): Promise<FileDownloadResponse[]> {
      const responses: FileDownloadResponse[] = [];
      for (const filePath of paths) {
        const host = await this.#hostPath(filePath);
        if (host === undefined) {
          responses.push({ path: filePath, content: null, error: 'invalid_path' });
          continue;
        }
        let result: ProcessResult;
        try {
          result = await this.#run(downloadCommand(host, maxTransferBytes), transferTimeoutMs);
        } catch (error) {
          console.error(
            `WARNING: the transfer of ${filePath} was refused — ${(error as Error).message}`,
          );
          responses.push({ path: filePath, content: null, error: 'permission_denied' });
          continue;
        }
        // The kind of the path is read only when the transfer really
        // finished: a timeout that happens to print the marker of a missing
        // file is not a missing file.
        if (!transferSucceeded(result)) {
          // A cut file is not a file: the sandbox does not hand over a file
          // that does not fit its bound.
          responses.push({ path: filePath, content: null, error: 'permission_denied' });
          continue;
        }
        const kind = kindOf(result.stdout);
        if (kind !== undefined) {
          // The refusal of a path is the refusal of that path: a FIFO, a
          // file that is too big and a file that is not there are three
          // different answers.
          responses.push({ path: filePath, content: null, error: errorOfKind(kind) });
          continue;
        }
        responses.push({
          path: filePath,
          content: new Uint8Array(Buffer.from(result.stdout, 'base64')),
          error: null,
        });
      }
      return responses;
    }
  }

  return new AgentAccountSandbox(options, root);
}
