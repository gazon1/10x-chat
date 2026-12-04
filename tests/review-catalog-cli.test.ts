import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createReviewCommand } from '../src/cli/review.js';

let home = '';

/** A definition of the user — a profile and the prompt it names. */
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
  objective: Look for security defects.
workflow:
  - instruction: Look for security defects.
boundaries:
  owns: [security]
  excludes: [redesign]
`;

/**
 * Run a command of the CLI and return everything it printed and its exit code.
 *
 * A command that refuses itself calls `process.exit(1)`: the call is caught
 * here, so the test sees the code and the output of the refusal.
 */
async function run(args: string[]): Promise<{ output: string; code: number }> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exit;
  let code = 0;
  console.log = (...a: unknown[]) => logs.push(a.join(' '));
  console.error = (...a: unknown[]) => logs.push(a.join(' '));
  (process.exit as (code?: number) => never) = (value?: number) => {
    code = value ?? 0;
    throw new Error('exit');
  };
  try {
    await createReviewCommand().parseAsync(args, { from: 'user' });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'exit') throw error;
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exit = origExit;
  }
  return { output: logs.join('\n'), code };
}

/** Write a definition of the user under the home of the application. */
async function writeDefinition(kind: 'profiles' | 'prompts', name: string, content: string) {
  const dir = path.join(home, 'review', kind);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), content, 'utf-8');
}

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-review-cli-'));
  process.env.TEN_X_CHAT_HOME = home;
  await mkdir(home, { recursive: true });
});

afterEach(() => {
  delete process.env.TEN_X_CHAT_HOME;
});

describe('the catalog commands of the review', () => {
  it('lists the built-in profiles and the ones of the user', async () => {
    await writeDefinition('profiles', 'security-review.yaml', USER_PROFILE);
    await writeDefinition('prompts', 'security.yaml', USER_PROMPT);

    const { output, code } = await run(['profiles', 'list']);
    expect(code).toBe(0);
    for (const id of ['quick', 'standard', 'deep', 'critical', 'security-review']) {
      expect(output).toContain(id);
    }
    // The source of every definition is named: the built-in ones are not the
    // ones of the user, and a user never shadows a built-in id.
    expect(output).toMatch(/security-review\s+user/);
    expect(output).toMatch(/standard\s+built-in/);
  });

  it('shows the effective stages, the prompts and the gate of a profile', async () => {
    await writeDefinition('profiles', 'security-review.yaml', USER_PROFILE);
    await writeDefinition('prompts', 'security.yaml', USER_PROMPT);

    const { output, code } = await run(['profiles', 'show', 'security-review']);
    expect(code).toBe(0);
    expect(output).toContain('Profile: security-review (user)');
    expect(output).toContain('Summary: the security pass');
    expect(output).toContain('may approve — yes');
    // The stages are the effective ones, in the order they run, and the
    // prompt of every stage is named.
    expect(output).toContain('review-correctness');
    expect(output).toContain('prompt: security');
    expect(output).toContain('verification (owned by the application)');
    // The stages the profile omits are named as well.
    expect(output).toContain('Omitted stages:');
    expect(output).toContain('review-architecture');
    expect(output).toContain('assessment');
  });

  it('reports the format version and the path of every definition', async () => {
    await writeDefinition('profiles', 'security-review.yaml', USER_PROFILE);
    await writeDefinition('prompts', 'security.yaml', USER_PROMPT);

    // The listing says which version a file carries and where it was read
    // from: a file of a newer version is visible before it is run.
    const profiles = await run(['profiles', 'list']);
    expect(profiles.code).toBe(0);
    expect(profiles.output).toMatch(/VERSION/);
    expect(profiles.output).toMatch(/PATH/);
    expect(profiles.output).toMatch(/security-review\s+user\s+1\s+yes/);
    expect(profiles.output).toContain(
      path.join(home, 'review', 'profiles', 'security-review.yaml'),
    );

    const prompts = await run(['prompts', 'list']);
    expect(prompts.code).toBe(0);
    expect(prompts.output).toMatch(/security\s+user\s+2\s+correctness/);
    expect(prompts.output).toContain(path.join(home, 'review', 'prompts', 'security.yaml'));
  });

  it('shows the format version of a definition', async () => {
    const profile = await run(['profiles', 'show', 'standard']);
    expect(profile.code).toBe(0);
    expect(profile.output).toContain('Format version: 1');

    const prompt = await run(['prompts', 'show', 'correctness']);
    expect(prompt.code).toBe(0);
    // The packaged prompt of the stage is of the structured format version 2;
    // the profile of the application is of the version 1 format.
    expect(prompt.output).toContain('Format version: 2');
  });

  it('refuses a definition of a format version it does not read, and names the version', async () => {
    await writeDefinition(
      'prompts',
      'future.yaml',
      'version: 99\nid: future\nstage: correctness\ninstructions: from the future\n',
    );

    const { output, code } = await run(['profiles', 'validate']);
    expect(code).toBe(1);
    expect(output).toContain('future.yaml');
    expect(output).toContain('format version 99');
    // A version nobody knows is not the migration case: the refusal says the
    // format and nothing more, because there is nothing to migrate to.
    expect(output).not.toContain('rewrite the file as version 2');
  });

  it('names the migration of a version 1 prompt, and never guesses it', async () => {
    // The version 1 format is gone. A file of it is refused with what to
    // write instead: the reader is left with a task, not with a puzzle.
    await writeDefinition(
      'prompts',
      'house.yaml',
      [
        'version: 1',
        'id: house',
        'stage: correctness',
        'instructions: |-',
        '  # Independent house reviewer',
        '',
        '  Look for the house style.',
        '',
      ].join('\n'),
    );

    const { output, code } = await run(['profiles', 'validate']);
    expect(code).toBe(1);
    expect(output).toContain('house.yaml');
    expect(output).toContain('format version 1');
    expect(output).toContain('rewrite the file as version 2');
    expect(output).toContain('role, the workflow and the boundaries');
    expect(output).toContain('docs/review-custom-pipelines.md');
    // The file is not rewritten behind the back of its author.
    expect(await readFile(path.join(home, 'review', 'prompts', 'house.yaml'), 'utf-8')).toContain(
      'version: 1',
    );
  });

  it('names the profiles it knows when it is asked for one that does not exist', async () => {
    const { output, code } = await run(['profiles', 'show', 'nope']);
    expect(code).toBe(1);
    expect(output).toContain('Unknown review profile');
    expect(output).toContain('quick, standard, deep, critical');
  });

  it('validates every definition and reports every problem of it', async () => {
    const clean = await run(['profiles', 'validate']);
    expect(clean.code).toBe(0);
    expect(clean.output).toContain('No problem found.');

    // Two broken files: the validator names both of them, and it names the
    // line of the YAML that is wrong.
    await writeDefinition('prompts', 'broken.yaml', 'id: [unclosed\n');
    await writeDefinition('profiles', 'wrong.yaml', 'version: 2\nid: wrong\n');

    const broken = await run(['profiles', 'validate']);
    expect(broken.code).toBe(1);
    expect(broken.output).toContain('broken.yaml');
    expect(broken.output).toMatch(/line \d+, column \d+/);
    expect(broken.output).toContain('wrong.yaml');
  });

  it('refuses an id that two files declare and names it', async () => {
    // The id of a definition is the name of its file, and two files that
    // declare one id make it ambiguous: the definition leaves the catalog, and
    // the validator names the files that claim it.
    await writeDefinition('profiles', 'security-review.yaml', USER_PROFILE);
    await writeDefinition('prompts', 'security.yaml', USER_PROMPT);
    await writeDefinition('prompts', 'security-custom.yaml', USER_PROMPT);

    const { output, code } = await run(['profiles', 'validate']);
    expect(code).toBe(1);
    expect(output).toContain('declared by more than one file');
    expect(output).toContain('security-custom.yaml');

    // The ambiguous prompt is not in the catalog any more: only the prompts
    // that can be used are listed.
    const prompts = await run(['prompts', 'list']);
    expect(prompts.code).toBe(0);
    expect(prompts.output).not.toContain('security');
  });

  it('says that a list with a broken definition is not the whole catalog', async () => {
    // A broken file of the user does not break a listing — but a listing that
    // looks complete when it is not is a lie, and the warning says so.
    await writeDefinition('prompts', 'security.yaml', USER_PROMPT);
    await writeDefinition('prompts', 'broken.yaml', 'id: [unclosed\n');

    for (const args of [
      ['profiles', 'list'],
      ['prompts', 'list'],
    ]) {
      const list = await run(args);
      expect(list.code).toBe(0);
      expect(list.output).toContain('not the whole catalog');
      expect(list.output).toContain('review profiles validate');
    }

    // The validator is where every problem of the catalog is named.
    const validate = await run(['profiles', 'validate']);
    expect(validate.code).toBe(1);
    expect(validate.output).toContain('broken.yaml');
  });

  it('lists the prompts and shows the instructions of one of them', async () => {
    await writeDefinition('prompts', 'security.yaml', USER_PROMPT);

    const list = await run(['prompts', 'list']);
    expect(list.code).toBe(0);
    expect(list.output).toContain('security');
    expect(list.output).toContain('correctness');

    const shown = await run(['prompts', 'show', 'security']);
    expect(shown.code).toBe(0);
    expect(shown.output).toContain('Prompt: security (user)');
    expect(shown.output).toContain('Stage: correctness');
    expect(shown.output).toContain('Look for security defects.');
  });

  it('names the prompts it knows when it is asked for one that does not exist', async () => {
    const { output, code } = await run(['prompts', 'show', 'nope']);
    expect(code).toBe(1);
    expect(output).toContain('Unknown review prompt');
    expect(output).toContain('correctness');
  });

  it('never writes the definitions of the user', async () => {
    await writeDefinition('profiles', 'security-review.yaml', USER_PROFILE);
    await writeDefinition('prompts', 'security.yaml', USER_PROMPT);
    const file = path.join(home, 'review', 'profiles', 'security-review.yaml');
    const before = await readFile(file, 'utf-8');

    await run(['profiles', 'list']);
    await run(['profiles', 'show', 'security-review']);
    await run(['profiles', 'validate']);
    await run(['prompts', 'list']);

    expect(await readFile(file, 'utf-8')).toBe(before);
  });

  it('reads the definitions of the repository only with --project-config', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-project-cli-'));
    await mkdir(path.join(worktree, '.git'), { recursive: true });
    const directory = path.join(worktree, '.agents', '10x-chat', 'review', 'prompts');
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'security.yaml'),
      'version: 2\nid: security\nstage: correctness\nrole:\n  title: Repository role\n  objective: From the repository.\nworkflow:\n  - instruction: From the repository.\nboundaries:\n  owns: [own]\n  excludes: [other]\n',
      'utf-8',
    );

    const before = process.cwd();
    process.chdir(worktree);
    try {
      // The layer of a repository is not read by default: the code that is
      // reviewed must not be able to change the instructions of the reviewers.
      const plain = await run(['prompts', 'list']);
      expect(plain.code).toBe(0);
      expect(plain.output).not.toContain('From the repository.');
      expect(plain.output).not.toContain('definitions of the repository are included');

      // The user asks for it, and the listing says what the layer did.
      const asked = await run(['prompts', 'list', '--project-config']);
      expect(asked.code).toBe(0);
      expect(asked.output).toContain('definitions of the repository are included');
      expect(asked.output).toContain('security');
      expect(asked.output).toContain('They added prompts: security.');
    } finally {
      process.chdir(before);
    }
  });
});

describe('the lifecycle of the editable definitions', () => {
  it('materializes the packaged definitions into the home', async () => {
    const { output, code } = await run(['init']);
    expect(code).toBe(0);
    expect(output).toContain('Materialized');

    const prompt = await readFile(
      path.join(home, 'review', 'prompts', 'correctness.yaml'),
      'utf-8',
    );
    expect(prompt).toContain('id: correctness');
    const profile = await readFile(path.join(home, 'review', 'profiles', 'standard.yaml'), 'utf-8');
    expect(profile).toContain('id: standard');
  });

  it('names the copies of an older format and points at the reset', async () => {
    // A home that holds the copies of a release: `init` keeps every file it
    // finds, the packaged definition runs in the place of the copies, and the
    // user is told which files are behind and how to bring one up to date.
    const v1 = await readFile(
      path.join(
        import.meta.dirname,
        'fixtures',
        'released-prompts',
        'v1-first',
        'correctness.yaml',
      ),
      'utf-8',
    );
    await writeDefinition('prompts', 'correctness.yaml', v1);

    const { output, code } = await run(['init']);
    expect(code).toBe(0);
    expect(output).toContain('correctness');
    expect(output).toContain('review prompts reset');
    // The copy is kept: the file of the home is never replaced by the command.
    expect(await readFile(path.join(home, 'review', 'prompts', 'correctness.yaml'), 'utf-8')).toBe(
      v1,
    );
  });

  it('never overwrites an edit when it is initialized again', async () => {
    await run(['init']);
    const file = path.join(home, 'review', 'prompts', 'correctness.yaml');
    await writeFile(file, 'my own version\n');

    const { output, code } = await run(['init']);
    expect(code).toBe(0);
    expect(await readFile(file, 'utf-8')).toBe('my own version\n');
    expect(output).toContain('already there');
  });

  it('restores one definition from the package', async () => {
    await run(['init']);
    const file = path.join(home, 'review', 'prompts', 'correctness.yaml');
    await writeFile(file, 'my own version\n');

    const { output, code } = await run(['prompts', 'reset', 'correctness']);
    expect(code).toBe(0);
    expect(output).toContain('Restored');
    expect(await readFile(file, 'utf-8')).toContain('id: correctness');
  });

  it('asks for an id or the --all flag before it resets', async () => {
    const { output, code } = await run(['profiles', 'reset']);
    expect(code).toBe(1);
    expect(output).toContain('--all');
  });

  it('restores every built-in profile with --all', async () => {
    await run(['init']);
    const file = path.join(home, 'review', 'profiles', 'standard.yaml');
    await writeFile(file, 'my own version\n');

    const { output, code } = await run(['profiles', 'reset', '--all']);
    expect(code).toBe(0);
    expect(output).toContain('Restored');
    expect(await readFile(file, 'utf-8')).toContain('id: standard');
  });

  it('refuses to reset an id that is not a built-in one', async () => {
    const { output, code } = await run(['prompts', 'reset', 'nope']);
    expect(code).toBe(1);
    expect(output).toContain('not a built-in');
  });
});
