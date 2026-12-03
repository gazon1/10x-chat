import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  loadReviewCatalog,
  packagedDefinitions,
  type ReviewCatalogError,
} from '../src/pipeline/catalog.js';
import {
  materializeBuiltinDefinitions,
  publishDefinition,
  resetBuiltinDefinition,
  resetBuiltinDefinitions,
} from '../src/pipeline/materialize.js';

/** A home of the application with nothing in it. */
function scratchHome(): string {
  return mkdtempSync(path.join(tmpdir(), '10x-chat-materialize-'));
}

/**
 * The problems of the catalog of a home — the empty list when it is sound.
 *
 * The catalog is read with the home of the user, so a definition of the home
 * that is broken is a problem of the catalog.
 */
function catalogProblems(home: string): string[] {
  const errors: ReviewCatalogError[] = [];
  loadReviewCatalog({ home, cwd: home, errors });
  return errors.map((error) => error.message);
}

/** The file of a definition in the home. */
function fileOf(home: string, kind: 'prompts' | 'profiles', id: string): string {
  const directory = path.join(home, 'review', kind);
  const entry = readdirSync(directory).find((name) => name.replace(/\.ya?ml$/, '') === id);
  if (!entry) throw new Error(`no definition of ${id} in ${directory}`);
  return path.join(directory, entry);
}

describe('the editable copies of the packaged definitions', () => {
  it('materializes every packaged definition into an empty home', () => {
    const home = scratchHome();
    const result = materializeBuiltinDefinitions(home);

    const prompts = packagedDefinitions('prompts');
    const profiles = packagedDefinitions('profiles');
    expect(result.written).toHaveLength(prompts.length + profiles.length);
    expect(result.kept).toHaveLength(0);

    for (const definition of [...prompts, ...profiles]) {
      const kind = prompts.includes(definition) ? 'prompts' : 'profiles';
      const file = fileOf(home, kind, definition.id);
      expect(readFileSync(file, 'utf-8')).toBe(definition.content);
      // The copies are private: the definitions of a review are the
      // configuration of the machine, not of the world.
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
  });

  it('is idempotent and never overwrites an edit', () => {
    const home = scratchHome();
    materializeBuiltinDefinitions(home);

    const edited = fileOf(home, 'prompts', 'correctness');
    writeFileSync(
      edited,
      'version: 2\nid: correctness\nstage: correctness\nrole:\n  title: Mine\n  objective: Mine.\nworkflow:\n  - id: mine\n    instruction: Mine.\nboundaries:\n  owns: [mine]\n  excludes: []\n',
    );
    chmodSync(edited, 0o600);

    const second = materializeBuiltinDefinitions(home);
    expect(second.written).toHaveLength(0);
    expect(second.kept.length).toBeGreaterThan(0);
    expect(readFileSync(edited, 'utf-8')).toContain('objective: Mine.');
  });

  it('never replaces a file that another writer took in the meantime', () => {
    // Two writers of one file: the first one takes the name, and the second
    // one is told that the file is there. The edit of the user is a writer
    // too — it wins the name, and the initialization leaves it alone.
    const home = scratchHome();
    const directory = path.join(home, 'review', 'prompts');
    mkdirSync(directory, { recursive: true });
    const target = path.join(directory, 'correctness.yaml');

    expect(publishDefinition(target, 'packaged', false)).toBe(true);
    // The edit of the user appears between the check and the write.
    writeFileSync(target, 'mine', { mode: 0o600 });
    expect(publishDefinition(target, 'packaged', false)).toBe(false);

    expect(readFileSync(target, 'utf-8')).toBe('mine');
  });

  it('restores one definition from the package, byte for byte', () => {
    const home = scratchHome();
    materializeBuiltinDefinitions(home);
    const file = fileOf(home, 'prompts', 'correctness');
    writeFileSync(file, 'broken: [');

    resetBuiltinDefinition('prompts', 'correctness', home);
    const packaged = packagedDefinitions('prompts').find((entry) => entry.id === 'correctness');
    expect(readFileSync(file, 'utf-8')).toBe(packaged?.content);
  });

  it('leaves one file of an id behind, so that the id stays unambiguous', () => {
    const home = scratchHome();
    materializeBuiltinDefinitions(home);
    // A second file of the same id — the extension does not make it another
    // id, and the reset leaves the home with exactly one file of it.
    const sibling = path.join(home, 'review', 'prompts', 'correctness.yml');
    writeFileSync(
      sibling,
      'version: 2\nid: correctness\nstage: correctness\nrole:\n  title: X\n  objective: X.\nworkflow:\n  - id: x\n    instruction: X.\nboundaries:\n  owns: [x]\n  excludes: []\n',
    );

    resetBuiltinDefinition('prompts', 'correctness', home);
    expect(
      readdirSync(path.join(home, 'review', 'prompts')).filter((n) => n.startsWith('correctness')),
    ).toEqual(['correctness.yaml']);
  });

  it('keeps the files of the user that only carry the stem of the id', () => {
    const home = scratchHome();
    materializeBuiltinDefinitions(home);
    const directory = path.join(home, 'review', 'prompts');
    // The reset restores a definition — it does not clean the directory of
    // the user. A file that is not a definition is not a definition for the
    // catalog either: the loader looks away from it.
    const note = path.join(directory, 'correctness.md');
    const backup = path.join(directory, 'correctness.backup');
    const folder = path.join(directory, 'correctness.notes');
    writeFileSync(note, 'my notes');
    writeFileSync(backup, 'my backup');
    mkdirSync(folder, { recursive: true });

    resetBuiltinDefinition('prompts', 'correctness', home);
    expect(readFileSync(note, 'utf-8')).toBe('my notes');
    expect(readFileSync(backup, 'utf-8')).toBe('my backup');
    expect(statSync(folder).isDirectory()).toBe(true);
    // The catalog loads: the files that are not definitions are not mistakes.
    expect(catalogProblems(home)).toEqual([]);
  });

  it('removes a link of the id as a link and never touches the file it names', () => {
    const home = scratchHome();
    materializeBuiltinDefinitions(home);
    const directory = path.join(home, 'review', 'prompts');
    const outside = path.join(scratchHome(), 'elsewhere.yaml');
    writeFileSync(outside, 'version: 1\nid: correctness\n');
    const link = path.join(directory, 'correctness.yml');
    symlinkSync(outside, link);

    resetBuiltinDefinition('prompts', 'correctness', home);
    // The link is a competitor of the id and the catalog refuses it — the
    // reset removes the link itself, and the file it names is not of the
    // home and is never touched.
    expect(existsSync(link)).toBe(false);
    expect(readFileSync(outside, 'utf-8')).toContain('id: correctness');
    expect(catalogProblems(home)).toEqual([]);
  });

  it('never removes a directory of the id and does not report a false success', () => {
    const home = scratchHome();
    materializeBuiltinDefinitions(home);
    const directory = path.join(home, 'review', 'prompts');
    // A directory with the extension of a definition is a competitor of the
    // id — and the reset never removes a tree.
    const folder = path.join(directory, 'correctness.yml');
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'mine.yaml'), 'version: 1\nid: mine\n');

    expect(() => resetBuiltinDefinition('prompts', 'correctness', home)).toThrow(
      /correctness\.yml is a directory/,
    );
    expect(statSync(folder).isDirectory()).toBe(true);
    expect(existsSync(path.join(folder, 'mine.yaml'))).toBe(true);
    // The catalog still holds the error, and the reset said so.
    expect(catalogProblems(home).join('\n')).toContain('is not a regular file');
  });

  it('restores every definition before it names an obstacle', () => {
    const home = scratchHome();
    materializeBuiltinDefinitions(home);
    const directory = path.join(home, 'review', 'profiles');
    mkdirSync(path.join(directory, 'quick.yml'), { recursive: true });

    expect(() => resetBuiltinDefinitions('profiles', home)).toThrow(/quick\.yml is a directory/);
    // The other definitions are restored all the same.
    for (const definition of packagedDefinitions('profiles')) {
      expect(readFileSync(fileOf(home, 'profiles', definition.id), 'utf-8')).toBe(
        definition.content,
      );
    }
  });

  it('restores every built-in definition of a kind and keeps the custom ones', () => {
    const home = scratchHome();
    materializeBuiltinDefinitions(home);
    const custom = path.join(home, 'review', 'profiles', 'mine.yaml');
    writeFileSync(custom, 'version: 1\nid: mine\n');
    for (const kind of ['prompts', 'profiles'] as const) {
      for (const definition of packagedDefinitions(kind)) {
        writeFileSync(fileOf(home, kind, definition.id), 'broken: [');
      }
    }

    const files = resetBuiltinDefinitions('prompts', home);
    expect(files).toHaveLength(packagedDefinitions('prompts').length);
    for (const definition of packagedDefinitions('prompts')) {
      expect(readFileSync(fileOf(home, 'prompts', definition.id), 'utf-8')).toBe(
        definition.content,
      );
    }
    // The custom definition is not a built-in one: the reset does not touch it.
    expect(readFileSync(custom, 'utf-8')).toBe('version: 1\nid: mine\n');
  });

  it('refuses an id that is not a built-in one', () => {
    const home = scratchHome();
    expect(() => resetBuiltinDefinition('prompts', 'nope', home)).toThrow(/not a built-in/);
  });

  it('refuses a directory of definitions that is a symbolic link', () => {
    const home = scratchHome();
    const outside = scratchHome();
    mkdirSync(path.join(home, 'review'), { recursive: true });
    symlinkSync(outside, path.join(home, 'review', 'prompts'));

    expect(() => materializeBuiltinDefinitions(home)).toThrow(/symbolic link/);
  });
});
