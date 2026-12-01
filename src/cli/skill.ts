import { cp, mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { Command } from 'commander';
import { inspectProjectSkills, readSkillText } from '../skills.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getSkillSourceDir(): string {
  // Navigate from src/cli/ or dist/cli/ up to project root, then into skills/
  return path.resolve(__dirname, '..', '..', 'skills', '10x-chat');
}

function getSkillTargetDir(): string {
  return path.join(os.homedir(), '.codex', 'skills', '10x-chat');
}

export function createSkillCommand(): Command {
  const cmd = new Command('skill').description('Manage the 10x-chat agent skill');

  cmd
    .command('install')
    .description('Install SKILL.md into the agent skills directory')
    .action(async () => {
      const sourceDir = getSkillSourceDir();
      const targetDir = getSkillTargetDir();

      try {
        await mkdir(targetDir, { recursive: true });
        await cp(sourceDir, targetDir, { recursive: true, force: true });
        console.log(chalk.green(`✓ Skill installed to ${targetDir}`));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(chalk.red(`Failed to install skill: ${message}`));
        process.exit(1);
      }
    });

  cmd
    .command('list')
    .description('List the skills of the application and the skills of the repository')
    .action(() => {
      const { skills, problems } = inspectProjectSkills();
      console.log('10x-chat            packaged');
      for (const skill of skills) {
        const state = skill.problems.length === 0 ? 'ok' : `broken — ${skill.problems[0]}`;
        console.log(`${skill.name.padEnd(20)}${state} — ${skill.file}`);
      }
      // The problems of the directories are named too: a list that looks
      // complete when it is not is a lie.
      for (const problem of problems) console.error(chalk.red(problem));
    });

  cmd
    .command('show [name]')
    .description(
      'Display the SKILL.md content — of the packaged skill or of a skill of the repository',
    )
    .action(async (name?: string) => {
      if (name) {
        // The skills are found once: the skill that is shown is the skill
        // that was checked.
        const { skills } = inspectProjectSkills();
        const skill = skills.find((entry) => entry.name === name);
        if (!skill) {
          const known = skills.map((entry) => entry.name);
          console.error(
            chalk.red(
              `Unknown skill: ${JSON.stringify(name)}${known.length > 0 ? ` (available: ${known.join(', ')})` : ''}`,
            ),
          );
          process.exit(1);
        }
        // The text of a skill of a repository is data: it is shown and never
        // run. A skill that was not read is not shown in the place of the
        // file it names.
        try {
          console.log(readSkillText(skill));
        } catch (error) {
          console.error(
            chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`),
          );
          process.exit(1);
        }
        return;
      }
      const sourceDir = getSkillSourceDir();
      const skillPath = path.join(sourceDir, 'SKILL.md');
      try {
        const content = await readFile(skillPath, 'utf-8');
        console.log(content);
      } catch {
        console.error(chalk.red('SKILL.md not found. Is the package installed correctly?'));
        process.exit(1);
      }
    });

  return cmd;
}
