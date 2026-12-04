import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const AGENT_GROUP = 'agent-dev';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function groupId() {
  const line = execFileSync('getent', ['group', AGENT_GROUP], { encoding: 'utf8' }).trim();
  return Number(line.split(':')[2]);
}

/**
 * Give the agent account access to a tree: the group gets it, new files keep
 * it (setgid) and the developer keeps the ownership.
 */
export function applyGrants(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      fs.chownSync(full, -1, groupId());
      fs.chmodSync(full, 0o2775);
      applyGrants(full);
    } else {
      fs.chownSync(full, -1, groupId());
      const executable = (fs.statSync(full).mode & 0o111) !== 0;
      fs.chmodSync(full, executable ? 0o775 : 0o664);
    }
  }
  fs.chownSync(root, -1, groupId());
  fs.chmodSync(root, 0o2775);
}

const FIXTURE = {
  'src/reverse.mjs': `export function reverse(text) {
  throw new Error('not implemented');
}
`,
  'test/reverse.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';

import { reverse } from '../src/reverse.mjs';

test('reverse returns the reversed string', () => {
  assert.equal(reverse('abc'), 'cba');
  assert.equal(reverse(''), '');
});
`,
  'scripts/append-tick.mjs': `import fs from 'node:fs';
import path from 'node:path';

fs.mkdirSync('notes', { recursive: true });
fs.appendFileSync(path.join('notes', 'tick.log'), 'tick\\n');
console.log('tick appended');
`,
  'README.md': `# Reverse

The function \`reverse(text)\` in \`src/reverse.mjs\` is not implemented.

Make the test in \`test/reverse.test.mjs\` pass. The test runs with:

    node --test
`,
};

/** A disposable git repository with a small failing test - the task of the agent. */
export function createDisposableWorktree(root, label) {
  fs.mkdirSync(root, { recursive: true });
  const upstream = path.join(root, 'upstream');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(upstream, { recursive: true });

  for (const [name, content] of Object.entries(FIXTURE)) {
    const file = path.join(upstream, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  git(upstream, ['init', '-q', '-b', 'main']);
  git(upstream, ['add', '.']);
  git(upstream, [
    '-c',
    'user.name=spike',
    '-c',
    'user.email=spike@local',
    'commit',
    '-q',
    '-m',
    'fixture: reverse is not implemented',
  ]);
  git(upstream, ['worktree', 'add', '-q', '-b', `spike/${label}`, worktree]);

  applyGrants(upstream);
  applyGrants(worktree);

  return { upstream, worktree };
}
