import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { inspectReviewCatalog } from '../src/pipeline/catalog.js';

const GUIDE = path.join(import.meta.dirname, '..', 'docs', 'review-custom-pipelines.md');

let home = '';
/** The home of the environment before the test changed it — it is restored, not deleted. */
let previousHome: string | undefined;

/** The YAML blocks of the guide — the definitions it shows. */
async function examplesOfTheGuide(): Promise<string[]> {
  const text = await readFile(GUIDE, 'utf-8');
  const blocks: string[] = [];
  const pattern = /```yaml\n([\s\S]*?)```/g;
  for (const match of text.matchAll(pattern)) {
    const block = match[1];
    if (block) blocks.push(block);
  }
  return blocks;
}

/** The id and the kind of a definition — a profile or a prompt. */
function identityOf(block: string): { id: string; kind: 'profiles' | 'prompts' } {
  const parsed = parse(block) as { id?: string; coverage?: unknown; stage?: unknown };
  const kind = parsed.coverage !== undefined ? 'profiles' : 'prompts';
  return { id: String(parsed.id ?? ''), kind };
}

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-review-doc-'));
  previousHome = process.env.TEN_X_CHAT_HOME;
  process.env.TEN_X_CHAT_HOME = home;
  await mkdir(home, { recursive: true });
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.TEN_X_CHAT_HOME;
  else process.env.TEN_X_CHAT_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe('the examples of the guide', () => {
  it('every YAML example of the guide passes the real validator', async () => {
    const blocks = await examplesOfTheGuide();
    // The guide shows the schema of a prompt and of a profile, and it shows
    // the four examples it promises.
    expect(blocks.length).toBeGreaterThanOrEqual(4);

    const written = new Map<string, string>();
    for (const block of blocks) {
      const { id, kind } = identityOf(block);
      expect(id).not.toBe('');
      // The same definition is shown twice — as the schema and as the file of
      // the example — and the two must be the same definition.
      const before = written.get(id);
      if (before !== undefined) expect(before).toBe(block);
      written.set(id, block);

      const dir = path.join(home, 'review', kind);
      await mkdir(dir, { recursive: true });
      // The name of the file is the id of the definition.
      await writeFile(path.join(dir, `${id}.yaml`), block, 'utf-8');
    }

    const { catalog, errors } = inspectReviewCatalog();
    expect(errors.map((error) => error.message)).toEqual([]);
    expect(Object.keys(catalog.profiles)).toEqual(
      expect.arrayContaining([
        'security-review',
        'house-style',
        'correctness-only',
        'quick',
        'standard',
      ]),
    );
    expect(Object.keys(catalog.prompts)).toEqual(
      expect.arrayContaining(['security', 'house-correctness']),
    );
  });

  it('the guide names the layout, the commands and the boundary of the configuration', async () => {
    const text = await readFile(GUIDE, 'utf-8');
    for (const what of [
      '~/.10x-chat/review/profiles/',
      '~/.10x-chat/review/prompts/',
      'TEN_X_CHAT_HOME',
      'review profiles list',
      'review profiles show',
      'review profiles validate',
      'review prompts list',
      'review prompts show',
      'reserved',
      'cannot run code',
      'cannot weaken the verdict',
    ]) {
      expect(text).toContain(what);
    }
  });
});
