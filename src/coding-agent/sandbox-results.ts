import type { ExecuteResponse, FileDownloadResponse } from 'deepagents';
import type { ProcessResult } from '../backend/process-runner.js';
import type { PathKind } from './sandbox-commands.js';

/**
 * The answers of the sandbox, read out of the answers of the runner.
 *
 * The runner owns the process lifecycle — the timeout, the cancellation
 * and the cleanup of the tree of a run. This file owns only the READING
 * of that answer: what a result means, and what it is allowed to claim.
 * The rule is one rule: a result that does not confirm the whole run is
 * never a success.
 */

/**
 * The error of a transfer, in the words of the protocol of DeepAgents.
 *
 * The vocabulary of the package is short: a path that is not there, a path
 * that is a directory, a path that may not be touched and a path that is
 * not valid. Everything else is a refusal to touch the path.
 */
export function errorOfKind(kind: PathKind): NonNullable<FileDownloadResponse['error']> {
  if (kind === 'file_not_found') return 'file_not_found';
  if (kind === 'is_directory') return 'is_directory';
  return 'permission_denied';
}

/**
 * Whether a transfer of a file really finished.
 *
 * A transfer is finished when the command succeeded AND nothing is left
 * behind: a timeout, a cancellation, a cut output, an unconfirmed cleanup,
 * a process that outlived the run, a group that outlived its leader —
 * every one of them means that the tree of the run is not in the state the
 * answer claims it is in. A file that was half written is not a file, and
 * a download that was cut is not a file either.
 */
export function transferSucceeded(result: ProcessResult): boolean {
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
 *
 * A cleanup that is not confirmed is a FAILURE of the command, even when
 * the command itself ended with the code zero: a process of the run may
 * still be running, and the caller has to know it.
 */
export function responseOf(result: ProcessResult, timeoutMs: number | undefined): ExecuteResponse {
  const parts: string[] = [];
  if (result.stdout) parts.push(result.stdout);
  if (result.stderr) {
    for (const line of result.stderr.trim().split('\n')) parts.push(`[stderr] ${line}`);
  }
  let output = parts.length > 0 ? parts.join('\n') : '<no output>';
  // The diagnostics of the command are part of the answer: a command that
  // wrote more diagnostics than the capture holds has an answer that is cut
  // off, and the model has to know it — otherwise it takes a half of a
  // diagnostic for the whole of it.
  const truncated = result.truncated === true || result.stderrTruncated === true;
  if (result.truncated === true) {
    output += '\n\n... The output of the command was cut off.';
  }
  if (result.stderrTruncated === true) {
    output += '\n\n... The diagnostics of the command were cut off.';
  }
  // The cleanup of the command that was not confirmed is a failure of the
  // command — a process of it may still be running, and the caller has to
  // know that. The tree of the run was not brought down: the group of the
  // processes outlived its leader, or the cleanup of it failed, and the run
  // does not claim otherwise.
  if (result.orphaned === true || result.leftBehind === true || result.cleanupError !== undefined) {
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
