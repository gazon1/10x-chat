import { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { inspectReviewCatalog, loadReviewCatalog } from '../src/pipeline/catalog.js';
import { resolveReviewProfile } from '../src/pipeline/stages.js';

/** A home of the application with nothing in it. */
function scratchHome(): string {
  return mkdtempSync(path.join(tmpdir(), '10x-chat-project-'));
}

/** A worktree with a `.git` marker in it. */
function scratchWorktree(): string {
  const root = mkdtempSync(path.join(tmpdir(), '10x-chat-worktree-'));
  mkdirSync(path.join(root, '.git'));
  return root;
}

/** Write a definition of a layer — the home or the repository. */
function writeDefinition(directory: string, name: string, content: string): string {
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, name);
  writeFileSync(file, content);
  return file;
}

/** A prompt of a layer. */
function prompt(id: string, instructions: string): string {
  return `version: 2\nid: ${id}\nstage: correctness\nrole:\n  title: A role\n  objective: An objective.\nworkflow:\n  - id: step\n    instruction: ${instructions}\nboundaries:\n  owns: [own]\n  excludes: [other]\n`;
}

/**
 * A profile of a layer.
 *
 * The coverage is the one of a profile the application would accept: the
 * verification and the assessment are on, because the layer of a repository
 * may not turn them off.
 */
function profile(
  id: string,
  promptId: string,
  coverage?: { verification?: boolean; assessment?: boolean },
): string {
  return `version: 1
id: ${id}
summary: the pass of the layer
coverage:
  roles: [correctness]
  verification: ${coverage?.verification ?? true}
  assessment: ${coverage?.assessment ?? true}
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: ${promptId}
  assessment: assessment
`;
}

describe('the definitions of a repository', () => {
  it('does not read the layer of the repository unless it is asked for', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the project.'),
    );

    // The code that is reviewed must not be able to change the instructions
    // of the reviewers: the layer of the repository is off by default.
    const catalog = loadReviewCatalog({ home, cwd: worktree });
    expect(catalog.prompts.security).toBeUndefined();
    expect(catalog.project).toBeUndefined();
  });

  it('adds the definitions of the repository when it is asked for', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the project.'),
    );

    const catalog = loadReviewCatalog({ home, cwd: worktree, includeProject: true });
    expect(catalog.prompts.security?.layer).toBe('project');
    expect(catalog.prompts.security?.instructions).toContain('from the project.');
    // The addition carries the kind of the definition: a profile and a prompt
    // live in two namespaces, and a bare id cannot say which is which.
    expect(catalog.project?.added).toEqual([{ id: 'security', kind: 'prompts' }]);
    expect(catalog.project?.root).toBe(worktree);
  });

  it('tells a profile of the repository from a prompt of the same id', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'profiles'),
      'security.yaml',
      profile('security', 'security'),
    );
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the project.'),
    );

    const catalog = loadReviewCatalog({ home, cwd: worktree, includeProject: true });
    // The two namespaces are apart: the repository may add both of the same id.
    expect(catalog.profiles.security?.layer).toBe('project');
    expect(catalog.prompts.security?.layer).toBe('project');
    expect(catalog.project?.added).toEqual([
      { id: 'security', kind: 'profiles' },
      { id: 'security', kind: 'prompts' },
    ]);
  });

  it('never lets the repository replace a definition of a trusted layer', () => {
    const home = scratchHome();
    writeDefinition(
      path.join(home, 'review', 'prompts'),
      'correctness.yaml',
      prompt('correctness', 'from the home.'),
    );
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'correctness.yaml',
      prompt('correctness', 'from the project.'),
    );

    const { catalog, errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    // The built-in prompt stays the one that runs, and the refusal is named.
    expect(catalog.prompts.correctness?.layer).toBe('home');
    expect(catalog.prompts.correctness?.instructions).toContain('from the home.');
    expect(errors.map((error) => error.message).join('\n')).toContain(
      'may not replace a definition',
    );
    expect(catalog.project?.refused).toEqual([
      {
        id: 'correctness',
        kind: 'prompts',
        owner: 'home',
        reason: expect.stringContaining('may not replace a definition'),
      },
    ]);
  });

  it('never lets the repository take the id of a broken copy of the user', () => {
    const home = scratchHome();
    // The copy of the user of the profile `standard` is broken: it shadows the
    // built-in one — there is no fallback — and the id stays the id of the
    // user all the same.
    writeDefinition(path.join(home, 'review', 'profiles'), 'standard.yaml', 'id: [unclosed\n');
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'profiles'),
      'standard.yaml',
      profile('standard', 'correctness'),
    );

    const { catalog, errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    // The broken copy shadows the built-in profile.
    expect(catalog.profiles.standard).toBeUndefined();
    // The repository may not take the id the user claims.
    expect(catalog.project?.refused).toEqual([
      {
        id: 'standard',
        kind: 'profiles',
        owner: 'home',
        reason: expect.stringContaining('may not replace a definition'),
      },
    ]);
    expect(errors.map((error) => error.message).join('\n')).toContain('standard.yaml');
  });

  it('never lets the repository take the id of a broken copy of the user (a prompt)', () => {
    const home = scratchHome();
    writeDefinition(path.join(home, 'review', 'prompts'), 'correctness.yaml', 'id: [unclosed\n');
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'correctness.yaml',
      prompt('correctness', 'from the project.'),
    );

    const { catalog } = inspectReviewCatalog({ home, cwd: worktree, includeProject: true });
    expect(catalog.prompts.correctness).toBeUndefined();
    expect(catalog.project?.refused).toEqual([
      {
        id: 'correctness',
        kind: 'prompts',
        owner: 'home',
        reason: expect.stringContaining('may not replace a definition'),
      },
    ]);
  });

  it('never lets the repository take the id two files of the user declare', () => {
    const home = scratchHome();
    // Two files of the user declare the id `security`: the id is ambiguous and
    // it leaves the catalog — and it is still the id of the user.
    writeDefinition(
      path.join(home, 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'one.'),
    );
    writeDefinition(
      path.join(home, 'review', 'prompts'),
      'security-review.yaml',
      prompt('security', 'two.'),
    );
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the project.'),
    );

    const { catalog } = inspectReviewCatalog({ home, cwd: worktree, includeProject: true });
    expect(catalog.prompts.security).toBeUndefined();
    expect(catalog.project?.refused.map((refusal) => refusal.id)).toEqual(['security']);
    expect(catalog.project?.refused[0]?.owner).toBe('home');
  });

  it('keeps the namespaces apart and adds the ids nobody claims', () => {
    const home = scratchHome();
    // The broken copy of the user is a **prompt** of the id `shared`: the
    // profile of the repository of the same id is a different id.
    writeDefinition(path.join(home, 'review', 'prompts'), 'shared.yaml', 'id: [unclosed\n');
    const worktree = scratchWorktree();
    const directory = path.join(worktree, '.agents', '10x-chat', 'review');
    writeDefinition(
      path.join(directory, 'profiles'),
      'shared.yaml',
      profile('shared', 'correctness'),
    );
    writeDefinition(
      path.join(directory, 'prompts'),
      'shared.yaml',
      prompt('shared', 'from the project.'),
    );
    writeDefinition(
      path.join(directory, 'prompts'),
      'fresh.yaml',
      prompt('fresh', 'from the project.'),
    );

    const { catalog } = inspectReviewCatalog({ home, cwd: worktree, includeProject: true });
    // The profile of the repository is added: the prompt of the user does not
    // make it ambiguous.
    expect(catalog.profiles.shared?.layer).toBe('project');
    // The prompt of the repository may not take the id the user claims.
    expect(catalog.prompts.shared).toBeUndefined();
    expect(catalog.project?.refused.map((refusal) => refusal.id)).toEqual(['shared']);
    // An id nobody claims is added.
    expect(catalog.prompts.fresh?.layer).toBe('project');
  });

  it('never lets the repository replace a packaged definition', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'correctness.yaml',
      prompt('correctness', 'from the project.'),
    );

    const { catalog } = inspectReviewCatalog({ home, cwd: worktree, includeProject: true });
    expect(catalog.prompts.correctness?.layer).toBe('packaged');
    expect(catalog.project?.refused.map((refusal) => refusal.owner)).toEqual(['packaged']);
  });

  it('never lets the repository turn the verification off', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'profiles'),
      'security-review.yaml',
      profile('security-review', 'security', { verification: false }),
    );
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the project.'),
    );

    const { catalog, errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    // The verification of the findings belongs to the application: a profile
    // of the repository that turns it off is refused and named.
    expect(catalog.profiles['security-review']).toBeUndefined();
    expect(errors.map((error) => error.message).join('\n')).toContain('disables the verification');
    expect(catalog.project?.refused.map((refusal) => refusal.reason)).toEqual([
      expect.stringContaining('disables the verification'),
    ]);

    // The stages that run are the ones of the application: the verification and
    // the assessment are there, whatever the repository asked for.
    const plan = resolveReviewProfile(catalog, 'standard');
    expect(plan.stages.map((stage) => stage.kind)).toContain('verification');
    expect(plan.stages.map((stage) => stage.kind)).toContain('assessment');
  });

  it('never lets the repository turn the advisory assessment off', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'profiles'),
      'security-review.yaml',
      profile('security-review', 'security', { assessment: false }),
    );
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the project.'),
    );

    const { catalog, errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    expect(catalog.profiles['security-review']).toBeUndefined();
    expect(errors.map((error) => error.message).join('\n')).toContain(
      'disables the advisory assessment',
    );
  });

  it('runs the verification and the assessment of a profile of the repository', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'profiles'),
      'security-review.yaml',
      profile('security-review', 'security'),
    );
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the project.'),
    );

    const catalog = loadReviewCatalog({ home, cwd: worktree, includeProject: true });
    // The stages that run are the ones of the plan — not the ones a file asked
    // for.
    const plan = resolveReviewProfile(catalog, 'security-review');
    expect(plan.stages.map((stage) => stage.kind)).toEqual([
      'reviewer',
      'verification',
      'normalize',
      'assessment',
    ]);
  });

  it('counts the ambiguity of the prompts of the repository apart from the profiles', () => {
    const home = scratchHome();
    // The home owns a **profile** of the id `security`.
    writeDefinition(
      path.join(home, 'review', 'profiles'),
      'security.yaml',
      profile('security', 'correctness'),
    );
    const worktree = scratchWorktree();
    const directory = path.join(worktree, '.agents', '10x-chat', 'review', 'prompts');
    writeDefinition(directory, 'security.yaml', prompt('security', 'one.'));
    writeDefinition(directory, 'security-review.yaml', prompt('security', 'two.'));

    const { catalog, errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    // The two prompts of the repository are ambiguous and the id leaves the
    // catalog: the profile of the home does not make them ambiguous, and the
    // two namespaces are apart.
    expect(catalog.prompts.security).toBeUndefined();
    expect(catalog.profiles.security?.layer).toBe('home');
    expect(errors.map((error) => error.message).join('\n')).toContain('more than one file');
  });

  it('counts the ambiguity of the profiles of the repository apart from the prompts', () => {
    const home = scratchHome();
    // The home owns a **prompt** of the id `security`.
    writeDefinition(
      path.join(home, 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the home.'),
    );
    const worktree = scratchWorktree();
    const directory = path.join(worktree, '.agents', '10x-chat', 'review', 'profiles');
    writeDefinition(directory, 'security.yaml', profile('security', 'correctness'));
    writeDefinition(directory, 'security-review.yaml', profile('security', 'correctness'));

    const { catalog, errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    expect(catalog.profiles.security).toBeUndefined();
    expect(catalog.prompts.security?.layer).toBe('home');
    expect(errors.map((error) => error.message).join('\n')).toContain('more than one file');
  });

  it('keeps a trusted definition when the file of the repository is broken', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(home, 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the home.'),
    );
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      'id: [unclosed\n',
    );

    const { catalog, errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    // A broken file of the repository is a problem of the repository: the
    // definition of the home stays where it is.
    expect(catalog.prompts.security?.layer).toBe('home');
    expect(errors.length).toBeGreaterThan(0);
  });

  it('lets the definition of the home win over the packaged one', () => {
    const home = scratchHome();
    writeDefinition(
      path.join(home, 'review', 'prompts'),
      'correctness.yaml',
      prompt('correctness', 'from the home.'),
    );

    const catalog = loadReviewCatalog({ home, cwd: scratchWorktree() });
    const correctness = catalog.prompts.correctness;
    expect(correctness?.layer).toBe('home');
    expect(correctness?.instructions).toContain('from the home.');
    // The packaged default is still the default of a home that holds no copy.
    expect(
      loadReviewCatalog({ home: scratchHome(), cwd: scratchWorktree() }).prompts.correctness?.layer,
    ).toBe('packaged');
  });

  it('finds the definitions from a nested directory of the repository', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'profiles'),
      'security-review.yaml',
      profile('security-review', 'security'),
    );
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the project.'),
    );
    const nested = path.join(worktree, 'src', 'deep');
    mkdirSync(nested, { recursive: true });

    const catalog = loadReviewCatalog({ home, cwd: nested, includeProject: true });
    expect(catalog.profiles['security-review']?.layer).toBe('project');
    expect(catalog.prompts.security?.instructions).toContain('from the project.');
  });

  it('behaves as before outside of a repository', () => {
    const home = scratchHome();
    writeDefinition(
      path.join(home, 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the home.'),
    );

    const catalog = loadReviewCatalog({ home, cwd: scratchHome() });
    expect(catalog.prompts.security?.layer).toBe('home');
    expect(catalog.prompts.correctness?.layer).toBe('packaged');
  });

  it('refuses an id that two files of the same layer declare', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    const directory = path.join(worktree, '.agents', '10x-chat', 'review', 'prompts');
    writeDefinition(directory, 'security.yaml', prompt('security', 'one.'));
    writeDefinition(directory, 'security-review.yaml', prompt('security', 'two.'));

    const { catalog, errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    // The id is ambiguous: it leaves the catalog and the error names the two
    // files that claim it.
    expect(catalog.prompts.security).toBeUndefined();
    expect(errors.map((error) => error.message).join('\n')).toContain('security.yaml');
    expect(errors.map((error) => error.message).join('\n')).toContain('security-review.yaml');
  });

  it('never falls back to a lower layer when the copy of the user is broken', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    writeDefinition(path.join(home, 'review', 'prompts'), 'security.yaml', 'id: [unclosed\n');

    const { catalog, errors } = inspectReviewCatalog({ home, cwd: worktree });
    // The broken copy shadows the id: a review that ran the packaged prompt
    // instead would run a review nobody asked for.
    expect(catalog.prompts.security).toBeUndefined();
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.source).toContain('security.yaml');
  });

  it('refuses an `.agents` directory that is a symbolic link', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    const outside = scratchHome();
    symlinkSync(outside, path.join(worktree, '.agents'));

    const { errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]?.message).toContain('symbolic link');
  });

  it('names the file of a definition of the repository', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    const file = writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'profiles'),
      'broken.yaml',
      'version: 2\nid: broken\n',
    );

    const { errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    expect(errors.map((error) => error.source)).toContain(file);
  });

  it('finds the definitions of a linked worktree in the worktree and not in the common git directory', () => {
    const home = scratchHome();
    const common = scratchHome();
    // A linked worktree holds a `.git` *file* that points at the common git
    // directory: the assets of the repository live in the worktree.
    const worktree = mkdtempSync(path.join(tmpdir(), '10x-chat-linked-'));
    writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(common, '.git')}\n`);
    writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'security.yaml',
      prompt('security', 'from the linked worktree.'),
    );

    const catalog = loadReviewCatalog({ home, cwd: worktree, includeProject: true });
    expect(catalog.prompts.security?.instructions).toContain('from the linked worktree.');
    expect(catalog.prompts.security?.source).toContain(worktree);
  });

  it('refuses a definition of the repository that points outside of it', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    const directory = path.join(worktree, '.agents', '10x-chat', 'review', 'prompts');
    mkdirSync(directory, { recursive: true });
    const outside = path.join(scratchHome(), 'outside.yaml');
    writeFileSync(outside, prompt('outside', 'from outside.'));
    symlinkSync(outside, path.join(directory, 'escape.yaml'));

    const { errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    expect(errors.map((error) => error.message).join('\n')).toContain('points outside of');
  });

  it('refuses a definition of the repository that is not a regular file', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    const directory = path.join(worktree, '.agents', '10x-chat', 'review', 'prompts');
    mkdirSync(path.join(directory, 'fifo.yaml'), { recursive: true });

    const { errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    expect(errors.map((error) => error.message).join('\n')).toContain('not a regular file');
  });

  it('refuses a definition of the repository that is not UTF-8', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    const directory = path.join(worktree, '.agents', '10x-chat', 'review', 'prompts');
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, 'binary.yaml'),
      Buffer.concat([
        Buffer.from('version: 2\nid: binary\nrole:\n  title: '),
        Buffer.from([0xc3, 0x28]),
      ]),
    );

    const { errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    expect(errors.map((error) => error.message).join('\n')).toContain('not valid UTF-8');
  });

  it('refuses a definition of the repository that is too large', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    const directory = path.join(worktree, '.agents', '10x-chat', 'review', 'prompts');
    writeDefinition(
      directory,
      'large.yaml',
      `version: 2\nid: large\nstage: correctness\nrole:\n  title: ${'a'.repeat(300 * 1024)}\n`,
    );

    const { errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
    });
    expect(errors.map((error) => error.message).join('\n')).toContain('larger than the limit');
  });

  it('refuses a definition of the repository that was replaced while it was read', () => {
    const home = scratchHome();
    const worktree = scratchWorktree();
    const file = writeDefinition(
      path.join(worktree, '.agents', '10x-chat', 'review', 'prompts'),
      'replaced.yaml',
      prompt('replaced', 'from the project.'),
    );
    // The replacement is a rename and not a removal: the new file gets its
    // own identity, and the loader can tell the two apart.
    const beforeRead = (): void => {
      const replacement = `${file}.new`;
      writeFileSync(replacement, prompt('replaced', 'from somewhere else.'));
      renameSync(replacement, file);
    };

    const { errors } = inspectReviewCatalog({
      home,
      cwd: worktree,
      includeProject: true,
      beforeRead,
    });
    expect(errors.map((error) => error.message).join('\n')).toContain('was replaced');
  });
});
