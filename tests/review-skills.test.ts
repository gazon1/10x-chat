import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { inspectProjectSkills } from '../src/skills.js';

/** A worktree with a `.git` marker in it. */
function scratchWorktree(): string {
  const root = mkdtempSync(path.join(tmpdir(), '10x-chat-skills-'));
  mkdirSync(path.join(root, '.git'));
  return root;
}

/** Write a skill of a repository and return its worktree. */
function skillOf(worktree: string, name: string, content: string | Buffer): string {
  const dir = path.join(worktree, '.agents', 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SKILL.md'), content);
  return worktree;
}

/** A skill of the Agent Skills format. */
function validSkill(name: string, description = 'what the skill does'): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\nThe instructions of the skill.\n`;
}

describe('the skills of a repository', () => {
  it('reads the skills of the worktree, from a nested directory as well', () => {
    const worktree = skillOf(scratchWorktree(), 'reviewer', validSkill('reviewer'));
    const nested = path.join(worktree, 'src', 'deep');
    mkdirSync(nested, { recursive: true });

    const { skills } = inspectProjectSkills(nested);
    expect(skills.map((skill) => skill.name)).toEqual(['reviewer']);
    expect(skills[0]?.problems).toEqual([]);
    expect(skills[0]?.description).toBe('what the skill does');
    expect(skills[0]?.file).toBe(path.join(worktree, '.agents', 'skills', 'reviewer', 'SKILL.md'));
  });

  it('has no skill outside of a repository', () => {
    expect(
      inspectProjectSkills(mkdtempSync(path.join(tmpdir(), '10x-chat-plain-'))).skills,
    ).toEqual([]);
  });

  it('names every problem of a skill', () => {
    const worktree = scratchWorktree();
    skillOf(worktree, 'no-frontmatter', '# just a document\n');
    skillOf(worktree, 'no-description', '---\nname: no-description\n---\n');
    skillOf(worktree, 'wrong-name', '---\nname: something-else\ndescription: d\n---\n');
    skillOf(worktree, 'broken-yaml', '---\nname: [unclosed\n---\n');

    const { skills, problems } = inspectProjectSkills(worktree);
    expect(skills).toHaveLength(4);
    expect(problems.join('\n')).toContain('no-frontmatter');
    expect(problems.join('\n')).toContain('no-description');
    expect(problems.join('\n')).toContain('wrong-name');
    expect(problems.join('\n')).toContain('broken-yaml');
    expect(problems.join('\n')).toContain('frontmatter');
  });

  it('refuses a SKILL.md that is a symbolic link', () => {
    const worktree = scratchWorktree();
    const dir = path.join(worktree, '.agents', 'skills', 'linked');
    mkdirSync(dir, { recursive: true });
    const outside = path.join(scratchWorktree(), 'SKILL.md');
    writeFileSync(outside, validSkill('linked'));
    symlinkSync(outside, path.join(dir, 'SKILL.md'));

    const { problems } = inspectProjectSkills(worktree);
    expect(problems.join('\n')).toContain('symbolic link');
  });

  it('refuses a SKILL.md that is not valid UTF-8', () => {
    const worktree = scratchWorktree();
    skillOf(worktree, 'binary', Buffer.from([0xff, 0xfe, 0x00, 0x01]));

    const { problems } = inspectProjectSkills(worktree);
    expect(problems.join('\n')).toContain('not valid UTF-8');
  });

  it('refuses a SKILL.md that is too large', () => {
    const worktree = scratchWorktree();
    skillOf(worktree, 'huge', `---\nname: huge\ndescription: d\n---\n${'a'.repeat(256 * 1024)}`);

    const { problems } = inspectProjectSkills(worktree);
    expect(problems.join('\n')).toContain('larger than the limit');
  });

  it('refuses a frontmatter that expands too many aliases', () => {
    // A billion laughs is not a skill: the reader bounds the aliases a
    // frontmatter may expand.
    const aliases = Array.from({ length: 150 }, () => '*a').join(', ');
    const worktree = scratchWorktree();
    skillOf(worktree, 'bomb', `---\nname: bomb\ndescription: d\na: &a [a]\nb: [${aliases}]\n---\n`);

    const { problems } = inspectProjectSkills(worktree);
    expect(problems.join('\n')).toContain('not valid YAML');
  });

  it('refuses a skill whose directory is a symbolic link', () => {
    const worktree = scratchWorktree();
    const outside = scratchWorktree();
    mkdirSync(path.join(outside, '.agents', 'skills', 'elsewhere'), { recursive: true });
    mkdirSync(path.join(worktree, '.agents', 'skills'), { recursive: true });
    symlinkSync(
      path.join(outside, '.agents', 'skills', 'elsewhere'),
      path.join(worktree, '.agents', 'skills', 'linked'),
    );

    const { problems } = inspectProjectSkills(worktree);
    expect(problems.join('\n')).toContain('symbolic link');
  });

  it('refuses a SKILL.md that was replaced between the check and the read', () => {
    const worktree = scratchWorktree();
    skillOf(worktree, 'swapped', validSkill('swapped'));
    const file = path.join(worktree, '.agents', 'skills', 'swapped', 'SKILL.md');

    const { problems } = inspectProjectSkills(worktree, {
      // The file is replaced after it was found and before it is opened: the
      // file that is read is not the file that was checked.
      beforeRead: () => {
        const other = path.join(worktree, '.agents', 'skills', 'swapped', 'other.md');
        writeFileSync(other, validSkill('swapped'));
        renameSync(other, file);
      },
    });
    expect(problems.join('\n')).toContain('replaced');
  });

  it('refuses a SKILL.md that is a FIFO instead of waiting for a writer', () => {
    const worktree = scratchWorktree();
    const dir = path.join(worktree, '.agents', 'skills', 'fifo');
    mkdirSync(dir, { recursive: true });
    execFileSync('mkfifo', [path.join(dir, 'SKILL.md')]);

    const { problems } = inspectProjectSkills(worktree);
    expect(problems.join('\n')).toContain('not a regular file');
  });
});
