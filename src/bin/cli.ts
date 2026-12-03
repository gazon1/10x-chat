#!/usr/bin/env node

import chalk from 'chalk';
import { Command } from 'commander';
import { createChatCommand } from '../cli/chat.js';
import { createConfigCommand } from '../cli/config.js';
import { createDoctorCommand } from '../cli/doctor.js';
import { createLoginCommand } from '../cli/login.js';
import { createSecretsCommand } from '../cli/secrets.js';
import { createSessionCommand, createStatusCommand } from '../cli/status.js';
import { installInterruptHandlers } from '../core/interrupt.js';
import { getPackageVersion } from '../version.js';

/**
 * The commands the review pipeline brings with them.
 *
 * The review command is the whole pipeline — the catalog, the schema library,
 * the JSON Schema of every stage — and a static import would load it before
 * the CLI knows which command was asked for. The catalog holds the same
 * boundary around Zod one level down: a command that never runs must not pay
 * for the modules of a command that does.
 *
 * A command named on the command line is the only one of these that is
 * imported. Every other path — the help of the CLI, the version, a command of
 * its own — registers the names below and loads no module of the pipeline.
 */
/** The one line the help of the CLI prints for a command it does not load. */
const DEFERRED_HELP: ReadonlyArray<readonly [string, string]> = [
  ['review', 'Review a change: the reviewers, the verification and the report'],
  ['workflow', 'Run the development workflow of a GitHub Issue'],
  ['knowledge', 'Ask a question over the user notebooks'],
  ['skill', 'Manage the skills of the repository'],
];

const DEFERRED: Record<string, () => Promise<Command>> = {
  review: async () => (await import('../cli/review.js')).createReviewCommand(),
  workflow: async () => (await import('../cli/workflow.js')).createWorkflowCommand(),
  knowledge: async () => (await import('../cli/knowledge.js')).createKnowledgeCommand(),
  skill: async () => (await import('../cli/skill.js')).createSkillCommand(),
};

const cleanupAndExit = (code: number) => {
  process.exit(code);
};
// An interrupt ends the process — but a request that is running must be
// cancelled in the backend first, or the external CLI keeps it running and
// holds the account of ChatGPT against every other run.
installInterruptHandlers();
process.on('uncaughtException', (err) => {
  console.error(chalk.red(err instanceof Error ? err.message : String(err)));
  cleanupAndExit(1);
});

// The version of the installed package (works for both src and dist)
const version = getPackageVersion();

const program = new Command();

program
  .name('10x-chat')
  .description('Chat with web AI agents (ChatGPT) through the chatgpt-use backend')
  .version(version);

program.addCommand(createLoginCommand());
program.addCommand(createChatCommand());
program.addCommand(createDoctorCommand());
program.addCommand(createStatusCommand());
program.addCommand(createSessionCommand());
program.addCommand(createConfigCommand());
program.addCommand(createSecretsCommand());

// The command that was asked for is the one imported: a path that is not the
// work of the pipeline — the help of the CLI, the version, a command of its
// own — loads none of the deferred modules. A command that was named but is
// deferred is loaded on demand by its own name below.
const requested = process.argv[2];
const deferred = requested !== undefined && requested in DEFERRED ? DEFERRED[requested] : undefined;
if (deferred !== undefined) program.addCommand(await deferred());

// The help of the CLI names every subcommand it has, and names it without
// loading the module of one: a deferred command that was not run is a name and
// its summary, which is what the help prints.
if (deferred === undefined) {
  for (const [name, summary] of DEFERRED_HELP) program.command(name).description(summary);
}

program.parseAsync(process.argv).catch((error) => {
  console.error(chalk.red(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
