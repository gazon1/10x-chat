import chalk from 'chalk';
import { Command } from 'commander';
import { type DoctorStatus, runDoctor } from '../core/doctor.js';

/** The mark of every state of a check. */
const ICON: Record<DoctorStatus, string> = {
  ok: '✅',
  missing: '❌',
  unsupported: '⚠️',
  unauthenticated: '🔑',
  unreachable: '🔌',
  malformed: '📄',
};

export function createDoctorCommand(): Command {
  return new Command('doctor')
    .description('Diagnose the external CLIs (chatgpt-use, chrome-use, notebooklm)')
    .option('--no-chrome', 'Skip the check of the Chrome connection')
    .option('--timeout <ms>', 'How long one call of a CLI may take', '15000')
    .action(async (options: { chrome?: boolean; timeout?: string }) => {
      const timeoutMs = Number.parseInt(options.timeout ?? '15000', 10);
      if (Number.isNaN(timeoutMs) || timeoutMs <= 0) {
        console.error(
          chalk.red(`Invalid --timeout value: ${options.timeout} (expected a positive integer)`),
        );
        process.exit(1);
      }
      const report = await runDoctor({
        skipChrome: options.chrome === false,
        timeoutMs,
        // The worktree of this project is the project context of the runs of
        // this machine: the launcher is asked about it.
        cwd: process.cwd(),
      });

      console.log(chalk.bold('10x-chat doctor\n'));
      for (const check of report.checks) {
        console.log(`  ${ICON[check.status]} ${chalk.bold(check.title)}`);
        console.log(`    ${check.detail}`);
        if (check.hint) console.log(chalk.dim(`    → ${check.hint}`));
      }
      console.log('');

      if (!report.ok) {
        const failed = report.checks.filter((check) => check.status !== 'ok').length;
        console.error(chalk.red(`${failed} of ${report.checks.length} checks failed.`));
        process.exit(1);
      }
      console.log(chalk.green('Every check passed.'));
    });
}
