import { BaseSandbox } from 'deepagents';

import { resolveInWorktree, shellQuote } from './backend.mjs';

/**
 * The shape of the production adapter of #161: the official BaseSandbox with
 * its filesystem helpers (ls, read, readRaw, grep, glob, write, edit, delete)
 * and only the three primitives of the launcher - execute, upload, download.
 * The spike backend of lib/backend.mjs implements the whole protocol itself;
 * this one shows that the official helpers cover it.
 */
export class AgentAccountSandbox extends BaseSandbox {
  /**
   * @param {object} options
   * @param {string} options.worktree the disposable worktree of the run
   * @param {(command: string, stdin?: string) => Promise<{output: string, exitCode: number|null, truncated?: boolean}>} options.run
   */
  constructor({ worktree, run }) {
    super();
    this.worktree = worktree;
    this.run = run;
  }

  get id() {
    return `agent-account:${this.worktree}`;
  }

  async execute(command) {
    const result = await this.run(command);
    return {
      output: result.output,
      exitCode: result.exitCode,
      truncated: result.truncated === true,
    };
  }

  async uploadFiles(files) {
    const responses = [];
    for (const [filePath, content] of files) {
      let host;
      try {
        host = resolveInWorktree(this.worktree, filePath);
      } catch {
        responses.push({ path: filePath, error: 'invalid_path' });
        continue;
      }
      const result = await this.run(
        `base64 -d > ${shellQuote(host)}`,
        Buffer.from(content).toString('base64'),
      );
      responses.push({ path: filePath, error: result.exitCode === 0 ? null : 'permission_denied' });
    }
    return responses;
  }

  async downloadFiles(paths) {
    const responses = [];
    for (const filePath of paths) {
      let host;
      try {
        host = resolveInWorktree(this.worktree, filePath);
      } catch {
        responses.push({ path: filePath, content: null, error: 'invalid_path' });
        continue;
      }
      const result = await this.run(`base64 -w0 -- ${shellQuote(host)}`);
      if (result.exitCode !== 0) {
        responses.push({ path: filePath, content: null, error: 'file_not_found' });
        continue;
      }
      responses.push({
        path: filePath,
        content: Uint8Array.from(Buffer.from(result.output.trim(), 'base64')),
        error: null,
      });
    }
    return responses;
  }
}
