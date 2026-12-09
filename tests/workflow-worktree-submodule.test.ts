import { execFile } from 'node:child_process';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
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

/**
 * A git that finds the directory of a submodule replaced by a link.
 *
 * The worktree is moved aside before the removal reads the submodules of it,
 * and the window between the inspection and the removal is a window: a
 * process that replaces the directory of a submodule with a link to a
 * repository somewhere else makes the removal empty THAT repository — the
 * git of the submodule is asked to remove the files of its worktree, and the
 * worktree is a link now.
 *
 * The fake git swaps the directory when it is asked about the work-tree of a
 * submodule, and it swaps it once: the removal must find the link and
 * refuse.
 */
async function gitThatReplacesTheDirectoryOfASubmoduleWithALink(
  target: string,
): Promise<() => void> {
  const { stdout: found } = await execFileAsync('which', ['git']);
  const real = String(found).trim();
  const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-fake-git-'));
  const bin = path.join(dir, 'git');
  await writeFile(
    bin,
    [
      '#!/bin/sh',
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$prev" = "--work-tree" ]; then',
      '    case "$a" in',
      '      */sub)',
      '        if [ ! -L "$a" ]; then',
      '          rm -rf "$a"',
      "          ln -s '" + target + '\' "$a"',
      '        fi',
      '        ;;',
      '    esac',
      '  fi',
      '  prev="$a"',
      'done',
      'exec ' + real + ' "$@"',
      '',
    ].join('\n'),
    'utf-8',
  );
  await chmod(bin, 0o755);
  const before = process.env.PATH;
  process.env.PATH = dir + ':' + (before ?? '');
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

  it('does not empty a repository that took the place of a submodule', async () => {
    // The window between the inspection of the checkout and the removal of
    // the files of a submodule is a window: a process that replaces the
    // directory of the submodule with a link to a repository somewhere else
    // makes the removal empty THAT repository — the git of the submodule is
    // asked to remove the files of its worktree, and the worktree is a link
    // now. The removal reads where the directory REALLY is, right before it
    // removes anything, and it refuses.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const { repo, worktree } = await repositoryWithSubmodule(dir);
    const outside = path.join(dir, 'outside');
    await mkdir(outside, { recursive: true });
    await gitIn(outside, 'init', '--initial-branch=main');
    await writeFile(path.join(outside, 'precious.txt'), 'mine\n', 'utf-8');
    // A file with the name of a tracked file of the submodule: the removal
    // that follows the link removes the files of the submodule, and it finds
    // this one under that name.
    await writeFile(path.join(outside, 'inner.txt'), 'inner\n', 'utf-8');
    await gitIn(outside, 'add', '.');
    await gitIn(outside, 'commit', '-m', 'the repository of the developer');
    const restore = await gitThatReplacesTheDirectoryOfASubmoduleWithALink(outside);
    try {
      await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
        /is a link, not a directory/,
      );
    } finally {
      restore();
    }

    // The repository of the developer is whole: its file is there, and the
    // git of it still knows it.
    expect(await readFile(path.join(outside, 'precious.txt'), 'utf-8')).toBe('mine\n');
    expect(await readFile(path.join(outside, 'inner.txt'), 'utf-8')).toBe('inner\n');
    expect(await gitIn(outside, 'ls-files')).toContain('precious.txt');
    // The worktree of the workflow is kept, and so is its registration: the
    // state of it can be inspected and the removal can be tried again.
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

  it('does not follow a submodule that is a link to a repository outside of the checkout', async () => {
    // The path of the submodule is inside the checkout — and the directory
    // of it is a LINK to a repository somewhere else. A removal that follows
    // the link empties the repository of somewhere else: the files of the
    // developer are deleted by a git of another repository. The link is a
    // doubt then: the state of the checkout is not known, and the removal
    // refuses.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const outside = path.join(dir, 'outside');
    await mkdir(outside, { recursive: true });
    await gitIn(outside, 'init', '--initial-branch=main');
    await writeFile(path.join(outside, 'precious.txt'), 'mine\n', 'utf-8');
    await gitIn(outside, 'add', '.');
    await gitIn(outside, 'commit', '-m', 'the repository of the developer');
    const outsideSha = await gitIn(outside, 'rev-parse', 'HEAD');

    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await writeFile(
      path.join(repo, '.gitmodules'),
      ['[submodule "escape"]', '\tpath = escape', '\turl = ../outside', ''].join('\n'),
      'utf-8',
    );
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'the submodule');
    // The index holds the link of the submodule: the git of the parent knows
    // it as a submodule, and the directory of it is the link below.
    await gitIn(repo, 'update-index', '--add', '--cacheinfo', `160000,${outsideSha},escape`);
    await gitIn(repo, 'commit', '-m', 'the link of the submodule');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    // The worktree of the git holds the empty directory of the submodule: it
    // is a LINK to the repository outside of it now.
    await rm(path.join(worktree, 'escape'), { recursive: true, force: true });
    await symlink(outside, path.join(worktree, 'escape'), 'dir');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(/not known/);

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

/**
 * The removal of a worktree that holds something the checkout does not own.
 *
 * The index of a checkout holds a submodule as a LINK: the checkout owns it,
 * and the removal of the checkout empties it. A path that is only DECLARED
 * in `.gitmodules` is a directory the checkout does not own — it is read,
 * and it is never emptied. A path that leads OUTSIDE of the checkout is a
 * directory of somewhere else, and the state of it is not known.
 */
describe('the removal of a worktree that holds a directory of its own', () => {
  it('does not follow a submodule that is declared under a link to a repository outside', async () => {
    // The checkout holds a LINK to the repository of the developer, and the
    // declaration of a submodule names a path under that link: the path is
    // inside the checkout on paper, and it is a directory of somewhere else
    // on disk. The removal reads where the path REALLY is, and it refuses.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const outside = path.join(dir, 'outside');
    await mkdir(path.join(outside, 'project'), { recursive: true });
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
      ['[submodule "under"]', '\tpath = external/project', '\turl = ../outside', ''].join('\n'),
      'utf-8',
    );
    // The link is a part of the checkout: the state of the checkout is
    // clean, and the path under the link is the only thing that is read.
    await symlink(outside, path.join(repo, 'external'), 'dir');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'the declaration under the link');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    await writeFile(path.join(outside, 'project', 'notes.md'), 'mine\n', 'utf-8');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /leads outside of the checkout/,
    );

    // The repository of the developer is whole, and the worktree of the
    // workflow is whole too.
    expect(await readFile(path.join(outside, 'precious.txt'), 'utf-8')).toBe('mine\n');
    expect(await readFile(path.join(outside, 'project', 'notes.md'), 'utf-8')).toBe('mine\n');
    expect(await gitIn(outside, 'ls-files')).toContain('precious.txt');
    expect((await stat(worktree)).isDirectory()).toBe(true);
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).toContain(worktree);
  });

  it('never empties a repository that the checkout does not own', async () => {
    // A repository INSIDE the worktree: it is not a submodule of the
    // checkout — the index of the checkout holds no link to it — and the
    // files of it are the work of the developer. The removal reads it and
    // refuses; it never asks the git of it to remove anything.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const other = path.join(dir, 'other');
    await mkdir(other, { recursive: true });
    await gitIn(other, 'init', '--initial-branch=main');
    await writeFile(path.join(other, 'precious.txt'), 'mine\n', 'utf-8');
    await gitIn(other, 'add', '.');
    await gitIn(other, 'commit', '-m', 'the repository of the developer');

    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await writeFile(
      path.join(repo, '.gitmodules'),
      ['[submodule "clone"]', '\tpath = deps', '\turl = ../other', ''].join('\n'),
      'utf-8',
    );
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'the declaration of the clone');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    // The clone of the developer: a repository inside the worktree, and the
    // index of the checkout holds no link to it.
    await gitIn(worktree, '-c', 'protocol.file.allow=always', 'clone', '--quiet', other, 'deps');

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /holds something that a removal would take with it/,
    );

    expect(await readFile(path.join(worktree, 'deps', 'precious.txt'), 'utf-8')).toBe('mine\n');
    expect(await gitIn(path.join(worktree, 'deps'), 'ls-files')).toContain('precious.txt');
    expect((await stat(worktree)).isDirectory()).toBe(true);
  });

  it('reads the declaration of a submodule with a space in its path', async () => {
    // The git reads `.gitmodules`: a path with a space in it is a path, and
    // the removal knows it — a directory that is declared and that is empty
    // is a submodule that is not initialized, and the removal refuses.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await writeFile(
      path.join(repo, '.gitmodules'),
      ['[submodule "with a space"]', '\tpath = "dependencies/my module"', '\turl = ../x', ''].join(
        '\n',
      ),
      'utf-8',
    );
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'the declaration with a space');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);
    await mkdir(path.join(worktree, 'dependencies', 'my module'), { recursive: true });

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /dependencies\/my module is not initialized/,
    );

    expect((await stat(worktree)).isDirectory()).toBe(true);
    const listed = await nodeWorkflowWorktrees.list(repo);
    expect(listed.map((entry) => entry.path)).toContain(worktree);
  });

  it('refuses when the declaration of the submodules cannot be read', async () => {
    // A `.gitmodules` that the git refuses to read is a doubt: the state of
    // the checkout is not known, and a removal that does not know what it
    // deletes deletes it anyway.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workflow-submodule-'));
    const repo = path.join(dir, 'repo');
    await mkdir(repo, { recursive: true });
    await gitIn(repo, 'init', '--initial-branch=main');
    await writeFile(path.join(repo, 'src.txt'), 'one\n', 'utf-8');
    await writeFile(path.join(repo, '.gitmodules'), 'this is not a config\n', 'utf-8');
    await gitIn(repo, 'add', '.');
    await gitIn(repo, 'commit', '-m', 'the broken declaration');
    const worktree = path.join(dir, 'the-worktree');
    await gitIn(repo, 'worktree', 'add', '--quiet', '-b', 'the-branch', worktree);

    await expect(nodeWorkflowWorktrees.remove(repo, worktree)).rejects.toThrow(
      /the submodules of .* cannot be read/,
    );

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
