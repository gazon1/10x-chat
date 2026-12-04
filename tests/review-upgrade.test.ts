import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadReviewCatalog, packagedDefinitions } from '../src/pipeline/catalog.js';
import {
  materializeBuiltinDefinitions,
  resetBuiltinDefinition,
} from '../src/pipeline/materialize.js';
import { digestOf, SUPERSEDED_PROMPTS, supersededPromptOf } from '../src/pipeline/superseded.js';

/**
 * The upgrade of a home that holds the built-in definitions of an older format.
 *
 * `review init` writes an editable copy of every packaged definition and never
 * overwrites a file it finds. That rule is the right one for an edit of the
 * user — and it used to break the install of everyone who never edited a
 * thing: the copies of the version 1 format stayed, the loader stopped reading
 * version 1, and the catalog came up empty. Every definition of the application
 * is an error in that home, and a review cannot run at all.
 *
 * These tests are the upgrade: a home with the copies of a previous release,
 * the catalog of this version, and the `init` that writes what is missing and
 * keeps every file it finds — with the copies of the release named, and the
 * reset of an id the way a user brings one up to date.
 */

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-upgrade-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** The directory of the prompts of the home of the application. */
function promptsDir(dir: string): string {
  return path.join(dir, 'review', 'prompts');
}

/**
 * The bytes a previous release shipped, as a file of the repository.
 *
 * The table of `superseded.ts` is what the loader uses; these files are what
 * proves the table holds what those releases wrote rather than a guess about
 * them. They are checked in and not read from the history of the checkout: a
 * run of the suite has the checkout it was given, and that checkout may be
 * shallow — it has no release commits in it at all.
 */
function shippedPrompt(release: string, id: string): string {
  return readFileSync(
    path.join(import.meta.dirname, 'fixtures', 'released-prompts', release, `${id}.yaml`),
    'utf8',
  );
}

/** The releases that shipped a version 1 prompt definition, by fixture name. */
const V1_RELEASES = ['v1-first', 'v1-editable'];

const PROMPT_IDS = ['correctness', 'architecture', 'tests', 'assessment'] as const;

/** A home whose prompts are the copies a release left behind. */
async function homeOfRelease(dir: string, release: string): Promise<void> {
  const target = promptsDir(dir);
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const id of PROMPT_IDS) {
    await writeFile(path.join(target, `${id}.yaml`), shippedPrompt(release, id), 'utf-8');
  }
}

describe('the upgrade of the built-in definitions', () => {
  it('matches every prompt the version 1 releases shipped', () => {
    // The table is the record of the format change: a digest that is missing
    // is a home that upgrades into an empty catalog, and a digest that is
    // wrong is a home that upgrades nothing.
    for (const release of V1_RELEASES) {
      for (const id of PROMPT_IDS) {
        const content = shippedPrompt(release, id);
        const found = SUPERSEDED_PROMPTS.find((entry) => entry.sha256 === digestOf(content));
        expect(found, `${release} ${id}`).toBeDefined();
        expect(found?.id).toBe(id);
        expect(found?.version).toBe(1);
        // The digest is matched by the name of the file as well: a definition
        // that was moved to the name of another stage is not a copy of it.
        expect(supersededPromptOf(`/x/${id}.yaml`, content)?.id).toBe(id);
        expect(supersededPromptOf('/x/not-a-prompt.yaml', content)).toBeUndefined();
      }
    }
  });

  it('recognises no packaged definition of this version as a copy', () => {
    // A definition of this version is not a copy of an older one: the table
    // must never name the bytes the application itself ships.
    for (const definition of packagedDefinitions('prompts')) {
      expect(supersededPromptOf(definition.file, definition.content)).toBeUndefined();
    }
    for (const definition of packagedDefinitions('profiles')) {
      expect(supersededPromptOf(definition.file, definition.content)).toBeUndefined();
    }
  });

  it('loads the catalog of a home that holds the copies of a previous release', async () => {
    // The failure this fixes: the catalog of that home was empty and every
    // packaged profile was a reference to a prompt that could not be read.
    for (const release of V1_RELEASES) {
      await homeOfRelease(home, release);
      const catalog = loadReviewCatalog({ home });
      expect(Object.keys(catalog.prompts).sort(), release).toEqual([...PROMPT_IDS].sort());
      expect(Object.keys(catalog.profiles).sort(), release).toEqual([
        'critical',
        'deep',
        'quick',
        'standard',
      ]);
      // The definition that runs is the packaged one — a review never runs a
      // format nobody reads — and the copy is named as what it is.
      const correctness = catalog.prompts.correctness;
      expect(correctness?.layer).toBe('packaged');
      expect(correctness?.version).toBe(2);
      expect(catalog.superseded?.map((copy) => copy.id).sort()).toEqual([...PROMPT_IDS].sort());
      for (const copy of catalog.superseded ?? []) {
        expect(copy.version).toBe(1);
        expect(copy.format).toBe(2);
        expect(copy.source.startsWith(promptsDir(home))).toBe(true);
      }
    }
  });

  it('keeps the copies of a previous release and names them', async () => {
    // `init` never replaces a file it finds: a copy of a release is a file of
    // the home, and it is the file the user may have edited. The packaged
    // definition runs in its place — the catalog reads it that way — and the
    // copies are named, so that the user knows which files are behind.
    await homeOfRelease(home, 'v1-editable');
    const before = await readFile(path.join(promptsDir(home), 'correctness.yaml'), 'utf-8');

    const result = materializeBuiltinDefinitions(home);
    // The profiles of the home were never written: they are written, and that
    // is not the upgrade — the prompts that were there are kept.
    expect(result.written.map((file) => path.basename(file)).sort()).toEqual([
      'critical.yaml',
      'deep.yaml',
      'quick.yaml',
      'standard.yaml',
    ]);
    expect(result.kept.map((file) => path.basename(file)).sort()).toEqual([
      'architecture.yaml',
      'assessment.yaml',
      'correctness.yaml',
      'tests.yaml',
    ]);
    // The copies are byte for byte the ones the release wrote.
    expect(await readFile(path.join(promptsDir(home), 'correctness.yaml'), 'utf-8')).toBe(before);

    // The definition that runs is the packaged one, and every copy that is
    // behind is named.
    const catalog = loadReviewCatalog({ home });
    expect(catalog.prompts.correctness?.layer).toBe('packaged');
    expect(catalog.superseded?.map((copy) => copy.id).sort()).toEqual([...PROMPT_IDS].sort());
  });

  it('leaves an edit of the user alone and names the migration', async () => {
    // A prompt the user wrote in the old format is theirs: nothing replaces
    // it, and the refusal says which format to write instead.
    await homeOfRelease(home, 'v1-editable');
    const edited = path.join(promptsDir(home), 'tests.yaml');
    const mine = `${shippedPrompt('v1-editable', 'tests')}\n# The user's own note.\n`;
    writeFileSync(edited, mine, 'utf-8');

    const result = materializeBuiltinDefinitions(home);
    expect(result.kept.map((file) => path.basename(file))).toContain('tests.yaml');
    expect(await readFile(edited, 'utf-8')).toBe(mine);

    // The catalog reads the packaged definition in the place of the copies
    // nobody edited, and the edited one is still the one the user owns — with
    // the migration named, because its format is the one nobody reads.
    const errors: { source: string; message: string }[] = [];
    const catalog = loadReviewCatalog({ home, errors: errors as never });
    expect(catalog.prompts.correctness?.layer).toBe('packaged');
    expect(catalog.prompts.tests).toBeUndefined();
    const refused = errors.filter((error) => error.source === edited);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.message).toContain('format version 1');
    expect(refused[0]?.message).toContain('rewrite the file as version 2');
  });

  it('brings one copy up to date when the user asks for the reset of its id', async () => {
    // The reset is the way a user replaces a copy: it is a command with a
    // name, and it is of one id — the other copies are still behind.
    await homeOfRelease(home, 'v1-first');
    const target = path.join(promptsDir(home), 'correctness.yaml');

    resetBuiltinDefinition('prompts', 'correctness', home);
    const packaged = packagedDefinitions('prompts').find((entry) => entry.id === 'correctness');
    expect(await readFile(target, 'utf-8')).toBe(packaged?.content);
    const catalog = loadReviewCatalog({ home });
    expect(catalog.superseded?.map((copy) => copy.id).sort()).toEqual([
      'architecture',
      'assessment',
      'tests',
    ]);
  });

  it('never follows a link to a copy of a release', async () => {
    // The link of the user is a link and not a copy of the application: the
    // file it names is not of the home. Neither the link nor the file it
    // names may be touched by an initialization — and the catalog does not
    // read the link as a definition at all.
    const outside = path.join(
      await mkdtemp(path.join(os.tmpdir(), '10x-chat-outside-')),
      'correctness.yaml',
    );
    const content = shippedPrompt('v1-first', 'correctness');
    await writeFile(outside, content, 'utf-8');
    await mkdir(promptsDir(home), { recursive: true });
    const link = path.join(promptsDir(home), 'correctness.yaml');
    await symlink(outside, link);

    const result = materializeBuiltinDefinitions(home);
    expect(result.kept.map((file) => path.basename(file))).toContain('correctness.yaml');
    // The link is a link, and the file it names is byte for byte the one it
    // was.
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(await readFile(outside, 'utf-8')).toBe(content);

    // The catalog refuses a link as a definition — and the packaged
    // definition runs, so a review still works.
    const errors: { source: string; message: string }[] = [];
    const catalog = loadReviewCatalog({ home, errors: errors as never });
    expect(catalog.prompts.correctness?.layer).toBe('packaged');
    const refused = errors.filter((error) => error.source === link);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.message).toContain('points outside of its directory');
  });

  it('is idempotent: a second init has nothing to write and nothing to replace', async () => {
    await homeOfRelease(home, 'v1-first');
    const first = materializeBuiltinDefinitions(home);
    expect(first.written).toHaveLength(4);
    expect(first.kept).toHaveLength(PROMPT_IDS.length);

    const second = materializeBuiltinDefinitions(home);
    expect(second.written).toEqual([]);
    expect(second.kept).toHaveLength(PROMPT_IDS.length + 4);
    // The copies are still the ones of the release: the command never
    // rewrites a file of the user under them.
    expect(await readFile(path.join(promptsDir(home), 'correctness.yaml'), 'utf-8')).toBe(
      shippedPrompt('v1-first', 'correctness'),
    );
  });

  it('names the migration of a copy the user wrote themselves', async () => {
    // A prompt of their own in the old format is theirs: nothing replaces it,
    // and the refusal says which format to write instead. That is the case F4
    // of the review is about — the error has to be actionable.
    const own = path.join(promptsDir(home), 'mine.yaml');
    await mkdir(promptsDir(home), { recursive: true });
    await writeFile(
      own,
      'version: 1\nid: mine\nstage: correctness\ninstructions: |-\n  Do the thing.\n',
      'utf-8',
    );
    const catalog = loadReviewCatalog({ home, errors: [] });
    // The catalog still comes up: one broken definition of the user does not
    // break the review of a profile that does not use it.
    expect(catalog.profiles.standard).toBeDefined();

    const errors: { source: string; message: string }[] = [];
    loadReviewCatalog({ home, errors: errors as never });
    const refusal = errors.find((error) => error.source === own);
    expect(refusal, 'the refusal of the file of the user').toBeDefined();
    expect(refusal?.message).toContain('format version 1');
    expect(refusal?.message).toContain('the prompt format is 2');
    // The message says what to write, and where the rest of the migration is:
    // a reader has to be able to act on it without another command.
    expect(refusal?.message).toContain('rewrite the file as version 2');
    expect(refusal?.message).toContain('role, the workflow and the boundaries');
    expect(refusal?.message).toContain(
      'docs/review-custom-pipelines.md, "Migrating a prompt of the version 1 format"',
    );
  });

  it('keeps a file whose content is a copy but whose name is not', async () => {
    // The content of one definition under the name of another is not a copy of
    // a built-in definition: the name is what makes it one, and the loader
    // reads the file as the definition of the user it is.
    const misplaced = path.join(promptsDir(home), 'mine.yaml');
    await mkdir(promptsDir(home), { recursive: true });
    await writeFile(misplaced, shippedPrompt('v1-editable', 'tests'), 'utf-8');
    const errors: { source: string }[] = [];
    const catalog = loadReviewCatalog({ home, errors: errors as never });
    expect(catalog.profiles.standard).toBeDefined();
    // It is refused — it declares the id "tests" and is named "mine" — and it
    // is refused as the file of the user it is, not silently replaced.
    expect(errors.some((error) => error.source === misplaced)).toBe(true);
  });
});
