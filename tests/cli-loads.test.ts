import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * What the CLI really imports.
 *
 * The deferred commands exist so that a run which never touches one never pays
 * for it: the review command pulls in the catalog, a YAML parser, the schema
 * library and the JSON Schema of every stage. A test of `deferredCommandOf()`
 * proves the name is found; it proves nothing about what the process read. So
 * the CLI is started for real, with a hook on the resolution of every module,
 * and the test asserts on the files that were loaded.
 *
 * The hook is a file of the test directory: it is a load-time seam of Node,
 * not a mock of the command, and the CLI it measures is the entry point the
 * package ships.
 */

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'bin', 'cli.ts');
const TSX_LOADER = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const HOOK = path.join(import.meta.dirname, 'fixtures', 'module-load-log.mjs');

let dir: string;
let nextLog = 0;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-loads-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Run the CLI and return the modules it loaded, as paths of the checkout. */
async function loadsOf(args: string[]): Promise<{ output: string; loaded: string[] }> {
  nextLog += 1;
  const log = path.join(dir, `loads-${nextLog}.log`);
  const child = spawn(
    process.env.NODE_BINARY ?? 'node',
    ['--import', TSX_LOADER, '--import', HOOK, CLI_ENTRY, ...args],
    { cwd: REPO_ROOT, env: { ...process.env, CLI_LOAD_LOG: log } },
  );
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    output += String(chunk);
  });
  const code = await new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (value) => resolve(value ?? -1));
  });
  const text = await readFile(log, 'utf8').catch(() => '');
  const loaded = text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      try {
        return path.relative(REPO_ROOT, new URL(line).pathname);
      } catch {
        return line;
      }
    });
  return { output: `${code}\n${output}`, loaded };
}

/** The files of the review pipeline a process loaded. */
function reviewPipelineFiles(loaded: string[]): string[] {
  return loaded.filter(
    (file) => file.startsWith('src/pipeline/') || file.startsWith('src/cli/review'),
  );
}

/** Whether the process loaded the review pipeline. */
function loadedReviewPipeline(loaded: string[]): boolean {
  return reviewPipelineFiles(loaded).length > 0;
}

/** What the process loaded of the review pipeline, for a message. */
function whatLoaded(loaded: string[]): string {
  const files = reviewPipelineFiles(loaded);
  return files.length === 0 ? 'nothing of the review pipeline' : files.join(', ');
}

describe('the modules the CLI loads', () => {
  it('loads no review pipeline for the version', async () => {
    // The cheapest command of the CLI: a run that asks for the version must
    // not read the catalog, the YAML parser or the schema library.
    const { output, loaded } = await loadsOf(['--version']);
    // The exit code first: a process that failed before importing anything
    // would satisfy every assertion about what it did not load.
    expect(output.startsWith('0\n'), output.slice(0, 200)).toBe(true);
    expect(output).toContain('0.');
    expect(loadedReviewPipeline(loaded), whatLoaded(loaded)).toBe(false);
    expect(loaded.some((file) => file.includes('node_modules/zod'))).toBe(false);
    // And the hook did observe the process: a run that loaded nothing at all
    // would pass the assertion above for the wrong reason.
    expect(loaded.length).toBeGreaterThan(10);
    expect(loaded.some((file) => file.endsWith('src/bin/cli.ts'))).toBe(true);
  });

  it('loads no review pipeline for the help of the CLI', async () => {
    const { loaded, output } = await loadsOf(['--help']);
    expect(output.startsWith('0\n'), output.slice(0, 200)).toBe(true);
    expect(loadedReviewPipeline(loaded), whatLoaded(loaded)).toBe(false);
    expect(loaded.some((file) => file.includes('node_modules/zod'))).toBe(false);
  });

  it('loads the review command for its own run', async () => {
    // The other direction of the same check: the review command does load the
    // pipeline, so the test above is about the command and not about the
    // hook failing to observe anything.
    const { loaded, output } = await loadsOf(['review', '--help']);
    expect(loadedReviewPipeline(loaded), whatLoaded(loaded)).toBe(true);
    expect(loaded.some((file) => file.includes('node_modules/zod'))).toBe(true);
    expect(output.startsWith('0\n'), output.slice(0, 200)).toBe(true);
  });

  it('loads the review command for its help through the built-in help', async () => {
    // `help review` asks for the help of the command, and the help of a
    // command is the command: a placeholder would print a usage line without
    // its options.
    const { loaded, output } = await loadsOf(['help', 'review']);
    expect(loadedReviewPipeline(loaded), whatLoaded(loaded)).toBe(true);
    // The same two facts as the run of the command: the pipeline and the
    // schema library, because the help of a command is the command.
    expect(loaded.some((file) => file.includes('node_modules/zod'))).toBe(true);
    // The process has to have succeeded: a run that died before it loaded
    // anything would be a weaker test dressed as a passing one.
    expect(output.startsWith('0\n'), output.slice(0, 200)).toBe(true);
  });
});
