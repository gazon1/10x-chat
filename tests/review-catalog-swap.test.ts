import { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/** The directory that is swapped for a link, and the directory it points to. */
const swap = vi.hoisted(() => ({ target: '', outside: '', seen: 0 }));

// The loader inspects the directory of the definitions, reads its entries and
// only then resolves it. The seam is the resolution: the directory is
// replaced by a link exactly there, and the loader must notice.
//
// The first resolution of the path belongs to the walk that refuses a link in
// the middle; the second one is the resolution of the loader itself — the
// window the finding names.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realpathSync = actual.realpathSync as unknown as (
    p: import('node:fs').PathLike,
    ...rest: unknown[]
  ) => string;
  return {
    ...actual,
    default: actual,
    realpathSync: (p: import('node:fs').PathLike, ...rest: unknown[]) => {
      const target = String(p);
      if (target === swap.target && swap.target !== '') {
        swap.seen += 1;
        if (swap.seen === 2) {
          const moved = `${target}.moved`;
          renameSync(target, moved);
          symlinkSync(swap.outside, target);
        }
      }
      return realpathSync(p, ...rest);
    },
  };
});

const { loadReviewCatalog } = await import('../src/pipeline/catalog.js');

const USER_PROMPT = `version: 1
id: security
stage: correctness
instructions: Look for security defects.
`;

describe('the catalog of the review definitions', () => {
  it('refuses a directory of definitions that is replaced by a link while it is read', () => {
    const home = mkdtempSync(path.join(tmpdir(), '10x-chat-review-swap-'));
    const dir = path.join(home, 'review', 'prompts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'security.yaml'), USER_PROMPT);

    // The link points outside of the home: the definitions of the user would
    // live wherever the link points, and the containment test of the loader
    // would hold nothing — the root would be the directory of the link.
    const outside = mkdtempSync(path.join(tmpdir(), '10x-chat-review-outside-'));
    writeFileSync(path.join(outside, 'security.yaml'), USER_PROMPT);
    swap.target = dir;
    swap.outside = outside;
    swap.seen = 0;

    expect(() => loadReviewCatalog({ home })).toThrow(/was replaced while it was read/);
  });
});
