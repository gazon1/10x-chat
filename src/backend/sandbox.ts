import { Buffer } from 'node:buffer';
import path from 'node:path';
import { defaultProcessRunner } from './agent-account-runner.js';
import type { ProcessRunner } from './process-runner.js';

/** A file of the sandbox: where it goes and what it holds. */
export interface SandboxUploadFile {
  /** The path of the file in the sandbox — inside the worktree of the run. */
  path: string;
  /** The content of the file. */
  content: string;
}

/** Why a file of the sandbox could not be handled. */
export type SandboxFileError = 'invalid_path' | 'file_not_found' | 'permission_denied';

/** The answer of an upload of a file. */
export interface SandboxUploadResponse {
  /** The path the file was asked for. */
  path: string;
  /** The reason of the refusal — null when the file was written. */
  error: SandboxFileError | null;
}

/** The answer of a download of a file. */
export interface SandboxDownloadResponse {
  /** The path the file was asked for. */
  path: string;
  /** The content of the file — null when it could not be read. */
  content: Uint8Array | null;
  /** The reason of the refusal — null when the file was read. */
  error: SandboxFileError | null;
}

/** The result of a command of the sandbox. */
export interface SandboxExecuteResult {
  /** Everything the command wrote to stdout. */
  output: string;
  /** Everything the command wrote to stderr. */
  stderr: string;
  /** The exit code of the command — null when it was killed. */
  exitCode: number | null;
  /** The output of the command was cut off. */
  truncated: boolean;
  /** The command was cancelled. */
  cancelled?: boolean;
  /** The cleanup of the command is not confirmed — a subprocess may run on. */
  orphaned?: boolean;
}

/**
 * The shape of the sandbox of an agent.
 *
 * It is the protocol of #161 (SandboxBackendProtocolV2): three primitives —
 * a command, an upload and a download. The adapter below implements it over
 * the runner of the agent account, so the sandbox and the backend of a run
 * share one boundary: the process of the agent runs as the agent.
 *
 * The official BaseSandbox of deepagents replaces this adapter in #161 — it
 * is a subclass of it, not a rewrite of it: the boundary stays the same.
 */
export interface SandboxBackendProtocolV2 {
  /** The identity of the sandbox — the worktree it works in. */
  readonly id: string;
  /** Run a command in the sandbox. */
  execute(
    command: string,
    options?: { stdin?: string; timeoutMs?: number },
  ): Promise<SandboxExecuteResult>;
  /** Write files into the sandbox. */
  uploadFiles(files: SandboxUploadFile[]): Promise<SandboxUploadResponse[]>;
  /** Read files out of the sandbox. */
  downloadFiles(paths: string[]): Promise<SandboxDownloadResponse[]>;
}

/** The options of the sandbox of the agent account. */
export interface AgentAccountSandboxOptions {
  /** The worktree of the run — the root every path is resolved against. */
  worktree: string;
  /** The runner of the processes — the agent account by default. */
  runner?: ProcessRunner;
  /** The deadline of a command in milliseconds. */
  timeoutMs?: number;
}

/**
 * Resolve a path of the sandbox inside the worktree.
 *
 * A path that leaves the worktree is refused: the sandbox of a run reaches
 * the files of its worktree and nothing else.
 */
export function resolveInWorktree(worktree: string, filePath: string): string {
  const root = path.resolve(worktree);
  const target = path.resolve(root, filePath);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`The path '${filePath}' leaves the worktree of the run.`);
  }
  return target;
}

/**
 * The sandbox of the agent account.
 *
 * Every command runs as the agent, in the worktree of the run:
 *
 * - the command is a command of the agent, so it runs through the shell of
 *   the account — as one argument of it, never interpolated into a command
 *   line of the host;
 * - a file is written and read inside the worktree only;
 * - the argv of every program is handed over as it is — no shell builds it.
 */
export function createAgentAccountSandbox(
  options: AgentAccountSandboxOptions,
): SandboxBackendProtocolV2 {
  const worktree = path.resolve(options.worktree);
  const runner = options.runner ?? defaultProcessRunner();
  const timeoutMs = options.timeoutMs;

  return {
    id: `agent-account:${worktree}`,

    async execute(command, executeOptions = {}) {
      const result = await runner.run('/bin/sh', ['-c', command], {
        cwd: worktree,
        ...(executeOptions.stdin !== undefined ? { input: executeOptions.stdin } : {}),
        ...(executeOptions.timeoutMs !== undefined
          ? { timeoutMs: executeOptions.timeoutMs }
          : timeoutMs !== undefined
            ? { timeoutMs }
            : {}),
      });
      return {
        output: result.stdout,
        stderr: result.stderr,
        exitCode: result.code,
        truncated: result.truncated === true,
        ...(result.cancelled ? { cancelled: true } : {}),
        ...(result.orphaned ? { orphaned: true } : {}),
      };
    },

    async uploadFiles(files) {
      const responses: SandboxUploadResponse[] = [];
      for (const file of files) {
        let target: string;
        try {
          target = resolveInWorktree(worktree, file.path);
        } catch {
          responses.push({ path: file.path, error: 'invalid_path' });
          continue;
        }
        // dd writes the stdin into the file and writes nothing to its
        // stdout: the content of the file never travels twice.
        const result = await runner.run('/usr/bin/dd', [`of=${target}`, 'status=none'], {
          cwd: worktree,
          input: file.content,
        });
        responses.push({
          path: file.path,
          error: result.code === 0 ? null : 'permission_denied',
        });
      }
      return responses;
    },

    async downloadFiles(paths) {
      const responses: SandboxDownloadResponse[] = [];
      for (const filePath of paths) {
        let target: string;
        try {
          target = resolveInWorktree(worktree, filePath);
        } catch {
          responses.push({ path: filePath, content: null, error: 'invalid_path' });
          continue;
        }
        // The file travels as base64: the bytes of a binary file survive the
        // text of the runner.
        const result = await runner.run('/usr/bin/base64', ['-w0', '--', target], {
          cwd: worktree,
        });
        if (result.code !== 0) {
          responses.push({ path: filePath, content: null, error: 'file_not_found' });
          continue;
        }
        responses.push({
          path: filePath,
          content: new Uint8Array(Buffer.from(result.stdout.trim(), 'base64')),
          error: null,
        });
      }
      return responses;
    },
  };
}
