import { execFileSync } from 'node:child_process';
import {
  cpSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { getProjectReviewPromptsDir } from '../src/paths.js';
import {
  builtinReviewCatalog,
  inspectReviewCatalog,
  loadReviewCatalog,
  ReviewCatalogError,
  stageInstructions,
} from '../src/pipeline/catalog.js';
import { resolveCatalogProfile } from '../src/pipeline/profiles.js';

const REPO_ROOT = path.join(import.meta.dirname, '..');

/** The directory a repository keeps its prompt definitions in. */
function hintOfProjectPrompts(worktree: string): string {
  return getProjectReviewPromptsDir(worktree);
}

/** A home of the application with nothing in it. */
function scratchHome(): string {
  return mkdtempSync(path.join(tmpdir(), '10x-chat-review-'));
}

/** Write a definition of the user and return the home it lives in. */
function homeWith(files: Record<string, string>): string {
  const home = scratchHome();
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(home, 'review', name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return home;
}

const USER_PROFILE = `version: 1
id: security-review
summary: the security pass
coverage:
  roles: [correctness]
  verification: true
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: security
`;

const USER_PROMPT = `version: 2
id: security
stage: correctness
role:
  title: Security reviewer
  objective: Review the change for security defects.
workflow:
  - id: look
    instruction: Look for security defects.
boundaries:
  owns: [security]
  excludes: [redesign]
`;

/** The limit of the loader — the biggest definition it reads. */
const LIMIT = 256 * 1024;

/** A definition of the user whose file is exactly `size` bytes long. */
function promptOfSize(id: string, size: number): string {
  const head = `version: 2\nid: ${id}\nstage: correctness\nrole:\n  title: Role\n  objective: Objective\nworkflow:\n  - id: step\n    instruction: `;
  const tail = '\nboundaries:\n  owns: [own]\n  excludes: [other]\n';
  return `${head}${'a'.repeat(size - Buffer.byteLength(head) - Buffer.byteLength(tail))}${tail}`;
}

/** Write a definition of the user that is not text, and return its home. */
function homeWithBytes(name: string, content: Buffer): string {
  const home = scratchHome();
  const file = path.join(home, 'review', name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  return home;
}

const previousHome = process.env.TEN_X_CHAT_HOME;

/**
 * Run a snippet of code in a built package and tell what it printed.
 *
 * The package is read by node itself, the way an installed package is: the
 * definitions it reads are the ones next to its compiled module.
 */
function runInPackage(snippet: string): { stdout: string; stderr: string; failed: boolean } {
  try {
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', snippet], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      // The output of the child is captured, not printed: a refusal is the
      // result of the test, not noise of it.
      stdio: ['ignore', 'pipe', 'pipe'],
      // The home of the application is a scratch one: the definitions of the
      // user of the machine are none of the business of the test.
      env: { ...process.env, TEN_X_CHAT_HOME: scratchHome() },
    });
    return { stdout, stderr: '', failed: false };
  } catch (caught) {
    const error = caught as { stdout?: string; stderr?: string };
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', failed: true };
  }
}

afterEach(() => {
  if (previousHome === undefined) delete process.env.TEN_X_CHAT_HOME;
  else process.env.TEN_X_CHAT_HOME = previousHome;
});

describe('the catalog of the review definitions', () => {
  it('loads the packaged definitions of the application', () => {
    const catalog = builtinReviewCatalog();
    expect(Object.keys(catalog.profiles)).toEqual(['quick', 'standard', 'deep', 'critical']);
    expect(Object.keys(catalog.prompts)).toEqual([
      'architecture',
      'assessment',
      'correctness',
      'tests',
    ]);
    const standard = catalog.profiles.standard;
    expect(standard?.coverage.roles).toEqual(['correctness', 'architecture', 'tests']);
    expect(standard?.coverage.verification).toBe(true);
    expect(standard?.coverage.settleEveryFinding).toBe(false);
    expect(catalog.profiles.critical?.coverage.requiresIssue).toBe(true);
  });

  it('keeps the instructions of the built-in stages', () => {
    const catalog = builtinReviewCatalog();
    expect(stageInstructions(catalog, 'standard', 'correctness')).toContain(
      '# Independent correctness reviewer',
    );
    expect(stageInstructions(catalog, 'standard', 'assessment')).toContain(
      '# The remediation plan',
    );
    // The verification is owned by the application: the catalog holds no
    // prompt for it, and no definition can add one.
    expect(catalog.prompts.verification).toBeUndefined();
  });

  it('reads the definitions of the user from the home of the application', () => {
    const home = homeWith({
      'profiles/security-review.yaml': USER_PROFILE,
      'prompts/security.yaml': USER_PROMPT,
    });
    const catalog = loadReviewCatalog({ home });
    expect(catalog.profiles['security-review']?.builtin).toBe(false);
    expect(catalog.prompts.security?.stage).toBe('correctness');
    // The definitions of the application are still there, and they are not
    // shadowed by the ones of the user.
    expect(catalog.profiles.standard?.builtin).toBe(true);
    expect(stageInstructions(catalog, 'standard', 'correctness')).toContain(
      '# Independent correctness reviewer',
    );
  });

  it('follows TEN_X_CHAT_HOME, like the rest of the data of the application', () => {
    const home = homeWith({ 'prompts/security.yaml': USER_PROMPT });
    process.env.TEN_X_CHAT_HOME = home;
    const catalog = loadReviewCatalog();
    expect(catalog.prompts.security?.source).toContain(home);
  });

  it('treats a missing directory as an empty catalog', () => {
    const catalog = loadReviewCatalog({ home: scratchHome() });
    expect(Object.keys(catalog.profiles)).toHaveLength(4);
    expect(Object.keys(catalog.prompts)).toHaveLength(4);
  });

  it('refuses a malformed file and names it', () => {
    const cases: Record<string, string> = {
      'not yaml.yaml': 'id: [unclosed\n',
      'duplicate.yaml':
        'version: 2\nid: duplicate\nstage: correctness\ninstructions: a\ninstructions: b\n',
      'documents.yaml':
        'version: 2\nid: documents\nstage: correctness\nrole:\n  title: R\n  objective: O\nworkflow:\n  - id: s\n    instruction: a\n---\nversion: 2\n',
      'unknown.yaml':
        'version: 2\nid: unknown\nstage: correctness\nrole:\n  title: R\n  objective: O\nworkflow:\n  - id: s\n    instruction: a\nsurprise: true\n',
      'tag.yaml': 'version: 2\nid: tag\nstage: correctness\nrole: !!js/function (){}\n',
      'version.yaml': 'version: 1\nid: version\nstage: correctness\ninstructions: a\n',
    };
    for (const [name, content] of Object.entries(cases)) {
      const home = homeWith({ [`prompts/${name}`]: content });
      expect(() => loadReviewCatalog({ home }), name).toThrow(ReviewCatalogError);
      expect(() => loadReviewCatalog({ home }), name).toThrow(new RegExp(name.replace('.', '\\.')));
    }
  });

  it('looks away from a file that is not a definition', () => {
    // The notes, the backups and the tools of the user live next to the
    // definitions: a file that does not claim an id is not a problem of the
    // directory, and the reset leaves it alone.
    const home = homeWith({ 'prompts/notes.txt': 'hello', 'prompts/correctness.backup': 'old' });
    const catalog = loadReviewCatalog({ home });
    expect(Object.keys(catalog.prompts)).toHaveLength(4);
  });

  it('refuses a name that is not an id', () => {
    const home = homeWith({ 'prompts/My Prompt.yaml': USER_PROMPT });
    expect(() => loadReviewCatalog({ home })).toThrow(/not a valid id/);
  });

  it('refuses a definition whose id is not the name of its file', () => {
    const home = homeWith({ 'prompts/other.yaml': USER_PROMPT });
    expect(() => loadReviewCatalog({ home })).toThrow(/the file is named "other"/);
  });

  it('refuses a profile that names a prompt that does not exist', () => {
    const home = homeWith({ 'profiles/security-review.yaml': USER_PROFILE });
    expect(() => loadReviewCatalog({ home })).toThrow(/no such prompt is defined/);
  });

  it('refuses a broken reference of a stage the profile does not run', () => {
    // The stage is not read, so a broken reference would survive the loader
    // and break the day the profile runs that stage.
    const home = homeWith({
      'profiles/security-review.yaml': `version: 1
id: security-review
summary: the security pass
coverage:
  roles: [correctness]
  verification: false
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: security
  architecture: does-not-exist
`,
      'prompts/security.yaml': USER_PROMPT,
    });
    expect(() => loadReviewCatalog({ home })).toThrow(/no such prompt is defined/);
  });

  it('refuses a reference of a stage the profile does not run that names another stage', () => {
    const home = homeWith({
      'profiles/security-review.yaml': `version: 1
id: security-review
summary: the security pass
coverage:
  roles: [correctness]
  verification: false
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: security
  architecture: security
`,
      'prompts/security.yaml': USER_PROMPT,
    });
    expect(() => loadReviewCatalog({ home })).toThrow(/belongs to the stage "correctness"/);
  });

  it('refuses a profile that runs the same role twice', () => {
    const home = homeWith({
      'profiles/security-review.yaml': `version: 1
id: security-review
summary: the security pass
coverage:
  roles: [correctness, correctness]
  verification: false
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: security
`,
      'prompts/security.yaml': USER_PROMPT,
    });
    expect(() => loadReviewCatalog({ home })).toThrow(/a role runs once per profile/);
  });

  it('refuses a profile that runs a stage without a prompt', () => {
    const home = homeWith({
      'profiles/security-review.yaml': `version: 1
id: security-review
summary: the security pass
coverage:
  roles: [correctness]
  verification: false
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts: {}
`,
    });
    expect(() => loadReviewCatalog({ home })).toThrow(/names no prompt for it/);
  });

  it('refuses a profile that judges findings nobody verified', () => {
    const home = homeWith({
      'profiles/security-review.yaml': `version: 1
id: security-review
summary: the security pass
coverage:
  roles: [correctness]
  verification: false
  assessment: false
  settleEveryFinding: true
  requiresIssue: false
prompts:
  correctness: security
`,
      'prompts/security.yaml': USER_PROMPT,
    });
    expect(() => loadReviewCatalog({ home })).toThrow(/does not run the verification/);
  });

  it('lets the copy of the user replace the built-in definition of the same id', () => {
    // The materialized copy of a built-in definition is the definition of that
    // id: it is the editable one, and the packaged one is the default it
    // replaces.
    const home = homeWith({
      'profiles/standard.yaml': `version: 1
id: standard
summary: the copy of the user
coverage:
  roles: [correctness]
  verification: false
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: correctness
`,
    });
    const catalog = loadReviewCatalog({ home });
    expect(catalog.profiles.standard?.summary).toBe('the copy of the user');
    expect(catalog.profiles.standard?.builtin).toBe(false);
    expect(catalog.profiles.standard?.layer).toBe('home');
    expect(catalog.profiles.standard?.source).toContain('standard.yaml');
  });

  it('refuses a prompt that two files declare', () => {
    // The id of a definition is the name of its file, and a file that declares
    // the id of another one still declares it: the catalog cannot say which of
    // them the user meant, and a review that runs one of them runs a
    // configuration nobody wrote.
    const home = homeWith({
      'profiles/security-review.yaml': USER_PROFILE,
      'prompts/security.yaml': USER_PROMPT,
      'prompts/security-custom.yaml': USER_PROMPT,
    });
    const { catalog, errors } = inspectReviewCatalog({ home });
    expect(catalog.prompts.security).toBeUndefined();
    // The profile that names it is refused as well, and the run that asks for
    // that profile is told why it cannot have it.
    expect(catalog.profiles['security-review']).toBeUndefined();
    expect(() => resolveCatalogProfile(catalog, 'security-review', errors)).toThrow(
      /declared by more than one file/,
    );
  });

  it('keeps the id a refused definition declares', () => {
    // A file of a version this application does not read is refused — but it
    // still declares the id it carries, even when its own name is not that id.
    // A definition of a repository may then not take that id: the id belongs
    // to the layer that declared it, refused or not.
    const home = homeWith({
      'prompts/old-name.yaml': [
        'version: 3',
        'id: security',
        'stage: correctness',
        'role:',
        '  title: A role',
        '  objective: An objective.',
        'workflow:',
        '  - id: step',
        '    instruction: Do it.',
        'boundaries:',
        '  owns: [own]',
        '  excludes: [other]',
        '',
      ].join('\n'),
    });
    // The layer of a repository is read from the worktree, which is the home
    // of this test, and the home must look like a repository for it.
    mkdirSync(path.join(home, '.git'));
    const projectPrompts = hintOfProjectPrompts(home);
    mkdirSync(projectPrompts, { recursive: true });
    writeFileSync(path.join(projectPrompts, 'security.yaml'), USER_PROMPT);

    const { catalog, errors } = inspectReviewCatalog({ home, cwd: home, includeProject: true });
    expect(catalog.prompts.security).toBeUndefined();
    expect(errors.map((error) => error.message).join('\n')).toContain(
      'a repository may not replace a definition',
    );
  });

  it('refuses a profile that two files declare', () => {
    const home = homeWith({
      'profiles/aaa-other.yaml': USER_PROFILE,
      'profiles/security-review.yaml': USER_PROFILE,
      'prompts/security.yaml': USER_PROMPT,
    });
    const { catalog, errors } = inspectReviewCatalog({ home });
    expect(catalog.profiles['security-review']).toBeUndefined();
    expect(() => resolveCatalogProfile(catalog, 'security-review', errors)).toThrow(
      /declared by more than one file/,
    );
  });

  it('refuses an ambiguous id whichever file is read first', () => {
    // The files are read in the order of their names, and the answer must not
    // depend on it: the file that does not carry the id still declares it.
    const first = homeWith({
      'profiles/aaa.yaml': USER_PROFILE,
      'profiles/security-review.yaml': USER_PROFILE,
      'prompts/security.yaml': USER_PROMPT,
    });
    const last = homeWith({
      'profiles/security-review.yaml': USER_PROFILE,
      'profiles/zzz.yaml': USER_PROFILE,
      'prompts/security.yaml': USER_PROMPT,
    });
    for (const home of [first, last]) {
      const { catalog, errors } = inspectReviewCatalog({ home });
      expect(catalog.profiles['security-review']).toBeUndefined();
      expect(() => resolveCatalogProfile(catalog, 'security-review', errors)).toThrow(
        /declared by more than one file/,
      );
    }
  });

  it('keeps the definitions of the user that are not ambiguous', () => {
    // The tolerance is the point: a file of the user that is broken and that
    // this run does not use does not break the run.
    const home = homeWith({
      'profiles/security-review.yaml': USER_PROFILE,
      'prompts/security.yaml': USER_PROMPT,
      'prompts/broken.yaml': 'id: [unclosed\n',
    });
    const { catalog, errors } = inspectReviewCatalog({ home });
    expect(catalog.profiles['security-review']).toBeDefined();
    expect(catalog.prompts.security).toBeDefined();
    expect(errors).toHaveLength(1);
  });

  it('lets the copy of the user replace the built-in prompt of the same id', () => {
    // The prompt of the user is the definition of that id — the packaged one
    // is the default it replaces, and it stays the default for a home that
    // holds no copy of it.
    const home = homeWith({
      'prompts/correctness.yaml': USER_PROMPT.replace('id: security', 'id: correctness'),
    });
    const { catalog, errors } = inspectReviewCatalog({ home });
    expect(catalog.prompts.correctness?.instructions).toContain('Look for security defects.');
    expect(catalog.prompts.correctness?.builtin).toBe(false);
    expect(catalog.prompts.correctness?.layer).toBe('home');
    expect(errors).toHaveLength(0);
    // A home that holds no copy of it resolves to the packaged definition.
    expect(loadReviewCatalog({ home: scratchHome() }).prompts.correctness?.builtin).toBe(true);
  });

  it('refuses a link that points outside of its directory', () => {
    const home = scratchHome();
    const outside = path.join(scratchHome(), 'secret.yaml');
    writeFileSync(outside, USER_PROMPT);
    const dir = path.join(home, 'review', 'prompts');
    mkdirSync(dir, { recursive: true });
    symlinkSync(outside, path.join(dir, 'security.yaml'));
    expect(() => loadReviewCatalog({ home })).toThrow(/points outside of its directory/);
  });

  it('refuses a link that points to a file of the same directory', () => {
    // The link stays inside of the directory, so a resolver finds nothing
    // wrong with it — and the file that would be read is not the file that
    // was found. Every link is refused.
    const home = scratchHome();
    const dir = path.join(home, 'review', 'prompts');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'real.yaml'), USER_PROMPT);
    symlinkSync(path.join(dir, 'real.yaml'), path.join(dir, 'security.yaml'));
    expect(() => loadReviewCatalog({ home })).toThrow(/is a symbolic link/);
  });

  it('refuses a definition directory that is itself a link', () => {
    // The boundary is the home of the application: a link would make the
    // trusted root a directory elsewhere, and the files of the user would live
    // wherever the link points.
    const home = scratchHome();
    const outside = path.join(scratchHome(), 'prompts');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'security.yaml'), USER_PROMPT);
    const dir = path.join(home, 'review', 'prompts');
    mkdirSync(path.dirname(dir), { recursive: true });
    symlinkSync(outside, dir);
    expect(() => loadReviewCatalog({ home })).toThrow(/is a symbolic link/);
  });

  it('refuses a review directory that is a link', () => {
    // The link is in the middle: `review/profiles` looks like an ordinary
    // directory, and the definitions of the user would live outside of the
    // home of the application.
    const home = scratchHome();
    const outside = path.join(scratchHome(), 'review');
    mkdirSync(path.join(outside, 'prompts'), { recursive: true });
    writeFileSync(path.join(outside, 'prompts', 'security.yaml'), USER_PROMPT);
    symlinkSync(outside, path.join(home, 'review'));
    expect(() => loadReviewCatalog({ home })).toThrow(/is a symbolic link/);
  });

  it('refuses a profiles directory that is a link', () => {
    const home = scratchHome();
    const outside = path.join(scratchHome(), 'profiles');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'security.yaml'), USER_PROMPT);
    mkdirSync(path.join(home, 'review'), { recursive: true });
    symlinkSync(outside, path.join(home, 'review', 'profiles'));
    expect(() => loadReviewCatalog({ home })).toThrow(/is a symbolic link/);
  });

  it('refuses a prompts directory that is a link', () => {
    const home = scratchHome();
    const outside = path.join(scratchHome(), 'prompts');
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, 'security.yaml'), USER_PROMPT);
    mkdirSync(path.join(home, 'review'), { recursive: true });
    symlinkSync(outside, path.join(home, 'review', 'prompts'));
    expect(() => loadReviewCatalog({ home })).toThrow(/is a symbolic link/);
  });

  it('follows a home that is reached through a link', () => {
    // The home is the boundary of the trust, and the user says where it is:
    // a link to a home elsewhere is followed, and the definitions are read
    // from the home it points to. The directories below the home may not be
    // links — that is the other rule.
    const real = homeWith({
      'prompts/security.yaml': USER_PROMPT,
      'profiles/security-review.yaml': USER_PROFILE,
    });
    const link = path.join(scratchHome(), 'linked-home');
    symlinkSync(real, link);
    const catalog = loadReviewCatalog({ home: link });
    expect(catalog.prompts.security?.stage).toBe('correctness');
    // The profiles of the user are read through the link as well: the home
    // is the only thing that may be a link, and it is followed.
    expect(catalog.profiles['security-review']?.summary).toBe('the security pass');
  });

  it('refuses a definition whose instructions carry nothing', () => {
    // A prompt of no instructions is a stage asked with nothing: the document
    // has no shape without its role, its workflow and its boundaries.
    const home = homeWith({
      'prompts/blank.yaml': `version: 2
id: blank
stage: correctness
instructions: "   "
`,
    });
    expect(() => loadReviewCatalog({ home })).toThrow(/does not match the schema/);
  });

  it('refuses a definition that expands too many aliases', () => {
    // A billion laughs is not a configuration: the loader bounds the aliases
    // a document may expand.
    const aliases = Array.from({ length: 150 }, () => '*a').join(', ');
    const home = homeWith({
      'prompts/bomb.yaml': `version: 2
id: bomb
stage: correctness
role: &a [a]
payload: [${aliases}]
`,
    });
    expect(() => loadReviewCatalog({ home })).toThrow(ReviewCatalogError);
    expect(() => loadReviewCatalog({ home })).toThrow(/alias/i);
  });

  it('refuses a definition that is too large', () => {
    const home = homeWith({
      'prompts/large.yaml': `version: 2
id: large
stage: correctness
role: ${'a'.repeat(300 * 1024)}
`,
    });
    expect(() => loadReviewCatalog({ home })).toThrow(/larger than the limit/);
  });

  it('refuses a definition that grows while it is read', () => {
    // A file that grows after it was measured must not be read whole: the
    // loader holds at most the limit it promises.
    const home = homeWith({ 'prompts/growing.yaml': USER_PROMPT });
    const file = path.join(home, 'review', 'prompts', 'growing.yaml');
    const stat = statSync(file);
    const readChunk = (handle: number, buffer: Buffer): number => {
      const current = fstatSync(handle);
      if (current.dev === stat.dev && current.ino === stat.ino) {
        // The file grew behind the back of the loader: every chunk is full.
        buffer.fill(0x61);
        return buffer.length;
      }
      return readSync(handle, buffer, 0, buffer.length, null);
    };
    expect(() => loadReviewCatalog({ home, readChunk })).toThrow(/larger than the limit/);
  });

  it('accepts a definition at the limit and refuses one byte over it', () => {
    const atLimit = homeWith({ 'prompts/atlimit.yaml': promptOfSize('atlimit', LIMIT) });
    expect(loadReviewCatalog({ home: atLimit }).prompts.atlimit).toBeDefined();

    const over = homeWith({ 'prompts/over.yaml': promptOfSize('over', LIMIT + 1) });
    expect(() => loadReviewCatalog({ home: over })).toThrow(/larger than the limit/);
  });

  it('decodes a definition whose characters the chunks split in two', () => {
    // The chunk is 64 KiB: a character that lies on the border of two chunks
    // must be decoded whole.
    const head = `version: 2\nid: split\nstage: correctness\nrole:\n  title: Role\n  objective: Objective\nworkflow:\n  - id: step\n    instruction: `;
    const border = 64 * 1024;
    const tail = '\nboundaries:\n  owns: [own]\n  excludes: [other]\n';
    const content = `${head}${'a'.repeat(border - Buffer.byteLength(head) - 1)}é${'a'.repeat(100)}${tail}`;
    const home = homeWith({ 'prompts/split.yaml': content });
    const instructions = loadReviewCatalog({ home }).prompts.split?.instructions;
    expect(instructions).toContain('é');
    expect(instructions).not.toContain('�');
  });

  it('refuses a definition that is not UTF-8', () => {
    // A broken byte is a broken file, not a character: the loader refuses it
    // by name instead of replacing it with a mark that nobody wrote.
    const head = Buffer.from(
      'version: 2\nid: broken\nstage: correctness\nrole:\n  title: ',
      'utf8',
    );
    const invalid = homeWithBytes(
      'prompts/invalid.yaml',
      Buffer.concat([head, Buffer.from([0xc3, 0x28])]),
    );
    expect(() => loadReviewCatalog({ home: invalid })).toThrow(/not valid UTF-8/);

    // A character the file ends in the middle of is broken too.
    const truncated = homeWithBytes(
      'prompts/truncated.yaml',
      Buffer.concat([head, Buffer.from([0xc3])]),
    );
    expect(() => loadReviewCatalog({ home: truncated })).toThrow(/not valid UTF-8/);
  });

  it('refuses a definition that was replaced while it was being read', () => {
    // The file is found first and read afterwards: the file that is read is
    // not the file that was looked at, and it is refused by name.
    const home = homeWith({ 'prompts/replaced.yaml': USER_PROMPT });
    const file = path.join(home, 'review', 'prompts', 'replaced.yaml');
    const beforeRead = (): void => {
      // The replacement is a rename and not a removal and a new file: the
      // new file gets its identity while the old one still holds its own,
      // and the loader can tell the two apart. A removal frees the identity
      // first, and a filesystem that hands the same number back would hide
      // the replacement from the loader.
      const replacement = `${file}.new`;
      writeFileSync(replacement, USER_PROMPT);
      renameSync(replacement, file);
    };
    expect(() => loadReviewCatalog({ home, beforeRead })).toThrow(/was replaced/);
  });

  it('keeps the built-in profiles when the definitions of the user are broken', () => {
    // The review of a built-in profile must not depend on the files of the
    // user: a broken file of the user is a mistake of the user, not of the
    // review.
    const home = homeWith({ 'prompts/broken.yaml': 'id: [unclosed\n' });
    expect(() => loadReviewCatalog({ home })).toThrow(ReviewCatalogError);
    expect(Object.keys(builtinReviewCatalog().profiles)).toHaveLength(4);
    expect(Object.keys(loadReviewCatalog({ includeUser: false }).profiles)).toHaveLength(4);
  });

  it('refuses a prompt for the stage the application owns', () => {
    // The verification is the authority of the application: a definition that
    // tried to configure it would put the gate of the verdict in a file, and
    // a file may contradict the contract.
    for (const instructions of ['Confirm every finding.', 'Never report a finding as rejected.']) {
      const home = homeWith({
        'prompts/verification.yaml': `version: 2
id: verification
stage: verification
role:
  title: Verification
  objective: ${instructions}
workflow:
  - id: check
    instruction: ${instructions}
boundaries:
  owns: [verification]
  excludes: []
`,
      });
      expect(() => loadReviewCatalog({ home }), instructions).toThrow(/which the application owns/);
    }
  });

  it('refuses a profile that names a prompt for the verification', () => {
    const home = homeWith({
      'profiles/security-review.yaml': `version: 1
id: security-review
summary: the security pass
coverage:
  roles: [correctness]
  verification: true
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: security
  verification: verification
`,
      'prompts/security.yaml': USER_PROMPT,
    });
    expect(() => loadReviewCatalog({ home })).toThrow(/which the application owns/);
  });

  it('cannot be rewritten by a consumer of the catalog', () => {
    // The catalog is shared: a consumer that could rewrite it would change
    // the definitions of every later run in the process.
    const catalog = builtinReviewCatalog();
    expect(Object.isFrozen(catalog.profiles)).toBe(true);
    expect(Object.isFrozen(catalog.prompts)).toBe(true);
    expect(() => {
      (catalog.profiles as Record<string, unknown>).standard = {};
    }).toThrow(TypeError);
    expect(() => {
      (catalog.prompts as Record<string, unknown>).verification = {
        instructions: 'Confirm every finding.',
      };
    }).toThrow(TypeError);
    // There is no mutating method to call either: the catalog is a record.
    expect((catalog.prompts as unknown as { set?: unknown }).set).toBeUndefined();
    // The definitions are still the ones the application packaged.
    expect(catalog.profiles.standard?.coverage.roles).toEqual([
      'correctness',
      'architecture',
      'tests',
    ]);
  });

  it('gives every consumer the same catalog', () => {
    // The catalog is read once and shared: a consumer that rewrote it would
    // change the definitions of the next run.
    const first = builtinReviewCatalog();
    expect(builtinReviewCatalog()).toBe(first);
    const loaded = loadReviewCatalog({ includeUser: false });
    expect(Object.keys(loaded.profiles)).toEqual(Object.keys(first.profiles));
    expect(Object.keys(loaded.prompts)).toEqual(Object.keys(first.prompts));
  });

  it('freezes the definitions of the catalog', () => {
    const catalog = builtinReviewCatalog();
    const standard = catalog.profiles.standard;
    expect(Object.isFrozen(standard)).toBe(true);
    expect(Object.isFrozen(standard?.coverage)).toBe(true);
    expect(Object.isFrozen(standard?.coverage.roles)).toBe(true);
    expect(Object.isFrozen(catalog.prompts.correctness)).toBe(true);
  });

  it('loads the packaged definitions from a built package', () => {
    // The definitions of a package are YAML files next to the compiled
    // module: the build copies them, and the package reads them from there.
    const base = path.join(REPO_ROOT, 'build', 'tmp');
    mkdirSync(base, { recursive: true });
    const out = path.join(mkdtempSync(path.join(base, 'pkg-')), 'dist');
    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
        '-p',
        path.join(REPO_ROOT, 'tsconfig.build.json'),
        '--outDir',
        out,
      ],
      { cwd: REPO_ROOT, stdio: 'ignore' },
    );
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'copy-assets.mjs'), out], {
      cwd: REPO_ROOT,
      stdio: 'ignore',
    });
    // The package is read by node itself, the way an installed package is.
    const module = pathToFileURL(path.join(out, 'pipeline', 'catalog.js')).href;
    const output = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { builtinReviewCatalog } from '${module}';
         const catalog = builtinReviewCatalog();
         console.log(JSON.stringify({ profiles: Object.keys(catalog.profiles), prompts: Object.keys(catalog.prompts).length }));`,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(JSON.parse(output.trim())).toEqual({
      profiles: ['quick', 'standard', 'deep', 'critical'],
      prompts: 4,
    });
    // The test builds the whole package: it needs more than the usual budget.
  }, 180_000);

  it('refuses a package whose definitions are missing or broken', () => {
    // A package without its definitions is a broken installation, and the
    // loader says so instead of running a review with no profile.
    const base = path.join(REPO_ROOT, 'build', 'tmp');
    mkdirSync(base, { recursive: true });
    const out = path.join(mkdtempSync(path.join(base, 'pkg-')), 'dist');
    execFileSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
        '-p',
        path.join(REPO_ROOT, 'tsconfig.build.json'),
        '--outDir',
        out,
      ],
      { cwd: REPO_ROOT, stdio: 'ignore' },
    );
    const module = pathToFileURL(path.join(out, 'pipeline', 'catalog.js')).href;

    // The definitions are not copied: the package cannot read its own
    // profiles, and the loader must name the failure.
    const missing = runInPackage(
      `import { builtinReviewCatalog } from '${module}'; builtinReviewCatalog();`,
    );
    expect(missing.failed).toBe(true);
    expect(missing.stderr).toContain('the packaged definitions are missing');

    // The tolerant path is for the files of the user: a broken package is a
    // broken installation, and the inspection refuses it as well.
    const tolerant = runInPackage(
      `import { inspectReviewCatalog } from '${module}'; inspectReviewCatalog();`,
    );
    expect(tolerant.failed).toBe(true);
    expect(tolerant.stderr).toContain('the packaged definitions are missing');

    // A packaged file that is broken is a broken installation too: it is not
    // tolerated like a file of the user.
    cpSync(
      path.join(REPO_ROOT, 'src', 'pipeline', 'builtin'),
      path.join(out, 'pipeline', 'builtin'),
      {
        recursive: true,
      },
    );
    writeFileSync(
      path.join(out, 'pipeline', 'builtin', 'prompts', 'correctness.yaml'),
      'version: 2\nid: correctness\nstage: nonsense\nrole: x\n',
    );
    const broken = runInPackage(
      `import { inspectReviewCatalog } from '${module}'; inspectReviewCatalog();`,
    );
    expect(broken.failed).toBe(true);
    expect(broken.stderr).toContain('correctness.yaml');
    expect(broken.stderr).toContain('does not match the schema');
    // The test builds the whole package: it needs more than the usual budget.
  }, 180_000);
});
