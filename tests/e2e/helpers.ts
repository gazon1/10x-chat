import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
export const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'bin', 'cli.ts');
/**
 * The loader of TypeScript — an absolute path, so the CLI starts in any
 * directory: the resolution of a bare `tsx` follows the working directory.
 */
export const TSX_LOADER = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout and stderr together — the CLI writes some errors to stderr. */
  output: string;
}

/** Colors would break the assertions on the output of the CLI. */
const ANSI_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

export function stripAnsi(value: string): string {
  return value.replace(ANSI_PATTERN, '');
}

/**
 * Run the CLI from the sources.
 *
 * The CLI is started with `node --import tsx`, so the suite exercises the real
 * entry point (the same code the built `dist/` runs) without needing a build
 * step first.
 *
 * A variable of `env` whose value is `undefined` is **removed** from the
 * environment of the child — the tests use it to take a variable of the
 * parent (the forced file store of `tests/setup.ts`) away.
 *
 * @param input what is written to the stdin of the CLI (and closed)
 * @param options `cwd` — the directory the command runs in;
 *   `interruptAfterMs` — the time in milliseconds after which the CLI is
 *   interrupted with SIGINT (a run that must cancel its request);
 *   `interruptWhenFile` — the file whose appearance interrupts the CLI
 */
export function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = {},
  input?: string,
  options: { cwd?: string; interruptAfterMs?: number; interruptWhenFile?: string } = {},
): Promise<CliResult> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key];
  }

  return new Promise((resolve, reject) => {
    const child = spawn(
      process.env.NODE_BINARY ?? 'node',
      ['--import', TSX_LOADER, CLI_ENTRY, ...args],
      {
        cwd: options.cwd ?? REPO_ROOT,
        env: childEnv,
      },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const clean = (value: string) => stripAnsi(value);
      const out = clean(stdout);
      const err = clean(stderr);
      resolve({ code: code ?? -1, stdout: out, stderr: err, output: out + err });
    });
    if (options.interruptWhenFile !== undefined) {
      // The CLI is interrupted as soon as the file is there: a test that
      // interrupts a run must not interrupt it before it asked anything.
      const file = options.interruptWhenFile;
      const deadline = Date.now() + (options.interruptTimeoutMs ?? 20_000);
      const poll = setInterval(() => {
        const there = existsSync(file);
        if (there || Date.now() > deadline) {
          clearInterval(poll);
          child.kill('SIGINT');
        }
      }, 50);
      poll.unref();
    } else if (options.interruptAfterMs !== undefined) {
      const timer = setTimeout(() => {
        child.kill('SIGINT');
      }, options.interruptAfterMs);
      timer.unref();
    }
    if (input !== undefined) {
      child.stdin.end(input);
    }
  });
}

/**
 * A throwaway data directory, so a test run never touches the real profile.
 */
export async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-e2e-'));
  try {
    return await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/**
 * The root of the fixtures of the suite — a directory the trust check of a
 * program accepts.
 *
 * The backend refuses a CLI that another user may replace, and the check
 * walks the chain of the directories of the path: the temporary directory of
 * the machine is world-writable, so a fake CLI there is refused for a reason
 * that has nothing to do with the scenario. The fixtures live under `build/`
 * instead — in the tree of the repository, where no directory of the chain
 * is writable by another user.
 */
const FIXTURES = path.join(REPO_ROOT, 'build');

/** The directories of the fixtures — removed when the scenario ends. */
const toolchains: string[] = [];

/**
 * A directory of a fake CLI — under the tree of the repository.
 *
 * The `package.json` of the directory marks the fake as CommonJS: the
 * package of the repository declares `type: module`, and a stub that Node
 * loads as an ES module has no `require`.
 */
export async function toolchainDir(): Promise<string> {
  await mkdir(FIXTURES, { recursive: true });
  const dir = await mkdtemp(path.join(FIXTURES, '10x-chat-e2e-bin-'));
  await writeFile(path.join(dir, 'package.json'), '{"type":"commonjs"}\n', 'utf-8');
  toolchains.push(dir);
  return dir;
}

/**
 * Remove the directories of the fixtures.
 */
export async function removeToolchainDirs(): Promise<void> {
  await Promise.all(toolchains.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}
