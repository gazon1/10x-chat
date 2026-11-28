import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.join(import.meta.dirname, '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts', 'copy-assets.mjs');

/** A build elsewhere — the script takes the root of the built tree. */
function buildRoot(): string {
  return mkdtempSync(path.join(tmpdir(), '10x-chat-assets-'));
}

describe('the copy of the packaged definitions', () => {
  it('copies the definitions into a custom output directory', () => {
    const out = buildRoot();
    execFileSync(process.execPath, [SCRIPT, out], { cwd: REPO_ROOT, stdio: 'ignore' });
    expect(existsSync(path.join(out, 'pipeline', 'builtin', 'profiles', 'quick.yaml'))).toBe(true);
    expect(existsSync(path.join(out, 'pipeline', 'builtin', 'prompts', 'correctness.yaml'))).toBe(
      true,
    );
  });

  it('removes a definition that is no longer part of the source', () => {
    // The copy merges into its destination: a definition that was deleted or
    // renamed would stay in the build, and the catalog would load a
    // definition that is not part of this version.
    const out = buildRoot();
    const stale = path.join(out, 'pipeline', 'builtin', 'prompts', 'old-role.yaml');
    mkdirSync(path.dirname(stale), { recursive: true });
    writeFileSync(stale, 'version: 1\nid: old-role\nstage: correctness\ninstructions: gone\n');
    execFileSync(process.execPath, [SCRIPT, out], { cwd: REPO_ROOT, stdio: 'ignore' });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(path.join(out, 'pipeline', 'builtin', 'prompts', 'correctness.yaml'))).toBe(
      true,
    );
  });

  it('refuses to clean the source of the definitions', () => {
    // A destination that overlaps the source is a mistake of the caller: the
    // cleanup must not take the definitions of the repository with it.
    let failure: unknown;
    try {
      execFileSync(process.execPath, [SCRIPT, path.join(REPO_ROOT, 'src', 'pipeline')], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
      });
    } catch (caught) {
      failure = caught;
    }
    expect(failure).toBeDefined();
    expect(String((failure as { stderr?: string }).stderr ?? '')).toContain('refusing to clean');
    expect(
      existsSync(path.join(REPO_ROOT, 'src', 'pipeline', 'builtin', 'profiles', 'quick.yaml')),
    ).toBe(true);
  });
});
