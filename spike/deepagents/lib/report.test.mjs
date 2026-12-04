import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { makeSanitizer } from './report.mjs';

test('the paths of the machine are replaced by their role', () => {
  const root = path.join(os.tmpdir(), 'spike-work');
  const sanitize = makeSanitizer([root]);
  const out = sanitize({
    worktree: path.join(root, 'abc', 'worktree'),
    config: path.join(os.homedir(), '.minimax', 'config.yaml'),
    nested: [{ file: path.join(os.tmpdir(), 'checkpoints.sqlite') }],
    count: 42,
  });

  assert.equal(out.worktree, '<spike-work>/abc/worktree');
  assert.equal(out.config, '~/.minimax/config.yaml');
  assert.equal(out.nested[0].file, '<tmp>/checkpoints.sqlite');
  assert.equal(out.count, 42);
  // Nothing of the machine is left in the report.
  assert.ok(!JSON.stringify(out).includes(os.homedir()));
  assert.ok(!JSON.stringify(out).includes(os.tmpdir()));
});
