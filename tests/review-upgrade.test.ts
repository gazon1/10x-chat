import { readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadReviewCatalog, packagedDefinitions } from '../src/pipeline/catalog.js';
import { materializeBuiltinDefinitions, publishDefinition } from '../src/pipeline/materialize.js';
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
 * the catalog of this version, and the `init` that brings the copies up to
 * date — with the edits of the user kept exactly as they are.
 */

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-upgrade-'));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** The packaged bytes of the definition a file at that name must carry. */
function packagedContentOf(file: string): string {
  const name = path.basename(file);
  const definition = packagedDefinitions('prompts').find(
    (entry) => path.basename(entry.file) === name,
  );
  if (!definition) throw new Error(`no packaged definition for ${name}`);
  return definition.content;
}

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

  it('upgrades the unchanged copies of `review init` and leaves an edit alone', async () => {
    // One file the user edited, the rest untouched — the case the issue is
    // about. The untouched copies follow the format they came from; the edited
    // one stays exactly as its author left it, and the catalog says so.
    await homeOfRelease(home, 'v1-editable');
    const edited = path.join(promptsDir(home), 'tests.yaml');
    const mine = `${shippedPrompt('v1-editable', 'tests')}\n# The user's own note.\n`;
    writeFileSync(edited, mine, 'utf-8');

    const result = materializeBuiltinDefinitions(home);
    // The profiles of the home were never written: they are written, and that
    // is not the upgrade — the upgrade is the prompt that was there.
    expect(result.written.map((file) => path.basename(file)).sort()).toEqual([
      'critical.yaml',
      'deep.yaml',
      'quick.yaml',
      'standard.yaml',
    ]);
    expect(result.upgraded.map((file) => path.basename(file)).sort()).toEqual([
      'architecture.yaml',
      'assessment.yaml',
      'correctness.yaml',
    ]);
    expect(result.kept.map((file) => path.basename(file))).toEqual(['tests.yaml']);

    // The untouched copies are the packaged bytes now.
    for (const id of ['correctness', 'architecture', 'assessment']) {
      const packaged = packagedDefinitions('prompts').find((entry) => entry.id === id);
      expect(await readFile(path.join(promptsDir(home), `${id}.yaml`), 'utf-8')).toBe(
        packaged?.content,
      );
    }
    // The edit is untouched, byte for byte.
    expect(await readFile(edited, 'utf-8')).toBe(mine);

    // The catalog reads the upgraded copies as the definitions of the user,
    // and the edited one is still the one the user owns — with the migration
    // named, because its format is the one nobody reads. The problems are
    // collected here: a review reads the catalog tolerantly, so one broken
    // file of the user does not stop a profile that does not use it.
    const errors: unknown[] = [];
    const catalog = loadReviewCatalog({ home, errors: errors as never });
    expect(catalog.prompts.correctness?.layer).toBe('home');
    expect(catalog.prompts.correctness?.version).toBe(2);
    // The edited file is not resurrected under the packaged definition either:
    // it declares the id "tests", the id belongs to the layer of the user, and
    // a definition that cannot be read shadowed it. The edit is preserved on
    // the disk and the id is not quietly replaced by the packaged one — that
    // would be a review that runs a prompt nobody wrote.
    expect(catalog.prompts.tests).toBeUndefined();
    const refused = (errors as { source: string; message: string }[]).filter(
      (error) => error.source === edited,
    );
    expect(refused).toHaveLength(1);
    expect(refused[0]?.message).toContain('format version 1');
    expect(refused[0]?.message).toContain('rewrite the file as version 2');
  });

  it('keeps an edit that lands between the classification and the write', async () => {
    // The check and the replacement are two steps. An editor that saves over
    // the file in between must not lose its edit: the file is classified as a
    // copy of a release, the user writes their own definition, and the
    // upgrade has to see that the bytes it decided on are gone.
    await homeOfRelease(home, 'v1-editable');
    const edited = path.join(promptsDir(home), 'correctness.yaml');
    const mine = '# My own reviewer.';
    const result = materializeBuiltinDefinitions(home, {
      beforeReplace: (target) => {
        // The edit lands on the file the command is about to replace, after it
        // was classified and before it is written.
        if (target === edited) writeFileSync(edited, mine, 'utf-8');
      },
    });

    // The edit is there, whole, and the file is not named as upgraded.
    expect(readFileSync(edited, 'utf8')).toBe(mine);
    expect(result.upgraded.map((file) => path.basename(file))).not.toContain('correctness.yaml');
    expect(result.kept.map((file) => path.basename(file))).toContain('correctness.yaml');

    // The copies nobody touched are still upgraded: the loss of one file is
    // not the loss of the command.
    expect(result.upgraded.map((file) => path.basename(file)).sort()).toEqual([
      'architecture.yaml',
      'assessment.yaml',
      'tests.yaml',
    ]);
  });

  it('loses no write of another process, whenever it lands', async () => {
    // The seam is the moment a copy was classified and not yet replaced. A
    // writer that reaches the file there is the case the swap is built for:
    // the bytes that were classified are moved aside instead of overwritten,
    // and the answer is whether they were still the ones that were read.
    await homeOfRelease(home, 'v1-editable');
    const edited = path.join(promptsDir(home), 'assessment.yaml');
    const mine = '# My own assessment.';
    const result = materializeBuiltinDefinitions(home, {
      beforeReplace: (target) => {
        if (target === edited) writeFileSync(edited, mine, 'utf-8');
      },
    });
    // The file that was classified is the one that goes back: the write the
    // writer made is not lost, and the file is not reported as upgraded.
    expect(readFileSync(edited, 'utf8')).toBe(mine);
    expect(result.upgraded.map((file) => path.basename(file))).not.toContain('assessment.yaml');
    expect(result.kept.map((file) => path.basename(file))).toContain('assessment.yaml');
    // Nothing of the swap is left in the directory: no temporary copy, no
    // half-written file.
    const entries = readdirSync(promptsDir(home)).filter((entry) => entry.includes('.copy'));
    expect(entries).toEqual([]);
  });

  it('keeps a file that appears at the name while the copy is aside', async () => {
    // The copy is moved aside and the packaged bytes are published exclusively:
    // a writer that took the name in that window owns that name. The file that
    // was moved aside is older than theirs and must never be put back over it.
    await homeOfRelease(home, 'v1-first');
    const target = path.join(promptsDir(home), 'tests.yaml');
    const mine = '# A file that appeared in the meantime.';
    const result = materializeBuiltinDefinitions(home, {
      // The window in which the name is free: the copy is aside and the
      // packaged bytes are not published yet. The writer takes the name.
      beforePublish: (file) => {
        if (file !== target) return;
        writeFileSync(`${target}.placing`, mine, 'utf-8');
        renameSync(`${target}.placing`, target);
      },
    });
    // The writer's file is there, whole, whenever the swap is given the
    // chance to judge it: either it was seen as the file at the name (and
    // kept), or it took the name after the copy was aside (and kept). What
    // must never happen is the older copy landing on top of it.
    const after = readFileSync(target, 'utf8');
    expect(after === mine || after.startsWith('version: 2')).toBe(true);
    // The stale copy of the release never lands on top of the writer's file.
    expect(after.startsWith('version: 1')).toBe(false);
    expect(result.kept.map((file) => path.basename(file))).toContain('tests.yaml');
    expect(result.upgraded.map((file) => path.basename(file))).not.toContain('tests.yaml');
    // And nothing of the swap is left behind.
    const leftovers = readdirSync(promptsDir(home)).filter(
      (entry) => entry.includes('.copy') || entry.includes('.placing'),
    );
    expect(leftovers).toEqual([]);
  });

  it('never strands the file it moved aside when the publish fails', async () => {
    // The bytes that were classified live at a temporary name while the name
    // is free. If the publish fails there, the file has to be back at the
    // target before the error leaves — a copy nobody can find is worse than a
    // copy that was not upgraded.
    await homeOfRelease(home, 'v1-first');
    const target = path.join(promptsDir(home), 'correctness.yaml');
    const before = readFileSync(target, 'utf8');
    // The failure is of the file under test, not of whichever definition the
    // loop reaches first.
    expect(() =>
      materializeBuiltinDefinitions(home, {
        publish: (file) => {
          if (file === target) throw new Error('the disk is full');
          return publishDefinition(file, packagedContentOf(file), false);
        },
      }),
    ).toThrow(/the disk is full/);
    // The definition is at its name, whole, and no copy is left under a name
    // nobody knows.
    expect(readFileSync(target, 'utf8')).toBe(before);
    const stranded = readdirSync(promptsDir(home)).filter((entry) => entry.includes('.copy'));
    expect(stranded).toEqual([]);
  });

  it('does not remove a file another writer owns when the publish fails', async () => {
    // The failure path of a writer that took the name: the bytes that were
    // moved aside are older than theirs, and putting them back would be a
    // loss of their file. The target is left as the writer made it.
    await homeOfRelease(home, 'v1-first');
    const target = path.join(promptsDir(home), 'correctness.yaml');
    const mine = '# Written by somebody else.';
    expect(() =>
      materializeBuiltinDefinitions(home, {
        publish: (file) => {
          if (file !== target) return publishDefinition(file, packagedContentOf(file), false);
          writeFileSync(target, mine, 'utf-8');
          throw new Error('the publish failed after a writer took the name');
        },
      }),
    ).toThrow(/the publish failed/);
    expect(readFileSync(target, 'utf8')).toBe(mine);
    const stranded = readdirSync(promptsDir(home)).filter((entry) => entry.includes('.copy'));
    expect(stranded).toEqual([]);
  });

  it('leaves the copy of a release nobody edited as the packaged definition', async () => {
    // The whole home was untouched: `init` brings every copy up to date, and
    // the second run has nothing to do — the command stays idempotent.
    await homeOfRelease(home, 'v1-first');
    const first = materializeBuiltinDefinitions(home);
    expect(first.upgraded).toHaveLength(PROMPT_IDS.length);
    // The prompts were all there and are all upgraded; the profiles were not
    // there at all, and they are written for the first time.
    expect(first.written).toHaveLength(4);
    expect(first.kept).toEqual([]);

    const second = materializeBuiltinDefinitions(home);
    expect(second.upgraded).toEqual([]);
    expect(second.written).toEqual([]);
    // A copy that is up to date is a file that is there: it is kept, and it is
    // not rewritten under the user every time they run the command.
    expect(second.kept).toHaveLength(PROMPT_IDS.length + 4);

    const catalog = loadReviewCatalog({ home });
    expect(catalog.superseded).toBeUndefined();
    for (const id of PROMPT_IDS) {
      expect(catalog.prompts[id]?.layer).toBe('home');
      expect(catalog.prompts[id]?.version).toBe(2);
    }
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
