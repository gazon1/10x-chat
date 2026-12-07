import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type {
  ExecuteResponse,
  FileDownloadResponse,
  FileUploadResponse,
  SandboxBackendProtocolV2,
} from 'deepagents';
import type { AgentAccountRunner } from '../backend/agent-account-runner.js';
import type { ProcessResult } from '../backend/process-runner.js';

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
   * The abort of the run.
   *
   * A cancelled run takes the command down with it: the stop of the
   * invocation goes through the account, and the tree of it is the tree of
   * the scope of the session.
   */
  readonly signal?: AbortSignal;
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
 * Quote a path for the shell of the sandbox.
 *
 * The path is an argument of a command of the sandbox — the shell runs
 * under the account of the agent, and the path never reaches a command line
 * of the host.
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The marker of the answer of the shell about the kind of a path.
 *
 * The shell answers with a line that starts with it when the path is not a
 * file that can be read or written. The marker is not in the alphabet of
 * the base64, so a file of the agent can never be mistaken for the marker.
 */
const KIND_MARKER = '__10x_kind__:';

/**
 * The kind of a path, as the shell of the sandbox sees it.
 *
 * - `file_not_found` — there is nothing at that path;
 * - `is_directory` — the path is a directory, and a directory is neither
 *   read nor written by a transfer.
 */
type PathKind = 'file_not_found' | 'is_directory';

/**
 * The kind of a path, read out of the answer of the shell.
 *
 * The answer of a path that is a file is the content of it — the base64 of
 * it — and the marker is never in it.
 */
function kindOf(stdout: string): PathKind | undefined {
  if (!stdout.startsWith(KIND_MARKER)) return undefined;
  const line = stdout.slice(KIND_MARKER.length).split('\n', 1)[0].trim();
  return line === 'file_not_found' || line === 'is_directory' ? line : undefined;
}

/**
 * Whether a transfer of a file really finished.
 *
 * A transfer is finished when the command succeeded AND nothing is left
 * behind: a timeout, a cancellation, a cut output, an unconfirmed cleanup
 * or a process that outlived the run — every one of them means that the
 * tree of the run is not in the state the answer claims it is in. A file
 * that was half written is not a file, and a download that was cut is not a
 * file either.
 */
function transferSucceeded(result: ProcessResult): boolean {
  if (result.code !== 0) return false;
  if (result.timedOut) return false;
  if (result.cancelled === true) return false;
  if (result.truncated === true) return false;
  if (result.orphaned === true) return false;
  if (result.leftBehind === true) return false;
  if (result.cleanupError !== undefined) return false;
  return true;
}

/**
 * The answer of a command of the sandbox.
 *
 * The words are the ones of the reference implementation of the protocol
 * (the local shell backend of DeepAgents): the output of the command and its
 * diagnostics, the exit code and the mark of a cut output.
 */
function responseOf(result: ProcessResult, timeoutMs: number | undefined): ExecuteResponse {
  const parts: string[] = [];
  if (result.stdout) parts.push(result.stdout);
  if (result.stderr) {
    for (const line of result.stderr.trim().split('\n')) parts.push(`[stderr] ${line}`);
  }
  let output = parts.length > 0 ? parts.join('\n') : '<no output>';
  const truncated = result.truncated === true;
  if (truncated) {
    output += '\n\n... The output of the command was cut off.';
  }
  // The cleanup of the command that was not confirmed is a failure of the
  // command — a process of it may still be running, and the caller has to
  // know that.
  if (result.orphaned === true) {
    return {
      output: `${output}\n\nError: The cleanup of the command is not confirmed — a process of it may still be running.`,
      exitCode: null,
      truncated,
    };
  }
  if (result.timedOut) {
    const seconds = ((timeoutMs ?? 0) / 1000).toFixed(1);
    return {
      output: `${output}\n\nError: Command timed out after ${seconds} seconds.`,
      exitCode: 124,
      truncated,
    };
  }
  if (result.cancelled === true) {
    return {
      output: `${output}\n\nError: The command was cancelled.`,
      exitCode: null,
      truncated,
    };
  }
  const code = result.code ?? 1;
  if (code !== 0) output = `${output.trimEnd()}\n\nExit code: ${code}`;
  return { output, exitCode: code, truncated };
}

/**
 * The command that reads a file of the sandbox.
 *
 * The kind of the path is asked FIRST: a pipeline would answer with the
 * exit code of its last command, and a file that is not there would look
 * like an empty file that was read. The base64 of the file is the answer
 * of the shell, and the node decodes it — the line breaks of the base64
 * are not a problem for the decoder.
 */
function downloadCommand(host: string): string {
  const p = shellQuote(host);
  return [
    `p=${p}`,
    `if [ -d "$p" ]; then printf '%s\\n' '${KIND_MARKER}is_directory'; exit 0; fi`,
    `if [ ! -e "$p" ]; then printf '%s\\n' '${KIND_MARKER}file_not_found'; exit 0; fi`,
    'base64 < "$p"',
  ].join('\n');
}

/**
 * The command that writes a file of the sandbox.
 *
 * The content is written to a file of the same directory and the file is
 * MOVED onto the path: the move replaces the path itself, so a link that
 * points out of the tree is replaced and never written through. A `>` on
 * the path would follow such a link.
 */
function uploadCommand(host: string, temporary: string): string {
  const p = shellQuote(host);
  const t = shellQuote(temporary);
  return [
    `p=${p}`,
    `t=${t}`,
    `if [ -d "$p" ]; then printf '%s\\n' '${KIND_MARKER}is_directory'; exit 0; fi`,
    `base64 -d > "$t" || { rm -f "$t"; exit 1; }`,
    // `mv -T` treats the destination as a file and never as a directory:
    // a link to a directory is not a place to put a file in.
    `mv -fT "$t" "$p" || { rm -f "$t"; exit 1; }`,
  ].join('\n');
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

  class AgentAccountSandbox extends BaseSandbox {
    readonly id: string;
    readonly #options: AgentAccountSandboxOptions;
    readonly #root: string;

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
     */
    async #hostPath(sandboxPath: string): Promise<string | undefined> {
      const raw = sandboxPath.trim();
      if (raw === '') return undefined;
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
      const real = await realPathOf(host);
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
     */
    async #run(command: string, input?: string): Promise<ProcessResult> {
      const result = await this.#options.runner.run('/bin/sh', ['-c', command], {
        cwd: this.#root,
        ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
        ...(this.#options.signal !== undefined ? { signal: this.#options.signal } : {}),
        ...(input !== undefined ? { input } : {}),
      });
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
        const result = await this.#run(command);
        return responseOf(result, this.#options.timeoutMs);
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
        const host = await this.#hostPath(filePath);
        if (host === undefined) {
          responses.push({ path: filePath, error: 'invalid_path' });
          continue;
        }
        // The file is written under the account of the agent: the developer
        // never writes a file of the tree of the agent.
        //
        // The content goes to a file of the same directory, and that file
        // is MOVED onto the path: the move replaces the path itself, so a
        // link that points out of the tree is replaced and never written
        // through.
        const temporary = path.join(path.dirname(host), `.10x-chat-upload-${randomUUID()}`);
        let result: ProcessResult;
        try {
          result = await this.#run(
            uploadCommand(host, temporary),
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
        if (kind === 'is_directory') {
          responses.push({ path: filePath, error: 'is_directory' });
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
          result = await this.#run(downloadCommand(host));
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
          responses.push({ path: filePath, content: null, error: kind });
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
