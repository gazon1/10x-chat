import chalk from 'chalk';
import { Command } from 'commander';
import { getBackend, listBackends } from '../backend/index.js';
import { buildBundle } from '../core/bundle.js';
import { type ChatResult, printFailureHint, runChat } from '../core/index.js';
import { isValidProvider } from '../providers/index.js';
import type { ProviderName } from '../types.js';

export function createChatCommand(): Command {
  const cmd = new Command('chat')
    .description('Chat with an AI provider via browser automation')
    .requiredOption('-p, --prompt <text>', 'The prompt to send')
    .option('--provider <name>', 'Provider to use (chatgpt)')
    .option('--model <name>', 'Model to select')
    .option('-f, --file <paths...>', 'Files/globs to include as context')
    .option('-a, --attach <paths...>', 'Images/files to upload as attachments')
    .option('--copy', 'Copy the bundle to clipboard instead of sending')
    .option('--dry-run', 'Preview the bundle without sending')
    .option('--headed', 'Show browser window during chat')
    .option('--headless', 'Force headless browser even for providers that prefer headed')
    .option('--timeout <ms>', 'Response timeout in milliseconds (overrides the config)')
    .option('--backend <name>', 'Backend to use instead of the browser (chatgpt-use)')
    .option(
      '--new-chat',
      'Start a new conversation instead of reusing the one stored for this repo/branch',
    )
    .option('--save-images <dir>', 'Save generated images to directory')
    .option('--profile <name>', 'Use named browser profile')
    .option('--isolated-profile', 'Use per-provider browser profiles (backward compat)')
    .action(async (options) => {
      const provider = options.provider as string | undefined;
      if (provider && !isValidProvider(provider)) {
        console.error(chalk.red(`Unknown provider: ${provider}`));
        process.exit(1);
      }
      if (options.headed && options.headless) {
        console.error(chalk.red('Cannot use --headed and --headless together.'));
        process.exit(1);
      }

      // ── The backend ─────────────────────────────────────────────
      // A backend is not a provider: the options that ask for one of them
      // are refused, not ignored.
      const backendName = options.backend as string | undefined;
      if (backendName) {
        // A test double answers with canned text: it is never offered to a
        // user, even when it is registered.
        const available = listBackends().filter((name) => !getBackend(name).testDouble);
        if (!available.includes(backendName)) {
          console.error(
            chalk.red(`Unknown backend: ${backendName}. Available: ${available.join(', ')}`),
          );
          process.exit(1);
        }
        // The backend drives the plain chat of ChatGPT, so its window replaces
        // the browser: the browser flags of the command do not apply.
        if (options.headed || options.headless || options.profile || options.isolatedProfile) {
          console.error(
            chalk.red(
              'The browser flags (--headed, --headless, --profile, --isolated-profile) do not apply to a backend.',
            ),
          );
          process.exit(1);
        }
        // The bundle is the same for every backend: a backend that the run
        // never asks is a lie about what the run does.
        if (options.dryRun || options.copy) {
          console.error(
            chalk.red(
              'Cannot use --backend with --dry-run or --copy: the backend does not change the bundle.',
            ),
          );
          process.exit(1);
        }
      }

      const chatProvider = (provider ?? 'chatgpt') as ProviderName | undefined;

      const timeoutMs = (() => {
        if (options.timeout === undefined) return undefined;
        const t = Number.parseInt(options.timeout, 10);
        if (!Number.isFinite(t) || t <= 0) {
          console.error(
            chalk.red(`Invalid --timeout value: ${options.timeout} (expected a positive integer)`),
          );
          process.exit(1);
        }
        return t;
      })();

      const commonOpts = {
        prompt: options.prompt,
        model: options.model,
        file: options.file,
        attach: options.attach,
        headed: options.headed,
        headless: options.headless,
        saveImages: options.saveImages,
        isolatedProfile: options.isolatedProfile,
        profile: options.profile,
        timeoutMs,
        newChat: options.newChat === true,
      };

      // Dry run: just show the bundle
      if (options.dryRun) {
        const bundle = await buildBundle({ prompt: options.prompt, files: options.file });
        console.log(chalk.bold('--- Bundle Preview ---\n'));
        console.log(bundle);
        console.log(chalk.bold('\n--- End Preview ---'));
        return;
      }

      // Copy to clipboard
      if (options.copy) {
        const bundle = await buildBundle({ prompt: options.prompt, files: options.file });
        const { default: clipboardy } = await import('clipboardy');
        await clipboardy.write(bundle);
        console.log(chalk.green('✓ Bundle copied to clipboard'));
        console.log(chalk.dim(`${bundle.length} characters`));
        return;
      }

      // ── Single provider ────────────────────────────────────────
      try {
        const result = await runChat(
          {
            ...commonOpts,
            provider: chatProvider,
          },
          // A backend run never touches a browser.
          backendName ? { backend: getBackend(backendName) } : {},
        );

        renderChatResult(result);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(chalk.red(`Error: ${message}`));
        printFailureHint(error);
        process.exit(1);
      }
    });

  return cmd;
}

function renderChatResult(result: ChatResult): void {
  console.log('');
  console.log(chalk.bold.green('--- Response ---\n'));
  console.log(result.response);
  console.log('');
  if (result.images && result.images.length > 0) {
    console.log(chalk.bold.green('\n--- Generated Images ---\n'));
    for (const img of result.images) {
      if (img.localPath) {
        console.log(chalk.green(`  🖼 ${img.localPath}`));
      } else {
        console.log(chalk.dim(`  🔗 ${img.url?.slice(0, 100)}`));
      }
    }
  }

  console.log('');
  console.log(chalk.dim(`Session: ${result.sessionId}`));
  if (result.conversationId) {
    console.log(chalk.dim(`Chat: ${result.conversationId}`));
  }
  console.log(chalk.dim(`Duration: ${Math.round(result.durationMs / 1000)}s`));
  if (result.truncated) {
    console.log(chalk.yellow('⚠ Response may be truncated (timeout reached)'));
  }
}
