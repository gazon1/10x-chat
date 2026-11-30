#!/usr/bin/env node

import chalk from 'chalk';
import { Command } from 'commander';
import { createChatCommand } from '../cli/chat.js';
import { createConfigCommand } from '../cli/config.js';
import { createDoctorCommand } from '../cli/doctor.js';
import { createKnowledgeCommand } from '../cli/knowledge.js';
import { createLoginCommand } from '../cli/login.js';
import { createReviewCommand } from '../cli/review.js';
import { createSecretsCommand } from '../cli/secrets.js';
import { createSkillCommand } from '../cli/skill.js';
import { createSessionCommand, createStatusCommand } from '../cli/status.js';
import { createWorkflowCommand } from '../cli/workflow.js';
import { installInterruptHandlers } from '../core/interrupt.js';
import { getPackageVersion } from '../version.js';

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
program.addCommand(createKnowledgeCommand());
program.addCommand(createReviewCommand());
program.addCommand(createWorkflowCommand());
program.addCommand(createStatusCommand());
program.addCommand(createSessionCommand());
program.addCommand(createConfigCommand());
program.addCommand(createSecretsCommand());
program.addCommand(createSkillCommand());

program.parseAsync(process.argv).catch((error) => {
  console.error(chalk.red(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
