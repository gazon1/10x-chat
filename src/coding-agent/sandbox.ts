import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type {
  ExecuteResponse,
  FileDownloadResponse,
  FileUploadResponse,
  SandboxBackendProtocolV2,
} from 'deepagents';
import type { ProcessResult, ProcessRunner } from '../backend/process-runner.js';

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
   */
  readonly runner: ProcessRunner;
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
     */
    async #run(command: string, input?: string): Promise<ProcessResult> {
      return this.#options.runner.run('/bin/sh', ['-c', command], {
        cwd: this.#root,
        ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
        ...(this.#options.signal !== undefined ? { signal: this.#options.signal } : {}),
        ...(input !== undefined ? { input } : {}),
      });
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
      // A launcher that is missing, a policy that is not in force or a
      // worktree that is not approved refuses the run: the error travels up
      // to the caller — the command of the agent never runs on the host.
      const result = await this.#run(command);
      return responseOf(result, this.#options.timeoutMs);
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
        const result = await this.#run(
          `base64 -d > ${shellQuote(host)}`,
          Buffer.from(content).toString('base64'),
        );
        responses.push({
          path: filePath,
          error: result.code === 0 ? null : 'permission_denied',
        });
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
        const result = await this.#run(`base64 < ${shellQuote(host)} | tr -d '\n'`);
        if (result.code !== 0) {
          responses.push({ path: filePath, content: null, error: 'file_not_found' });
          continue;
        }
        if (result.truncated === true) {
          // A cut file is not a file: the sandbox does not hand over a file
          // that does not fit its bound.
          responses.push({ path: filePath, content: null, error: 'permission_denied' });
          continue;
        }
        responses.push({
          path: filePath,
          content: new Uint8Array(Buffer.from(result.stdout.trim(), 'base64')),
          error: null,
        });
      }
      return responses;
    }
  }

  return new AgentAccountSandbox(options, root);
}
