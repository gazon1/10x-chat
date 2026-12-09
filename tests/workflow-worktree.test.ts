import { chmod, mkdir, mkdtemp, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureWorkspaceRoot,
  ownerOfPath,
  WORKSPACE_ENV,
  workspaceOwnerRefusal,
  workspaceParentRefusal,
  workspaceRoot,
  worktreePathOf,
} from '../src/workflow/worktree.js';

/**
 * The tests of the worktrees of the workflows.
 *
 * The worktrees of the workflows belong to the git of the checkout, and
 * they live under one root: the name of the workflow is the name of the
 * directory, and that is the mark of its owner.
 */

describe('the worktrees of the workflows', () => {
  const original = process.env[WORKSPACE_ENV];

  afterEach(() => {
    if (original === undefined) delete process.env[WORKSPACE_ENV];
    else process.env[WORKSPACE_ENV] = original;
  });

  it('keeps the worktrees outside of the home of the developer', () => {
    delete process.env[WORKSPACE_ENV];
    const root = workspaceRoot();

    expect(path.isAbsolute(root)).toBe(true);
    if (process.platform === 'linux') {
      // On Linux the root is under /var/tmp, which is outside of the home of
      // everybody: the account of the agent must never reach the keys and
      // the history of the shell of the developer.
      expect(root).toBe('/var/tmp/10x-chat/worktrees');
      expect(root.startsWith(os.homedir())).toBe(false);
    }
  });

  it('names the root that the host names', () => {
    process.env[WORKSPACE_ENV] = '/tmp/the-workspace';
    expect(workspaceRoot()).toBe('/tmp/the-workspace');
  });

  it('names the worktree of a workflow after the workflow', () => {
    const root = '/tmp/the-workspace';
    const pathOfWorktree = worktreePathOf('issue-59-20260101000000-abcd1234', root);

    expect(pathOfWorktree).toBe(path.join(root, 'issue-59-20260101000000-abcd1234'));
    // The name of the directory is the mark of its owner.
    expect(ownerOfPath(pathOfWorktree, root)).toBe('issue-59-20260101000000-abcd1234');
    // A worktree of somebody else is a worktree of nobody here.
    expect(ownerOfPath('/tmp/another-worktree', root)).toBe('');
    expect(ownerOfPath(path.join(root, 'a', 'b'), root)).toBe('');
    expect(ownerOfPath(root, root)).toBe('');
  });

  it('refuses a root that is not a directory of yours', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workspace-'));
    const link = path.join(dir, 'the-workspace');
    await symlink(dir, link);
    process.env[WORKSPACE_ENV] = link;

    await expect(ensureWorkspaceRoot()).rejects.toThrow(/not a directory of yours/);
  });

  it('brings a root that is already there back to private rights', async () => {
    // The mode of `mkdir` is the mode of a directory it CREATES: a root that
    // is already there keeps the rights it had, and a root that the others
    // may read would let them read the worktrees of the workflows.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workspace-'));
    const root = path.join(dir, 'the-workspace');
    await mkdir(root, { recursive: true, mode: 0o755 });
    await chmod(root, 0o755);
    process.env[WORKSPACE_ENV] = root;

    const ready = await ensureWorkspaceRoot();

    expect(ready).toBe(root);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
  });

  it('refuses a root whose parent the group of the developer may write', async () => {
    // The parent of the root is the way in: a parent that the group of the
    // developer may write would let another member of the group put another
    // directory in the place of the root.
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-workspace-'));
    await chmod(dir, 0o775);
    const root = path.join(dir, 'the-workspace');
    process.env[WORKSPACE_ENV] = root;

    await expect(ensureWorkspaceRoot()).rejects.toThrow(/may be written by the others/);
  });

  it('refuses a root that belongs to another user', () => {
    // The root holds the worktrees of the workflows: a root of another user
    // would let that user read the changes of the Issues of the developer.
    expect(workspaceOwnerRefusal('/tmp/the-workspace', 1000, 1001)).toMatch(
      /belongs to another user/,
    );
    expect(workspaceOwnerRefusal('/tmp/the-workspace', 1000, 1000)).toBeUndefined();
  });

  it('refuses a root whose parent belongs to another user', () => {
    // The OWNER of the parent may replace the root whatever the rights of
    // the parent are: the sticky bit does not stop the owner of a
    // directory from removing the name of another one. The parent must
    // therefore belong to the developer or to root.
    expect(workspaceParentRefusal({ mode: 0o755, uid: 1001 }, 1000)).toMatch(
      /belongs to another user/,
    );
    // The parent of the developer and the parent of root are both good.
    expect(workspaceParentRefusal({ mode: 0o755, uid: 1000 }, 1000)).toBeUndefined();
    expect(workspaceParentRefusal({ mode: 0o755, uid: 0 }, 1000)).toBeUndefined();
    // A parent of another user is a refusal, whatever the rights of it are.
    expect(workspaceParentRefusal({ mode: 0o777, uid: 1001 }, 1000)).toMatch(
      /belongs to another user/,
    );
    // The rights of the parent are refused as well: the others may put
    // another directory in the place of the root.
    expect(workspaceParentRefusal({ mode: 0o777, uid: 1000 }, 1000)).toMatch(
      /may be written by the others/,
    );
    // A sticky parent stops the others — and the ownership of it is still
    // the question of the developer.
    expect(workspaceParentRefusal({ mode: 0o1777, uid: 1000 }, 1000)).toBeUndefined();
    expect(workspaceParentRefusal({ mode: 0o1777, uid: 1001 }, 1000)).toMatch(
      /belongs to another user/,
    );
  });
});
