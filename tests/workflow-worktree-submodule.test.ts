import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { nodeWorkflowWorktrees } from '../src/workflow/worktree.js';

const execFileAsync = promisify(execFile);

/** Run git and return what it says. */
async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.email=t@example.com', '-c', 'user.name=Test', ...args],
    { cwd },
  );
  return String(stdout).trim();
}

/**
 * The removal of a worktree that holds a submodule.
 *
 * A submodule is a repository of its own: the status of the parent does NOT
 * name what is inside it — an ignored file of a submodule is invisible to the
 * parent — and `git rm` of the parent takes the directory of the submodule
 * with it. The removal reads the submodules, or it removes the work of the
 * developer without knowing it.
 */
describe('the removal of a worktree that holds a submodule', () => {
  /**
   * A repository with a submodule, and a worktree of it.
   *
   * The submodule of the worktree is initialized: a worktree of the git
   * does not initialize it by itself, and an uninitialized submodule is not
   * the state of a checkout.
   */
  async function repositoryWithSubmodule(
    dir: string,
    options: { nested?: boolean; initialize?: boolean } = {},
  ): Promise<{ repo: string; worktree: string }> {
    const inner = path.join(dir, 'inner');
    const repo = path.join(dir, 'repo');
    await mkdir(inner, { recursive: true });
    await mkdir(repo, { recursive: true });
    await gitIn(inner, 'init', '--initial-branch=main');
    await writeFile(path.join(inner, 'inner.txt'), 'inner\n', 'utf-8');
    await writeFile(path.join(inner, '.gitignore'), '*.log\n', 'utf-8');
    await gitIn(inner, 'add', '.');
    await gitIn(inner, 'commit', '-m', 'inner');
    if (options.nested) {
      // A submodule of the submodule: the files of it are invisible to the
      // submodule as well.
      const deepest = path.join(dir, 'deepest');
      await mkdir(deepest, { recursive: true });
      await gitIn(deepest, 'init', '--initial-branch=main');
      await writeFile(path.join(deepest, 'deepest.txt'), 'deepest\n', 'utf-8');
      await writeFile(path.join(deepest, '.gitignore'), '*.log\n', 'utf-8');
      await gitIn(deepest, 'add', '.');
      await gitIn(deepest, 'commit', '-m', 'deepest');
      await gitIn(
        inner,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        '--quiet',
        deepest,
        'nested',
      );
      await gitIn(inner, 'commit', '-m', 'the nested submodule');
    }
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'first');
    await gitIn(
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--quiet',
      inner,
      'sub',
    );
    await gitIn(repo, 'commit', '-m', 'the submodule');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    if (options.initialize !== false) {
      await gitIn(
        worktree,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'update',
        '--init',
        '--recursive',
      );
    }
    return { repo, worktree };
  }

  it('removes a worktree whose submodule is clean', async () => {
    // The submodule holds nothing but the files of its own commit: they are
    // recoverable from that commit, and the removal of the worktree takes
    // the directory of the submodule with it.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const { repo, worktree } = await repositoryWithSubmodule(dir);

    await nodeWorkflowWorktrees.remove(repo, worktree);

    await expect(stat(worktree)).rejects.toThrow();
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).not.toContain(worktree);
  });

  it('does not remove a worktree that holds an ignored file inside a submodule', async () => {
    // The file of the developer is inside a submodule: the status of the
    // parent does not name it, and the removal of the parent takes the
    // directory of the submodule with it. The removal reads the submodule.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const { repo, worktree } = await repositoryWithSubmodule(dir);
    await writeFile(path.join(worktree, 'sub', 'ignored.log'), 'mine\n', 'utf-8');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /holds something that a removal would take with it/,
    );

    // The file of the developer is still there, and so is the worktree and
    // the registration of it.
    expect(await readFile(path.join(worktree, 'sub', 'ignored.log'), 'utf-8')).toBe('mine\n');
    expect((await stat(worktree)).isDirectory()).toBe(true);
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).toContain(worktree);
  });

  it('does not remove a worktree that holds an untracked file inside a submodule', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const { repo, worktree } = await repositoryWithSubmodule(dir);
    await writeFile(path.join(worktree, 'sub', 'notes.md'), 'mine\n', 'utf-8');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /holds something that a removal would take with it/,
    );

    expect(await readFile(path.join(worktree, 'sub', 'notes.md'), 'utf-8')).toBe('mine\n');
    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it('does not remove a worktree that holds a changed file inside a submodule', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const { repo, worktree } = await repositoryWithSubmodule(dir);
    await writeFile(path.join(worktree, 'sub', 'inner.txt'), 'changed\n', 'utf-8');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /holds something that a removal would take with it/,
    );

    expect(await readFile(path.join(worktree, 'sub', 'inner.txt'), 'utf-8')).toBe('changed\n');
    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it('does not remove a worktree that holds an ignored file inside a nested submodule', async () => {
    // The files of a submodule of a submodule are invisible to the parent as
    // well: the inspection goes down to the deepest one.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const { repo, worktree } = await repositoryWithSubmodule(dir, { nested: true });
    await writeFile(path.join(worktree, 'sub', 'nested', 'ignored.log'), 'mine\n', 'utf-8');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /holds something that a removal would take with it/,
    );

    expect(await readFile(path.join(worktree, 'sub', 'nested', 'ignored.log'), 'utf-8')).toBe(
      'mine\n',
    );
    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it('does not remove a worktree whose submodule is not initialized', async () => {
    // A submodule that is not initialized holds nothing — but the state of it
    // is not the state of a checkout, and the removal does not remove what it
    // cannot account for.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    // The submodule of the worktree is never initialized: the worktree of a
    // git does not initialize it by itself.
    const { repo, worktree } = await repositoryWithSubmodule(dir, { initialize: false });

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /is not initialized/,
    );

    expect((await stat(worktree)).isDirectory()).toBe(true);
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).toContain(worktree);
  });

  it('keeps the files of the developer when the removal of a submodule is refused', async () => {
    // The refusal happens before anything is moved or deleted: the worktree,
    // the files of the developer and the registration of the git are all
    // there, and the state of it can be inspected.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const { repo, worktree } = await repositoryWithSubmodule(dir);
    await writeFile(path.join(worktree, 'sub', 'ignored.log'), 'mine\n', 'utf-8');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow();

    expect(await readFile(path.join(worktree, 'sub', 'ignored.log'), 'utf-8')).toBe('mine\n');
    expect((await stat(path.join(worktree, 'sub', 'inner.txt'))).isFile()).toBe(true);
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).toContain(worktree);
  });
});
