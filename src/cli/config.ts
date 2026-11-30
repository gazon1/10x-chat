import chalk from 'chalk';
import { Command } from 'commander';
import { loadConfig, saveConfig } from '../config.js';
import { getConfigPath } from '../paths.js';
import { isValidProvider, listProviders } from '../provider-name.js';
import { CREDENTIAL_STORAGE_VALUES, getSecretStore, redactSecretValues } from '../secrets.js';
import type { AppConfig, CredentialStorage, ProviderName } from '../types.js';

/** `profile-mode`, `profileMode` and `profilemode` all mean the same key. */
function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[-_]/g, '');
}

/**
 * The settings that no run consumes any more.
 *
 * They are refused, not ignored: a setting that is silently dropped is a lie
 * about what the run does. Each of them names the replacement.
 *
 * The keys are the normalized ones — `profile-mode`, `profileMode` and
 * `profilemode` all reach the same entry.
 */
const REMOVED_SETTINGS: Record<string, string> = {
  headless:
    'The browser is owned by "chatgpt-use" now — the headless mode is a setting of that CLI, not of 10x-chat.',
  profilemode:
    'The browser profile is owned by "chrome-use" now — 10x-chat names a session, not a profile.',
  proxy:
    'The proxy is a setting of the browser and of the external CLIs now — 10x-chat does not proxy anything itself.',
};

/** The values of every stored secret — used to redact them from the output. */
async function storedSecretValues(): Promise<string[]> {
  const store = getSecretStore();
  const names = await store.list();
  const values = await Promise.all(names.map((name) => store.get(name)));
  return values.filter((value): value is string => typeof value === 'string');
}

async function printEffective(config: AppConfig): Promise<void> {
  const store = getSecretStore();

  console.log();
  console.log(chalk.bold('Effective (non-secret)\n'));

  console.log(
    `  credentialStorage: config=${config.credentialStorage ?? 'auto'} actual=${await store.location()}`,
  );
  console.log(`  chatgptProject: ${config.chatgptProject ? config.chatgptProject : '(none)'}`);
  console.log(`  defaultProvider: ${config.defaultProvider}`);
  console.log(`  defaultModel: ${config.defaultModel ?? '(none)'}`);
  console.log(`  defaultTimeoutMs: ${config.defaultTimeoutMs ?? '(none)'}`);
}

export function createConfigCommand(): Command {
  const cmd = new Command('config').description('View or modify configuration');

  cmd
    .command('show')
    .description('Show stored configuration and effective non-secret state')
    .action(async () => {
      const config = await loadConfig();
      console.log(chalk.bold('Current Configuration\n'));
      console.log(`  ${chalk.dim('file:')} ${getConfigPath()}`);
      console.log();
      // The config file holds the settings of the run, not a credential —
      // but a value that leaked into a setting must not reach the terminal.
      const text = redactSecretValues(JSON.stringify(config, null, 2), await storedSecretValues());
      console.log(text);
      await printEffective(config);
    });

  cmd
    .command('set')
    .description('Set a configuration value')
    .argument(
      '<key>',
      'Configuration key (provider, model, timeout, credential-storage, chatgpt-project)',
    )
    .argument('<value>', 'Configuration value')
    .action(async (key: string, value: string) => {
      const config = await loadConfig();
      const name = normalizeKey(key);

      const removed = REMOVED_SETTINGS[name];
      if (removed) {
        console.error(chalk.red(`The key "${key}" is gone: ${removed}`));
        process.exit(1);
      }

      switch (name) {
        case 'provider':
          if (!isValidProvider(value)) {
            console.error(
              chalk.red(`Invalid provider: ${value} (available: ${listProviders().join(', ')})`),
            );
            process.exit(1);
          }
          config.defaultProvider = value as ProviderName;
          break;
        case 'model':
          config.defaultModel = value;
          break;
        case 'timeout': {
          const timeoutMs = Number.parseInt(value, 10);
          if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            console.error(
              chalk.red(`Invalid timeout: ${value} (expected a positive integer in ms)`),
            );
            process.exit(1);
          }
          config.defaultTimeoutMs = timeoutMs;
          break;
        }
        case 'credentialstorage':
          if (!(CREDENTIAL_STORAGE_VALUES as readonly string[]).includes(value)) {
            console.error(
              chalk.red(
                `Invalid credential storage: ${value} (expected ${CREDENTIAL_STORAGE_VALUES.join(', ')})`,
              ),
            );
            process.exit(1);
          }
          config.credentialStorage = value as CredentialStorage;
          break;
        case 'chatgptproject':
          if (!value.trim()) {
            console.error(
              chalk.red(
                'Invalid chatgpt-project: expected the project name as it appears in ~/.chatgpt-use/projects.json',
              ),
            );
            process.exit(1);
          }
          config.chatgptProject = value.trim();
          break;
        default:
          console.error(chalk.red(`Unknown config key: ${key}`));
          console.log(
            chalk.dim(
              'Available keys: provider, model, timeout, credential-storage, chatgpt-project.',
            ),
          );
          process.exit(1);
      }

      await saveConfig(config);
      const displayValue = name === 'chatgptproject' ? config.chatgptProject : value;
      console.log(chalk.green(`✓ Set ${key} = ${displayValue}`));
    });

  cmd
    .command('unset')
    .description('Remove a configuration value')
    .argument('<key>', 'Configuration key (credential-storage, chatgpt-project)')
    .action(async (key: string) => {
      const config = await loadConfig();
      const name = normalizeKey(key);

      const removed = REMOVED_SETTINGS[name];
      if (removed) {
        console.error(chalk.red(`The key "${key}" is gone: ${removed}`));
        process.exit(1);
      }

      switch (name) {
        case 'credentialstorage':
          delete config.credentialStorage;
          break;
        case 'chatgptproject':
          delete config.chatgptProject;
          break;
        default:
          console.error(chalk.red(`Unknown config key: ${key}`));
          console.log(chalk.dim('Available keys: credential-storage, chatgpt-project'));
          process.exit(1);
      }

      await saveConfig(config);
      console.log(chalk.green(`✓ Unset ${key}`));
    });

  return cmd;
}
