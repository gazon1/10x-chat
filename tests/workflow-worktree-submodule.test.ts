import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { nodeWorkflowWorktrees } from '../src/workflow/worktree.js';

const execFileAsync = promisify(execFile);

/**
 * A git that cannot read the tracked files of a submodule.
 *
 * The git of the submodule is broken: it cannot say what is tracked in it.
 * The rest of the git is the real one — the repository, the worktree and the
 * files of the developer are the real ones, and only the read of the
 * tracked files of the submodule fails.
 *
 * The function that is returned puts the PATH of the machine back.
 */
async function gitThatCannotListTheTrackedFilesOfASubmodule(): Promise<() => void> {
  const { stdout: found } = await execFileAsync('which', ['git']);
  const real = String(found).trim();
  const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-fake-git-'));
  const bin = path.join(dir, 'git');
  await writeFile(
    bin,
    [
      '#!/bin/sh',
      'for a in "$@"; do',
      '  if [ "$a" = "--git-dir" ]; then',
      '    echo "fatal: the index of the submodule cannot be read" >&2',
      '    exit 128',
      '  fi',
      'done',
      `exec ${real} "$@"`,
      '',
    ].join('\n'),
    'utf-8',
  );
  await chmod(bin, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}:${before ?? ''}`;
  return () => {
    process.env.PATH = before;
  };
}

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

  it('does not remove a worktree whose submodule cannot say what is tracked in it', async () => {
    // The git of the submodule is broken: it cannot read its own index. An
    // error of the git is NOT an empty list of tracked files — the state of
    // the submodule is not known then, and nothing is removed on the word of
    // a git that could not answer: the pointer of the submodule stays, and
    // the files of the developer stay with it.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const { repo, worktree } = await repositoryWithSubmodule(dir);
    const restore = await gitThatCannotListTheTrackedFilesOfASubmodule();
    try {
      await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
        /the tracked files of the submodule sub could not be read/,
      );
    } finally {
      restore();
    }

    // The worktree was moved aside, and it is kept WHOLE: the pointer of the
    // submodule is there, and the files of the submodule with it.
    const quarantine = await quarantineOf(dir);
    expect((await stat(path.join(quarantine, 'sub', '.git'))).isFile()).toBe(true);
    expect((await stat(path.join(quarantine, 'sub', 'inner.txt'))).isFile()).toBe(true);
    // The registration of the worktree is kept too: the worktree can be put
    // back by hand, and the removal can be tried again.
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).toContain(worktree);
  });

  it('does not follow a submodule that is declared outside of the checkout', async () => {
    // `.gitmodules` is a file of the checkout, and it can say anything: a
    // path that leaves the checkout names a directory of somewhere else.
    // A removal that follows it empties the repository of somewhere else —
    // the files of the developer are deleted by a git of another repository.
    // The declaration is a doubt then: the state of the checkout is not
    // known, and the removal refuses.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const outside = path.join(dir, 'outside');
    await mkdir(outside, { recursive: true });
    await gitIn(outside, 'init', '--initial-branch=main');
    await writeFile(path.join(outside, 'precious.txt'), 'mine\n', 'utf-8');
    await gitIn(outside, 'add', '.');
    await gitIn(outside, 'commit', '-m', 'the repository of the developer');

    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await writeFile(
      path.join(repo, '.gitmodules'),
      ['[submodule "escape"]', '\tpath = ../outside', '\turl = ../outside', ''].join('\n'),
      'utf-8',
    );
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'the declaration that escapes');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /declared outside of the checkout/,
    );

    // The repository of the developer is whole: its file is there, and the
    // git of it still knows it.
    expect(await readFile(path.join(outside, 'precious.txt'), 'utf-8')).toBe('mine\n');
    expect(await gitIn(outside, 'ls-files')).toContain('precious.txt');
    // The worktree of the workflow is whole too, and so is its registration.
    expect((await stat(worktree)).isDirectory()).toBe(true);
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).toContain(worktree);
  });
});

/** The quarantine of a removal — the directory the worktree was moved to. */
async function quarantineOf(dir: string): Promise<string> {
  const names = await readdir(dir);
  const quarantine = names.find((name) => name.startsWith('.quarantine-'));
  if (!quarantine) throw new Error('the worktree was not moved aside');
  return path.join(dir, quarantine);
}
