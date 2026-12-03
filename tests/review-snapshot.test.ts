import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadReviewCatalog } from '../src/pipeline/catalog.js';
import { buildDefinitionSnapshot } from '../src/pipeline/snapshot.js';
import type { ReviewRole } from '../src/pipeline/types.js';

/**
 * The snapshot of the configuration of a run.
 *
 * It is resolved once, before the first request of the run, and it is frozen:
 * a definition that changes under a running review does not change the review.
 * The freeze is a promise about the whole value — a stage, a prompt and the
 * coverage are values of it too.
 */
describe('the snapshot of the configuration of a run', () => {
  it('is frozen all the way down', () => {
    const catalog = loadReviewCatalog({ includeUser: false });
    const snapshot = buildDefinitionSnapshot(catalog, 'standard');

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.stages)).toBe(true);
    expect(Object.isFrozen(snapshot.stages[0])).toBe(true);
    expect(Object.isFrozen(snapshot.prompts)).toBe(true);
    expect(Object.isFrozen(snapshot.prompts[0])).toBe(true);
    expect(Object.isFrozen(snapshot.coverage)).toBe(true);
    expect(Object.isFrozen(snapshot.coverage.roles)).toBe(true);

    // A consumer that could rewrite the snapshot would change what the run
    // asked for — and the hash of it would no longer describe it.
    expect(() => {
      (snapshot.stages[0] as { id: string }).id = 'other';
    }).toThrow(TypeError);
    expect(() => {
      (snapshot.prompts[0] as { instructions: string }).instructions = 'other';
    }).toThrow(TypeError);
    expect(() => {
      (snapshot.coverage as { verification: boolean }).verification = false;
    }).toThrow(TypeError);
    expect(() => {
      (snapshot.coverage.roles as ReviewRole[]).push('architecture');
    }).toThrow(TypeError);
  });

  it('does not share the coverage of the catalog it was resolved from', () => {
    const catalog = loadReviewCatalog({ includeUser: false });
    const snapshot = buildDefinitionSnapshot(catalog, 'standard');
    const profile = catalog.profiles.standard;

    // The coverage of the snapshot is a copy: the snapshot is a value of its
    // own and not a view of the catalog.
    expect(snapshot.coverage).not.toBe(profile?.coverage);
    expect(snapshot.coverage.roles).not.toBe(profile?.coverage.roles);
    expect(snapshot.coverage.roles).toEqual(profile?.coverage.roles);
  });

  it('carries the layer of the repository when it was read', () => {
    const home = mkdtempSync(path.join(tmpdir(), '10x-chat-snapshot-'));
    const worktree = mkdtempSync(path.join(tmpdir(), '10x-chat-snapshot-repo-'));
    mkdirSync(path.join(worktree, '.git'));
    const directory = path.join(worktree, '.agents', '10x-chat', 'review', 'prompts');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'security.yaml'),
      'version: 2\nid: security\nstage: correctness\nrole:\n  title: Repository role\n  objective: From the repository.\nworkflow:\n  - id: step\n    instruction: From the repository.\nboundaries:\n  owns: [own]\n  excludes: [other]\n',
    );

    const catalog = loadReviewCatalog({ home, cwd: worktree, includeProject: true });
    const snapshot = buildDefinitionSnapshot(catalog, 'standard');

    // The snapshot says what the layer of the repository did — a run that
    // reads the report knows it.
    expect(snapshot.project?.root).toBe(worktree);
    expect(snapshot.project?.added).toEqual([{ id: 'security', kind: 'prompts' }]);
    expect(Object.isFrozen(snapshot.project)).toBe(true);
  });

  it('carries no layer of the repository when it was not read', () => {
    const catalog = loadReviewCatalog({ includeUser: false });
    const snapshot = buildDefinitionSnapshot(catalog, 'standard');
    expect(snapshot.project).toBeUndefined();
  });
});
