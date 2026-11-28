import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  builtinReviewCatalog,
  loadReviewCatalog,
  ReviewCatalogError,
  stageInstructions,
} from '../src/pipeline/catalog.js';

const REPO_ROOT = path.join(import.meta.dirname, '..');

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
  verification: verification
`;

const USER_PROMPT = `version: 1
id: security
stage: correctness
instructions: Look for security defects.
`;

const previousHome = process.env.TEN_X_CHAT_HOME;

afterEach(() => {
  if (previousHome === undefined) delete process.env.TEN_X_CHAT_HOME;
  else process.env.TEN_X_CHAT_HOME = previousHome;
});

describe('the catalog of the review definitions', () => {
  it('loads the packaged definitions of the application', () => {
    const catalog = builtinReviewCatalog();
    expect([...catalog.profiles.keys()]).toEqual(['quick', 'standard', 'deep', 'critical']);
    expect(catalog.prompts.size).toBe(5);
    const standard = catalog.profiles.get('standard');
    expect(standard?.coverage.roles).toEqual(['correctness', 'architecture', 'tests']);
    expect(standard?.coverage.verification).toBe(true);
    expect(standard?.coverage.settleEveryFinding).toBe(false);
    expect(catalog.profiles.get('critical')?.coverage.requiresIssue).toBe(true);
  });

  it('keeps the instructions of the built-in stages', () => {
    const catalog = builtinReviewCatalog();
    expect(stageInstructions(catalog, 'standard', 'correctness')).toContain('# Role: correctness');
    expect(stageInstructions(catalog, 'standard', 'verification')).toContain('# Verification');
  });

  it('reads the definitions of the user from the home of the application', () => {
    const home = homeWith({
      'profiles/security-review.yaml': USER_PROFILE,
      'prompts/security.yaml': USER_PROMPT,
    });
    const catalog = loadReviewCatalog({ home });
    expect(catalog.profiles.get('security-review')?.builtin).toBe(false);
    expect(catalog.prompts.get('security')?.stage).toBe('correctness');
    // The definitions of the application are still there, and they are not
    // shadowed by the ones of the user.
    expect(catalog.profiles.get('standard')?.builtin).toBe(true);
    expect(stageInstructions(catalog, 'standard', 'correctness')).toContain('# Role: correctness');
  });

  it('follows TEN_X_CHAT_HOME, like the rest of the data of the application', () => {
    const home = homeWith({ 'prompts/security.yaml': USER_PROMPT });
    process.env.TEN_X_CHAT_HOME = home;
    const catalog = loadReviewCatalog();
    expect(catalog.prompts.get('security')?.source).toContain(home);
  });

  it('treats a missing directory as an empty catalog', () => {
    const catalog = loadReviewCatalog({ home: scratchHome() });
    expect(catalog.profiles.size).toBe(4);
    expect(catalog.prompts.size).toBe(5);
  });

  it('refuses a malformed file and names it', () => {
    const cases: Record<string, string> = {
      'not yaml.yaml': 'id: [unclosed\n',
      'duplicate.yaml':
        'version: 1\nid: duplicate\nstage: correctness\ninstructions: a\ninstructions: b\n',
      'documents.yaml':
        'version: 1\nid: documents\nstage: correctness\ninstructions: a\n---\nversion: 1\n',
      'unknown.yaml':
        'version: 1\nid: unknown\nstage: correctness\ninstructions: a\nsurprise: true\n',
      'tag.yaml': 'version: 1\nid: tag\nstage: correctness\ninstructions: !!js/function (){}\n',
      'version.yaml': 'version: 2\nid: version\nstage: correctness\ninstructions: a\n',
    };
    for (const [name, content] of Object.entries(cases)) {
      const home = homeWith({ [`prompts/${name}`]: content });
      expect(() => loadReviewCatalog({ home }), name).toThrow(ReviewCatalogError);
      expect(() => loadReviewCatalog({ home }), name).toThrow(new RegExp(name.replace('.', '\\.')));
    }
  });

  it('refuses a file that is not a definition', () => {
    const home = homeWith({ 'prompts/notes.txt': 'hello' });
    expect(() => loadReviewCatalog({ home })).toThrow(/not a review definition/);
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

  it('refuses a definition of the user that shadows a built-in id', () => {
    const home = homeWith({
      'profiles/standard.yaml': `version: 1
id: standard
summary: the shadow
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
    let error: unknown;
    try {
      loadReviewCatalog({ home });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ReviewCatalogError);
    // The collision names both files: the one that defines the id and the one
    // that tries to take it.
    expect((error as Error).message).toContain('already defined by');
    expect((error as Error).message).toContain('standard.yaml');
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
         console.log(JSON.stringify({ profiles: [...catalog.profiles.keys()], prompts: catalog.prompts.size }));`,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(JSON.parse(output.trim())).toEqual({
      profiles: ['quick', 'standard', 'deep', 'critical'],
      prompts: 5,
    });
    // The test builds the whole package: it needs more than the usual budget.
  }, 180_000);
});
