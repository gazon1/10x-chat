/**
 * The skills of a repository — the `.agents/skills` directory.
 *
 * A skill is a directory with a `SKILL.md` in it, and the format is the one
 * of the Agent Skills: a frontmatter with the metadata of the skill, and the
 * instructions below it. A skill of a repository is **data**: it is read and
 * shown, and it is never executed because the repository holds it.
 *
 * The rules of the boundary:
 *
 * - only the exact paths of the convention are read — `.agents/skills/<name>/SKILL.md`;
 * - the `.agents` directory and the skills directory are checked against the
 *   root of the worktree: a link in the middle would move the skills out of
 *   the repository while every path of them still looks ordinary;
 * - a file that is not a regular file, a file that is not valid UTF-8 and a
 *   file that is too large are refused;
 * - the identity of the file is taken before it is opened and compared with
 *   the one it has when it is read: a file that was replaced in between is
 *   refused;
 * - the frontmatter must hold a `name` and a `description`, the name must be
 *   the name of the directory, and both must follow the conventions of the
 *   Agent Skills.
 */

import { lstatSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  checkContainedDirectory,
  checkTrustedRoot,
  type DirectoryProblem,
  errorMessage,
  isMissing,
  readTrustedText,
  TrustedFileError,
} from './core/trusted-files.js';
import { findWorktreeRoot, getProjectAgentsDir, getProjectSkillsDir } from './paths.js';

/**
 * The parser is loaded when a skill is read, not when this module is
 * imported: a command that never touches a skill must not pay for it.
 */
const load = createRequire(import.meta.url);

let yamlModule: typeof import('yaml') | undefined;

function yaml(): typeof import('yaml') {
  if (!yamlModule) {
    yamlModule = load('yaml') as typeof import('yaml');
  }
  return yamlModule;
}

/** The largest skill file the reader reads — a skill is text, not a payload. */
const MAX_SKILL_BYTES = 256 * 1024;

/** The most aliases a frontmatter may expand — a billion laughs is not a skill. */
const MAX_ALIAS_COUNT = 100;

/** The longest name a skill may have. */
const MAX_NAME_LENGTH = 64;

/** The longest description a skill may have. */
const MAX_DESCRIPTION_LENGTH = 1024;

/**
 * The shape of the name of a skill: lowercase letters, digits and single
 * hyphens. A name that starts or ends with a hyphen, or that holds two in a
 * row, is refused.
 */
const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A skill of a repository. */
export interface ProjectSkill {
  /** The name of the skill — the name of its directory. */
  readonly name: string;
  /** The directory of the skill. */
  readonly dir: string;
  /** The file that holds the skill. */
  readonly file: string;
  /** The description of the frontmatter, when it holds one. */
  readonly description?: string;
  /** What is wrong with the skill — an empty list means it is sound. */
  readonly problems: readonly string[];
  /**
   * The text of the skill — the file as it was read.
   *
   * The file is read once, when the skill is found, and the text is kept:
   * a skill that is shown is the skill that was checked, never a file that
   * was opened a second time.
   */
  readonly text?: string;
}

/**
 * The frontmatter of a skill and the text below it.
 *
 * The frontmatter is the block between the first `---` and the next one. A
 * file without one is not a skill of the Agent Skills format, and it is
 * refused by name.
 */
function splitFrontmatter(text: string): { frontmatter: string; body: string } | undefined {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return undefined;
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (end < 0) return undefined;
  return {
    frontmatter: lines.slice(1, end).join('\n'),
    body: lines.slice(end + 1).join('\n'),
  };
}

/**
 * One skill of a directory — read and checked.
 *
 * Every problem of a skill is collected: a user who fixed one mistake should
 * not have to run the check again to find the next one.
 *
 * The file of the skill is checked before it is read, and its identity is
 * compared with the one it had when it was checked: a file that was replaced
 * between the two is refused, and the skill that is shown is the skill that
 * was checked.
 */
function readSkill(
  dir: string,
  name: string,
  expected: { dev: number; ino: number },
  beforeRead?: () => void,
): ProjectSkill {
  const file = path.join(dir, 'SKILL.md');
  const problems: string[] = [];
  let description: string | undefined;

  // The identity of the file is taken before it is opened: the file that is
  // read must be the file that was checked.
  let identity: { dev: number; ino: number };
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      return { name, dir, file, problems: ['SKILL.md is a symbolic link'] };
    }
    if (!stat.isFile()) {
      return { name, dir, file, problems: ['SKILL.md is not a regular file'] };
    }
    identity = { dev: stat.dev, ino: stat.ino };
  } catch (error) {
    return {
      name,
      dir,
      file,
      problems: [`SKILL.md cannot be read — ${errorMessage(error)}`],
    };
  }

  let text: string;
  try {
    // The file is opened once, without following a link, and the identity it
    // has at that moment is compared with the one it had when it was found.
    beforeRead?.();
    text = readTrustedText(file, MAX_SKILL_BYTES, {
      noFollow: true,
      expected: identity,
    });
  } catch (error) {
    if (error instanceof TrustedFileError) {
      const reason =
        error.kind === 'link'
          ? 'SKILL.md is a symbolic link'
          : error.kind === 'not-a-file'
            ? 'SKILL.md is not a regular file'
            : `SKILL.md ${error.reason}`;
      return { name, dir, file, problems: [reason] };
    }
    throw error;
  }

  // The directory of the skill may have been replaced while its file was
  // read: a link that points outside of the repository would have been read
  // through the path of the skill. The identity of the directory is compared
  // with the one it had when it was found.
  try {
    const current = lstatSync(dir);
    if (current.dev !== expected.dev || current.ino !== expected.ino) {
      return {
        name,
        dir,
        file,
        problems: ['the directory of the skill was replaced while it was read'],
      };
    }
  } catch (error) {
    return {
      name,
      dir,
      file,
      problems: [`the directory of the skill cannot be read — ${errorMessage(error)}`],
    };
  }

  const parts = splitFrontmatter(text);
  if (!parts) {
    return {
      name,
      dir,
      file,
      problems: ['SKILL.md has no frontmatter — it must start with a block of `---`'],
    };
  }

  let metadata: unknown;
  try {
    const documents = yaml().parseAllDocuments(parts.frontmatter, { uniqueKeys: true });
    if (documents.length !== 1) {
      return {
        name,
        dir,
        file,
        problems: [
          `the frontmatter holds ${documents.length} documents — a skill holds exactly one`,
        ],
      };
    }
    const document = documents[0];
    const failures = [...(document?.errors ?? []), ...(document?.warnings ?? [])];
    if (failures.length > 0) {
      return {
        name,
        dir,
        file,
        problems: [
          `the frontmatter is not valid YAML — ${failures.map((p) => p.message).join('; ')}`,
        ],
      };
    }
    // The aliases of a frontmatter are a resource, not a convenience: a
    // document that expands too many of them is refused.
    metadata = document?.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { name, dir, file, problems: [`the frontmatter is not valid YAML — ${message}`] };
  }
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return { name, dir, file, problems: ['the frontmatter is not a mapping'] };
  }
  const fields = metadata as Record<string, unknown>;
  if (typeof fields.name !== 'string' || fields.name.trim() === '') {
    problems.push('the frontmatter names no skill');
  } else if (fields.name !== name) {
    problems.push(
      `the frontmatter names the skill "${fields.name}", and the directory is "${name}"`,
    );
  } else if (fields.name.length > MAX_NAME_LENGTH) {
    problems.push(`the name of the skill is longer than ${MAX_NAME_LENGTH} characters`);
  } else if (!NAME_PATTERN.test(fields.name)) {
    problems.push('the name of the skill must hold lowercase letters, digits and single hyphens');
  }
  if (typeof fields.description !== 'string' || fields.description.trim() === '') {
    problems.push('the frontmatter holds no description');
  } else {
    if (fields.description.length > MAX_DESCRIPTION_LENGTH) {
      problems.push(
        `the description of the skill is longer than ${MAX_DESCRIPTION_LENGTH} characters`,
      );
    }
    description = fields.description;
  }

  return { name, dir, file, description, problems, text };
}

/**
 * What is wrong with a directory of the repository.
 *
 * The wording is the one of the boundary: a link, a path that is not a
 * directory, a path that points outside of the repository.
 */
function describeDirectory(problem: DirectoryProblem): string {
  switch (problem.kind) {
    case 'link':
      return 'is a symbolic link — the assets of a repository may not point outside of it';
    case 'not-a-directory':
      return 'is not a directory';
    case 'outside':
      return 'points outside of the repository';
    case 'outside-the-root':
      return 'is not inside of the repository';
    case 'unreadable':
      return `cannot be read — ${problem.message ?? 'unknown reason'}`;
    case 'missing':
      return 'does not exist';
  }
}

/** The skills of a repository and the problems of them. */
interface SkillScan {
  readonly skills: readonly ProjectSkill[];
  readonly problems: readonly string[];
}

/**
 * The skills of the repository the process runs in.
 *
 * A directory that is not inside a worktree has no project skills, and that
 * is not an error. The lookup walks up from the working directory: the root of
 * the worktree is found from a nested directory as well.
 */
function scanProjectSkills(cwd: string, beforeRead?: () => void): SkillScan {
  const worktree = findWorktreeRoot(cwd);
  if (!worktree) return { skills: [], problems: [] };

  // The `.agents` directory is the root of the assets of the repository: it
  // may not be a link, and it may not point outside of the worktree.
  const agents = getProjectAgentsDir(worktree);
  const root = checkTrustedRoot(worktree, agents);
  if (!root.ok) {
    if (root.problem.kind === 'missing') return { skills: [], problems: [] };
    return {
      skills: [],
      problems: [`${root.problem.path}: ${describeDirectory(root.problem)}`],
    };
  }

  const skillsDir = getProjectSkillsDir(worktree);
  const contained = checkContainedDirectory(agents, skillsDir);
  if (!contained.ok) {
    if (contained.problem.kind === 'missing') return { skills: [], problems: [] };
    return {
      skills: [],
      problems: [`${contained.problem.path}: ${describeDirectory(contained.problem)}`],
    };
  }

  let entries: string[];
  try {
    entries = readdirSync(skillsDir);
  } catch (error) {
    return {
      skills: [],
      problems: [
        `${skillsDir}: the skills of the repository cannot be read — ${errorMessage(error)}`,
      ],
    };
  }

  const skills: ProjectSkill[] = [];
  for (const entry of entries.sort()) {
    if (entry.startsWith('.')) continue;
    const dir = path.join(skillsDir, entry);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(dir);
    } catch (error) {
      if (isMissing(error)) continue;
      skills.push({
        name: entry,
        dir,
        file: path.join(dir, 'SKILL.md'),
        problems: [`the directory of the skill cannot be read — ${errorMessage(error)}`],
      });
      continue;
    }
    if (stat.isSymbolicLink()) {
      skills.push({
        name: entry,
        dir,
        file: path.join(dir, 'SKILL.md'),
        problems: ['the directory of the skill is a symbolic link'],
      });
      continue;
    }
    if (!stat.isDirectory()) {
      skills.push({
        name: entry,
        dir,
        file: path.join(dir, 'SKILL.md'),
        problems: ['the skill is not a directory'],
      });
      continue;
    }
    skills.push(readSkill(dir, entry, { dev: stat.dev, ino: stat.ino }, beforeRead));
  }
  return { skills, problems: [] };
}

/**
 * The text of a skill — the file as it was read.
 *
 * The text of a skill of a repository is data: it is shown and never run. A
 * skill with a problem has no text: it was not read, and the file it names is
 * not shown in its place.
 */
export function readSkillText(skill: ProjectSkill): string {
  if (skill.text === undefined) {
    throw new Error(
      `The skill "${skill.name}" cannot be shown — ${skill.problems[0] ?? 'it was not read'}`,
    );
  }
  return skill.text;
}

/**
 * How the skills of a repository are inspected.
 */
export interface InspectProjectSkillsOptions {
  /**
   * Called after the file of a skill was found and before it is opened.
   *
   * It is the seam of the test: a caller that replaces the file in between
   * sees the reader refuse it, because the file it reads is not the file it
   * looked at.
   */
  readonly beforeRead?: () => void;
}

/**
 * The skills of a repository and the problems of them.
 */
export function inspectProjectSkills(
  cwd: string = process.cwd(),
  options: InspectProjectSkillsOptions = {},
): {
  readonly skills: readonly ProjectSkill[];
  readonly problems: readonly string[];
} {
  const scan = scanProjectSkills(cwd, options.beforeRead);
  const problems: string[] = [...scan.problems];
  for (const skill of scan.skills) {
    for (const problem of skill.problems) {
      problems.push(`${skill.file}: ${problem}`);
    }
  }
  return { skills: scan.skills, problems };
}
