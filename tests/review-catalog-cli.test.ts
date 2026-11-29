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

const USER_PROMPT = `version: 1
id: security
stage: correctness
instructions: Look for security defects.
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
});
