import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBackend } from '../src/backend/index.js';
import { runReviewPipeline } from '../src/pipeline/review.js';
import type { ReviewContext } from '../src/pipeline/types.js';

// The other writer of a run directory: the test publishes its snapshot in the
// moment the repair takes the broken file away.
const other = vi.hoisted(() => ({
  publish: undefined as ((file: string) => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const publish = other.publish;
      if (publish !== undefined && from.endsWith('definition.json')) {
        other.publish = undefined;
        await publish(from);
      }
      return actual.rename(from, to);
    },
  };
});

const SOURCE = ['export function run(input: string) {', '  return exec(input);', '}'].join('\n');

let home: string;
let repo: string;
let revision: string;
let originalHome: string | undefined;

beforeEach(async () => {
  originalHome = process.env.TEN_X_CHAT_HOME;
  home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-snapshot-'));
  process.env.TEN_X_CHAT_HOME = home;
  repo = await mkdtemp(path.join(os.tmpdir(), '10x-chat-snapshot-repo-'));
  await mkdir(path.join(repo, 'src'), { recursive: true });
  await writeFile(path.join(repo, 'src', 'app.ts'), SOURCE, 'utf-8');
  // The repository is a real one with a commit: the verification reads the
  // files of the revision under review, not the files of the disk.
  await gitIn(repo, 'init', '--initial-branch=main');
  await gitIn(repo, 'add', '.');
  await gitIn(repo, 'commit', '-m', 'first');
  revision = await gitIn(repo, 'rev-parse', 'HEAD');
});

afterEach(async () => {
  other.publish = undefined;
  if (originalHome === undefined) delete process.env.TEN_X_CHAT_HOME;
  else process.env.TEN_X_CHAT_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
  await rm(repo, { recursive: true, force: true });
});

/** The context of a review over the temporary repository. */
function contextOf(): ReviewContext {
  return {
    repoRoot: repo,
    repository: 'owner/name',
    repositoryUrl: 'https://github.com/owner/name',
    pr: 42,
    prUrl: 'https://github.com/owner/name/pull/42',
    title: 'Add the run function',
    baseRef: 'main',
    baseSha: revision,
    headRef: 'feature',
    headSha: revision,
    changedFiles: ['src/app.ts'],
    trackedFiles: ['src/app.ts'],
    deletedFiles: [],
    secretFiles: [],
    diff: '--- a/src/app.ts\n+++ b/src/app.ts\n+export function run() {}',
    diffTruncated: false,
  };
}

/** The answer of a reviewer with no finding. */
function answerWith(): string {
  return JSON.stringify({ findings: [], decisions: [] });
}

/** A backend that answers every reviewer. */
function backend() {
  return createFakeBackend([
    { prompt: '# Independent correctness reviewer', answer: answerWith() },
    { prompt: '# Independent architecture reviewer', answer: answerWith() },
    { prompt: '# Independent tests reviewer', answer: answerWith() },
  ]);
}

describe('the snapshot of the configuration of a run on the disk', () => {
  it('refuses a snapshot that is a link, and never touches the file it names', async () => {
    // A link in the place of the snapshot of a run names a file that is
    // outside the run: the run neither reads it nor changes its permissions.
    const dir = path.join(home, 'reviews', 'linked-run');
    await mkdir(dir, { recursive: true });
    const first = await runReviewPipeline({
      backend: backend(),
      target: { cwd: repo },
      collect: async () => contextOf(),
      profile: 'quick',
      runId: 'linked-run',
      runDir: dir,
    });
    expect(first.definition?.persisted).toBe(true);

    // The snapshot of the run is a link to a file of the user.
    const outside = path.join(home, 'outside.json');
    await rename(path.join(dir, 'definition.json'), outside);
    await chmod(outside, 0o644);
    await symlink(outside, path.join(dir, 'definition.json'));

    const second = await runReviewPipeline({
      backend: backend(),
      target: { cwd: repo },
      collect: async () => contextOf(),
      profile: 'quick',
      runId: 'linked-run',
      runDir: dir,
    });

    // The link is refused: the path of the snapshot of a run holds a file.
    expect(second.definition?.persisted).toBe(false);
    expect(second.definition?.error).toContain('the path is not a file');
    // The file the link names is untouched: its content and its permissions
    // are the ones it had.
    expect((await stat(outside)).mode & 0o777).toBe(0o644);
    expect(await readFile(outside, 'utf-8')).toContain('"profileId": "quick"');
  });

  it('puts back the snapshot that another run published while this run repaired it', async () => {
    // Another writer can publish its snapshot in between the reading of the
    // broken file and the taking of it away. The run that takes the file must
    // not steal that snapshot: it puts it back and refuses to claim the
    // directory.
    const otherDir = path.join(home, 'reviews', 'other-run');
    await mkdir(otherDir, { recursive: true });
    const otherRun = await runReviewPipeline({
      backend: backend(),
      target: { cwd: repo },
      collect: async () => contextOf(),
      profile: 'quick',
      runId: 'other-run',
      runDir: otherDir,
    });
    expect(otherRun.definition?.persisted).toBe(true);
    const otherSnapshot = await readFile(path.join(otherDir, 'definition.json'), 'utf-8');

    const dir = path.join(home, 'reviews', 'repairing-run');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'definition.json'), '{ this is not json', 'utf-8');

    // The other run publishes its snapshot in the moment the repair takes the
    // broken file away.
    other.publish = async (file) => {
      const planted = `${file}.planted`;
      await writeFile(planted, otherSnapshot, 'utf-8');
      await rename(planted, file);
    };

    const run = await runReviewPipeline({
      backend: backend(),
      target: { cwd: repo },
      collect: async () => contextOf(),
      runId: 'repairing-run',
      runDir: dir,
    });

    // The run does not claim a snapshot of another run.
    expect(run.definition?.persisted).toBe(false);
    expect(run.definition?.error).toContain('another run already stored a snapshot');
    // The snapshot of the other run is there: it was taken away and put back,
    // and it was not replaced by the snapshot of this run.
    expect(await readFile(path.join(dir, 'definition.json'), 'utf-8')).toBe(otherSnapshot);
    // Nothing is left behind: neither a temporary file nor a broken file.
    const left = await readdir(dir);
    expect(left.filter((name) => name.startsWith('definition.json.'))).toEqual([]);
  });
});

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { execFile } = await import('node:child_process');
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'user.email=t@example.com', '-c', 'user.name=Test', ...args],
      { cwd },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim())),
    );
  });
}
