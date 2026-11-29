import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type BrowserProxy, proxyFromEnv } from './browser/proxy.js';
import { configError, hasLegacyProviderValue, validateConfig } from './config-schema.js';
import { getConfigPath } from './paths.js';
import { getSecretStore, PROXY_PASSWORD_SECRET, PROXY_USERNAME_SECRET } from './secrets.js';
import { type AppConfig, DEFAULT_CONFIG } from './types.js';

export { CONFIG_KEYS, validateConfig } from './config-schema.js';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The proxy that the browser has to use.
 *
 * The order is: the config file, then the environment, then no proxy. A config
 * file with `proxy.enabled: false` switches the proxy off completely — the
 * environment is *not* used as a fallback then.
 *
 * The credentials come from the secrets store (`proxy.username` and
 * `proxy.password`), never from the config file.
 *
 * @param env the environment to read (the process environment by default)
 * @returns the proxy, or `null` when there is none
 */
export async function resolveEffectiveProxy(
  env: NodeJS.ProcessEnv = process.env,
): Promise<BrowserProxy | null> {
  const config = await loadConfig();

  if (config.proxy) {
    if (!config.proxy.enabled) return null;

    const server = config.proxy.server;
    if (!server) {
      throw new Error(
        'Invalid proxy configuration: "proxy.server" is required when "proxy.enabled" is true.',
      );
    }

    const store = getSecretStore();
    const username = await store.get(PROXY_USERNAME_SECRET);
    const password = await store.get(PROXY_PASSWORD_SECRET);
    const bypass = (config.proxy.bypass ?? []).join(',');
    return {
      server,
      ...(bypass ? { bypass } : {}),
      ...(username ? { username } : {}),
      ...(password ? { password } : {}),
    };
  }

  return proxyFromEnv(env) ?? null;
}

/**
 * Load the config from disk.
 *
 * A missing file yields the built-in defaults — that is the only case that
 * falls back. An unreadable or invalid file is an error that names the file
 * and the problem (see `docs/config-contract.md`).
 */
export async function loadConfig(): Promise<AppConfig> {
  const configPath = getConfigPath();

  let raw: string;
  try {
    raw = await readFile(configPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...DEFAULT_CONFIG };
    }
    throw new Error(`Cannot read config file ${configPath}: ${message(error)}`);
  }

  let parsed: unknown;
  try {
    const JSON5Module = await import('json5');
    const JSON5 = JSON5Module.default ?? JSON5Module;
    parsed = JSON5.parse(raw);
  } catch (error) {
    throw configError(configPath, `cannot be parsed — ${message(error)}`);
  }

  const config = { ...DEFAULT_CONFIG, ...validateConfig(parsed, configPath) };
  // A config of a previous version may still name a provider this build
  // removed: the migration replaces the default with the supported provider
  // and drops the obsolete provider keys, then persists the file — the next
  // runs read the migrated values instead of failing on them.
  if (hasLegacyProviderValue(parsed)) {
    await saveConfig(config);
  }
  return config;
}

/** Save the config to disk (atomic write: temp file + rename). */
export async function saveConfig(config: AppConfig): Promise<void> {
  const configPath = getConfigPath();
  validateConfig(config, configPath);

  await mkdir(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  try {
    await writeFile(tmpPath, JSON.stringify(config, null, 2), 'utf-8');
    await rename(tmpPath, configPath);
  } catch (error) {
    await import('node:fs/promises').then(({ rm }) => rm(tmpPath, { force: true }));
    throw new Error(`Cannot write config file ${configPath}: ${message(error)}`);
  }
}
