import { mkdtemp, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureWorkspaceRoot,
  ownerOfPath,
  WORKSPACE_ENV,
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
});
