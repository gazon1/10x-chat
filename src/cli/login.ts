import chalk from 'chalk';
import { Command } from 'commander';
import { launchBrowser } from '../browser/index.js';
import { resolveHeadlessMode } from '../browser/mode.js';
import { loadConfig } from '../config.js';
import {
  AntibotChallengeError,
  isChallengeVisible,
  waitForChallengeToPass,
} from '../core/failures.js';
import { getProvider, isValidProvider, listProviders } from '../providers/index.js';
import type { ProfileMode, ProviderName } from '../types.js';

export function createLoginCommand(): Command {
  const cmd = new Command('login')
    .description('Login to an AI provider (opens browser for authentication)')
    .argument('[provider]', 'Provider to login to (chatgpt)')
    .option('--status', 'Check login status for the provider')
    .option('--profile <name>', 'Use named browser profile')
    .option('--isolated-profile', 'Use per-provider browser profiles (backward compat)')
    .action(
      async (
        providerArg?: string,
        options?: {
          status?: boolean;
          profile?: string;
          isolatedProfile?: boolean;
        },
      ) => {
        const config = await loadConfig();
        const profile = options?.profile;
        const profileMode: ProfileMode =
          profile || options?.isolatedProfile ? 'isolated' : config.profileMode;

        if (options?.status) {
          await checkLoginStatus(profileMode, config.headless, profile);
          return;
        }

        if (profile) {
          console.log(chalk.dim(`Using named profile: ${profile}`));
        } else if (profileMode === 'shared') {
          console.log(
            chalk.dim(
              'Using shared profile (all providers share one browser profile). Use --isolated-profile for per-provider.',
            ),
          );
        }

        if (!providerArg) {
          console.log(chalk.yellow('Usage: 10x-chat login <provider>'));
          console.log(chalk.dim(`Available providers: ${listProviders().join(', ')}`));
          if (profileMode === 'shared') {
            console.log(
              chalk.dim('Tip: In shared mode, login to one provider and all share the session.'),
            );
          }
          return;
        }

        if (!isValidProvider(providerArg)) {
          console.log(chalk.red(`Unknown provider: ${providerArg}`));
          console.log(chalk.dim(`Available: ${listProviders().join(', ')}`));
          process.exit(1);
        }

        await loginToProvider(providerArg, profileMode, profile);
      },
    );

  return cmd;
}

async function loginToProvider(
  providerName: ProviderName,
  profileMode: ProfileMode = 'shared',
  profile?: string,
): Promise<void> {
  const provider = getProvider(providerName);
  console.log(chalk.blue(`Opening ${provider.config.displayName} for login...`));
  console.log(chalk.dim('Please login in the browser window. The session will be saved.'));

  const browser = await launchBrowser({
    provider: providerName,
    headless: false, // Always headed for login
    url: provider.config.loginUrl,
    profileMode,
    profile,
    persistent: true, // Login needs persistent context to auto-save cookies
    operation: 'login',
  });

  try {
    // Anti-bot providers can close when probed during login. Just hold the
    // window open; cookies persist in the profile. Close it manually when done.
    if (provider.config.botProtected) {
      const timeoutMs = 10 * 60 * 1000;
      console.log(chalk.dim('Anti-bot login: not probing the page; close the window when done.'));
      if (await isChallengeVisible(browser.page)) {
        console.log(chalk.yellow('Bot challenge detected — complete it in the browser window.'));
      }
      await browser.page.waitForTimeout(timeoutMs).catch(() => {});
      return;
    }

    // Wait for the user to login — poll until logged in or timeout
    const timeoutMs = 5 * 60 * 1000; // 5 minutes to login
    const startTime = Date.now();
    let challengeNoted = false;

    while (Date.now() - startTime < timeoutMs) {
      try {
        const loggedIn = await provider.actions.isLoggedIn(browser.page);
        if (loggedIn) {
          console.log(chalk.green(`✓ Logged in to ${provider.config.displayName}`));
          return;
        }
      } catch (error) {
        if (error instanceof AntibotChallengeError) {
          if (!challengeNoted) {
            challengeNoted = true;
            console.log(
              chalk.yellow(
                'Bot challenge detected. Please complete it manually in the browser window.',
              ),
            );
          }
          // One bounded wait for the challenge to be solved — no retry loop.
          const remaining = startTime + timeoutMs - Date.now();
          const passed = await waitForChallengeToPass(browser.page, Math.max(remaining, 0));
          if (!passed) {
            console.log(chalk.yellow('The bot challenge was not solved in time.'));
            return;
          }
          continue;
        }
        throw error;
      }
      await browser.page.waitForTimeout(2000);
    }

    console.log(chalk.yellow('Login timed out. You can try again.'));
  } finally {
    await browser.close();
  }
}

async function checkLoginStatus(
  profileMode: ProfileMode = 'shared',
  configHeadless = true,
  profile?: string,
): Promise<void> {
  console.log(chalk.bold('Login Status\n'));
  if (profileMode === 'shared') {
    console.log(chalk.dim('(shared profile mode — all providers use the same browser profile)\n'));
  }

  for (const name of listProviders()) {
    const provider = getProvider(name);
    try {
      const browser = await launchBrowser({
        provider: name,
        headless: resolveHeadlessMode(provider.config, configHeadless),
        url: provider.config.url,
        profileMode,
        profile,
        operation: 'login-status',
      });

      try {
        // Give the page a moment to load
        await browser.page.waitForTimeout(3000);
        const loggedIn = await provider.actions.isLoggedIn(browser.page);
        const status = loggedIn ? chalk.green('✓ logged in') : chalk.red('✗ not logged in');
        console.log(`  ${provider.config.displayName}: ${status}`);
      } finally {
        await browser.close();
      }
    } catch {
      console.log(`  ${provider.config.displayName}: ${chalk.dim('unable to check')}`);
    }
  }
}
