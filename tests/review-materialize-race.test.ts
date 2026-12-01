import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { materializeBuiltinDefinitions } from '../src/pipeline/materialize.js';

/**
 * The race of two writers of one home.
 *
 * The directory of the definitions is created, and the answer of the creation
 * is not the check: two writers of one home may reach the same directory at
 * the same time, and the second one is told that it is there. The mock below
 * replays that moment — the check says that the directory is not there yet,
 * and it is there by the time it is created — so the race is deterministic and
 * not a matter of timing.
 */
const race = vi.hoisted(() => ({ armed: false, checked: new Set<string>() }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  /** Whether the path is the directory of a layer of definitions. */
  const isDefinitionDir = (target: string): boolean =>
    /[/\\](review|review[/\\](prompts|profiles))$/.test(target);
  return {
    ...actual,
    default: actual,
    existsSync: (target: string) => {
      if (race.armed && isDefinitionDir(target) && !race.checked.has(target)) {
        // The check of this writer runs before the other one creates the
        // directory: it says that the directory is not there.
        race.checked.add(target);
        return false;
      }
      return actual.existsSync(target);
    },
    mkdirSync: (target: string, options?: { mode?: number }) => {
      if (race.armed && isDefinitionDir(target)) {
        // Another writer of the same home created the directory a moment
        // earlier: the creation of this writer answers that it is there.
        actual.mkdirSync(target, options);
        const error: NodeJS.ErrnoException = new Error(
          `EEXIST: file already exists, mkdir '${target}'`,
        );
        error.code = 'EEXIST';
        throw error;
      }
      return actual.mkdirSync(target, options);
    },
  };
});

/** A home of the application with nothing in it. */
function scratchHome(): string {
  return mkdtempSync(path.join(tmpdir(), '10x-chat-race-'));
}

describe('two writers of one home of the application', () => {
  it('lets the second one finish the initialization', () => {
    const home = scratchHome();
    race.armed = true;
    race.checked = new Set<string>();

    // The directory of the definitions is created by another writer while
    // this one is on its way there: the initialization must not fail on it.
    const result = materializeBuiltinDefinitions(home);

    expect(result.written.length).toBeGreaterThan(0);
    const prompts = path.join(home, 'review', 'prompts');
    expect(readdirSync(prompts).length).toBeGreaterThan(0);
    // The copies stay private: the race does not loosen the mode.
    expect(statSync(prompts).mode & 0o777).toBe(0o700);
    for (const entry of readdirSync(prompts)) {
      expect(statSync(path.join(prompts, entry)).mode & 0o777).toBe(0o600);
    }
  });
});
