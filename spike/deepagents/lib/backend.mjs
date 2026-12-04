import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import micromatch from 'micromatch';

/** The boundary of the paths: only the worktree of the run is reachable. */
export function resolveInWorktree(worktree, sandboxPath) {
  const raw = sandboxPath ?? '/';
  // The agent may name the worktree by its host path (the shell prints it).
  const relative = raw.startsWith(`${worktree}/`)
    ? raw.slice(worktree.length + 1)
    : raw.replace(/^\/+/, '');
  const host = path.resolve(worktree, relative);
  if (host !== worktree && !host.startsWith(`${worktree}/`)) {
    throw new Error(`path escapes the sandbox: ${sandboxPath}`);
  }
  return host;
}
/**
 * The sandbox of the spike: every filesystem operation and every shell command
 * runs as the unprivileged 'agent' user through 'agent-account run', never as
 * the developer and never directly on the host filesystem.
 */
const AGENT_ENV = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: '/home/agent',
  LANG: 'C.UTF-8',
  SHELL: '/bin/sh',
  TERM: 'dumb',
};

const MAX_OUTPUT = 64 * 1024;

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export class AgentAccountBackend {
  /**
   * @param {object} options
   * @param {string} options.worktree the disposable worktree the agent may touch
   * @param {string} options.ledgerDir directory of the operation ledger (host side)
   * @param {number} options.timeoutMs bound of one command
   */
  constructor({ worktree, ledgerDir, timeoutMs = 60_000, signal = undefined }) {
    this.worktree = path.resolve(worktree);
    this.ledgerDir = ledgerDir;
    this.timeoutMs = timeoutMs;
    /** The signal of the run: an abort must take the running command down. */
    this.signal = signal;
    this.commands = [];
    this.counter = 0;
    /** The command that is in flight - an abort must reach it. */
    this.running = null;
    /** Kill the host after this many commands - a crash before the checkpoint. */
    this.killSelfAfterCommands = 0;
    /** Kill the host right after a command that carries this text - a crash after the side effect. */
    this.killSelfAfterCommandIncludes = '';
  }

  get id() {
    return `agent-account:${this.worktree}`;
  }

  /** Map a sandbox path (absolute, agent view) onto the host worktree. */
  resolve(sandboxPath) {
    const host = resolveInWorktree(this.worktree, sandboxPath);
    return { host, sandbox: `/${path.relative(this.worktree, host)}` };
  }

  /**
   * Run a command as the agent. Every command of the agent goes through here.
   * The operation ledger makes a repeated command a replay instead of a second
   * side effect - the reconciliation of a crash after a side effect.
   */
  async execute(command, stdin = undefined) {
    // The stdin belongs to the operation: two writes of the same command with a
    // different content are two operations.
    const opId = createHash('sha256')
      .update(command)
      .update('\0')
      .update(stdin ?? '')
      .digest('hex')
      .slice(0, 16);
    const recorded = this.readLedger(opId);
    if (recorded) {
      this.commands.push({ command, opId, replayed: true });
      return { output: recorded.output, exitCode: recorded.exitCode, truncated: false };
    }

    this.running = command;
    const result = await this.run(command, stdin);
    this.running = null;
    this.writeLedger(opId, { command, ...result });
    this.commands.push({ command, opId, exitCode: result.exitCode, replayed: false });
    if (this.killSelfAfterCommands && this.commands.length === this.killSelfAfterCommands) {
      // The side effect happened, the checkpoint of the graph did not: the host dies here.
      process.kill(process.pid, 'SIGKILL');
    }
    const needles = this.killSelfAfterCommandIncludes
      .split(',')
      .map((needle) => needle.trim())
      .filter(Boolean);
    if (needles.length > 0 && needles.every((needle) => command.includes(needle))) {
      // The side effect happened, the checkpoint of the graph did not: the host dies here.
      process.kill(process.pid, 'SIGKILL');
    }
    return result;
  }

  run(command, stdin = undefined) {
    return new Promise((resolve) => {
      // The command runs in the session of the agent account: its process group
      // is recorded from inside, so a timeout can take the whole group down.
      const pgidFile = `/tmp/deepagents-spike-${process.pid}-${this.counter++}.pgid`;
      const wrapped = `awk '{print $5}' /proc/self/stat > ${shellQuote(pgidFile)}; ${command}`;
      const child = spawn('agent-account', ['run', '--', '/bin/sh', '-c', wrapped], {
        cwd: this.worktree,
        env: AGENT_ENV,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
      let stdout = '';
      let stderr = '';
      let truncated = false;
      let settled = false;
      const finish = (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({ output: `${stdout}${stderr}`, exitCode: code, truncated });
      };
      // The cleanup of a timed-out command must be finished before the caller
      // sees the result - a leftover process would outlive the answer.
      let cleanup = Promise.resolve();
      const timer = setTimeout(() => {
        truncated = true;
        cleanup = this.killGroup(pgidFile);
      }, this.timeoutMs);
      // An abort of the run must take the command down with it.
      const onAbort = () => {
        truncated = true;
        cleanup = this.killGroup(pgidFile).then(() => finish(null));
      };
      if (this.signal) {
        if (this.signal.aborted) {
          onAbort();
        } else {
          this.signal.addEventListener('abort', onAbort, { once: true });
        }
      }
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.length > MAX_OUTPUT) {
          truncated = true;
          stdout = stdout.slice(0, MAX_OUTPUT);
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        if (stderr.length > MAX_OUTPUT) {
          truncated = true;
          stderr = stderr.slice(0, MAX_OUTPUT);
        }
      });
      child.on('exit', (code) => {
        // A background process keeps the pipe open: do not wait for it.
        setTimeout(() => cleanup.then(() => finish(code)), 250);
      });
      child.on('error', (error) => {
        stderr += `${error.message}\n`;
        finish(null);
      });
      if (stdin !== undefined) {
        child.stdin.end(stdin);
      } else {
        child.stdin.end();
      }
    });
  }

  /**
   * Take the process group of a timed-out command down. The developer cannot
   * signal a process of the agent, so the agent does it itself.
   */
  async killGroup(pgidFile) {
    // The agent kills its own process group - the developer may not (EPERM).
    // Every command has its own pgid file: two cleanups do not interfere.
    await this.raw(
      `pgid=$(cat ${shellQuote(pgidFile)} 2>/dev/null); [ -n "\${pgid}" ] && /bin/kill -9 -"\${pgid}" || true`,
    );
  }

  /** A command of the agent without the ledger and without the recursion of the cleanup. */
  raw(command, timeoutMs = 5_000) {
    return new Promise((resolve) => {
      const child = spawn('agent-account', ['run', '--', '/bin/sh', '-c', command], {
        cwd: this.worktree,
        env: AGENT_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.on('data', (chunk) => {
        output += chunk;
      });
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ output, exitCode: code, truncated: false });
      });
    });
  }

  ledgerPath(opId) {
    return path.join(this.ledgerDir, `${opId}.json`);
  }

  readLedger(opId) {
    try {
      return JSON.parse(fs.readFileSync(this.ledgerPath(opId), 'utf8'));
    } catch {
      return null;
    }
  }

  writeLedger(opId, entry) {
    fs.mkdirSync(this.ledgerDir, { recursive: true });
    fs.writeFileSync(this.ledgerPath(opId), JSON.stringify(entry));
  }

  async ls(sandboxPath) {
    let target;
    try {
      target = this.resolve(sandboxPath);
    } catch (error) {
      return { error: error.message };
    }
    const result = await this.execute(
      `find -- ${shellQuote(target.host)} -maxdepth 1 -mindepth 1 -printf '%y\\t%s\\t%T@\\t%P\\n'`,
    );
    if (result.exitCode !== 0) {
      return { error: result.output.trim() || 'ls failed' };
    }
    return {
      files: result.output
        .split('\n')
        .filter(Boolean)
        .map((line) => this.toFile(target, line)),
    };
  }

  toFile(target, line) {
    const [type, size, mtime, name] = line.split('\t');
    return {
      path: `${target.sandbox === '/' ? '' : target.sandbox}/${name}`,
      is_dir: type === 'd',
      size: Number(size),
      modified_at: new Date(Number(mtime) * 1000).toISOString(),
    };
  }

  async read(sandboxPath, offset = 0, limit = 500) {
    let target;
    try {
      target = this.resolve(sandboxPath);
    } catch (error) {
      return { error: error.message };
    }
    const result = await this.execute(`cat -- ${shellQuote(target.host)}`);
    if (result.exitCode !== 0) {
      return { error: result.output.trim() || 'read failed' };
    }
    const lines = result.output.split('\n');
    const totalLines = lines.length;
    return {
      content: lines.slice(offset, offset + limit).join('\n'),
      mimeType: 'text/plain',
      totalLines,
      startLine: offset + 1,
      endLine: Math.min(offset + limit, totalLines),
      nextOffset: offset + limit < totalLines ? offset + limit : undefined,
    };
  }

  async readRaw(sandboxPath) {
    let target;
    try {
      target = this.resolve(sandboxPath);
    } catch (error) {
      return { error: error.message };
    }
    const result = await this.execute(`base64 -w0 -- ${shellQuote(target.host)}`);
    if (result.exitCode !== 0) {
      return { error: result.output.trim() || 'read failed' };
    }
    return {
      content: Uint8Array.from(Buffer.from(result.output.trim(), 'base64')),
      mimeType: 'application/octet-stream',
    };
  }

  async write(sandboxPath, content) {
    let target;
    try {
      target = this.resolve(sandboxPath);
    } catch (error) {
      return { error: error.message };
    }
    const result = await this.execute(`cat > ${shellQuote(target.host)}`, content);
    if (result.exitCode !== 0) {
      return { error: result.output.trim() || 'write failed' };
    }
    return { path: target.sandbox };
  }

  async edit(sandboxPath, oldString, newString, replaceAll = false) {
    // The whole file: a partial read would write back a truncated file.
    const current = await this.read(sandboxPath, 0, Number.MAX_SAFE_INTEGER);
    if (current.error) {
      return { error: current.error };
    }
    const text = current.content ?? '';
    const occurrences = text.split(oldString).length - 1;
    if (occurrences === 0) {
      return { error: 'old string not found' };
    }
    const next = replaceAll
      ? text.split(oldString).join(newString)
      : text.replace(oldString, newString);
    const written = await this.write(sandboxPath, next);
    if (written.error) {
      return { error: written.error };
    }
    return { path: written.path, occurrences };
  }

  async grep(pattern, sandboxPath = null, glob = null, maxCount = null) {
    let target;
    try {
      target = this.resolve(sandboxPath ?? '/');
    } catch (error) {
      return { error: error.message };
    }
    const include = glob ? `--include=${shellQuote(glob)} ` : '';
    const result = await this.execute(
      `grep -rn --binary-files=without-match -F ${include}-- ${shellQuote(pattern)} ${shellQuote(target.host)} || true`,
    );
    const matches = result.output
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf(':');
        const rest = line.slice(at + 1);
        const at2 = rest.indexOf(':');
        return {
          path: `/${path.relative(this.worktree, line.slice(0, at))}`,
          line: Number(rest.slice(0, at2)),
          text: rest.slice(at2 + 1),
        };
      });
    const limit = maxCount ?? matches.length;
    return { matches: matches.slice(0, limit), truncated: matches.length > limit };
  }

  async glob(pattern, sandboxPath = '/') {
    let target;
    try {
      target = this.resolve(sandboxPath);
    } catch (error) {
      return { error: error.message };
    }
    const result = await this.execute(
      `find -- ${shellQuote(target.host)} -mindepth 1 -printf '%y\\t%s\\t%T@\\t%P\\n'`,
    );
    const files = result.output
      .split('\n')
      .filter(Boolean)
      .map((line) => this.toFile(target, line))
      .filter((file) => micromatch.isMatch(file.path, pattern, { dot: true }));
    return { files };
  }

  async delete(sandboxPath) {
    let target;
    try {
      target = this.resolve(sandboxPath);
    } catch (error) {
      return { error: error.message };
    }
    const result = await this.execute(`rm -rf -- ${shellQuote(target.host)}`);
    if (result.exitCode !== 0) {
      return { error: result.output.trim() || 'delete failed' };
    }
    return { path: target.sandbox };
  }
}
