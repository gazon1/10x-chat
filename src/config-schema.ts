import {
  isLegacyProviderName,
  isValidProvider,
  listProviders,
  SUPPORTED_PROVIDER,
} from './provider-name.js';
import type { AppConfig, CredentialStorage, ProviderName } from './types.js';

/**
 * The schema of the config file.
 *
 * The validation lives in its own module: `loadConfig()` and the secrets
 * store both have to reject a broken config file, and a second, partial copy
 * of the rules would accept files that the first one rejects.
 */

/**
 * The keys of the config file. Every other key is an error — a typo like
 * `profile_mod` would otherwise be silently ignored.
 *
 * `providerKeys`, `headless`, `profileMode` and `proxy` are accepted keys of
 * a config of a previous version: they are checked for their shape and then
 * dropped, so an old config file keeps loading after the upgrade instead of
 * failing on a setting that no run consumes any more.
 */
export const CONFIG_KEYS = [
  'defaultProvider',
  'defaultModel',
  'defaultTimeoutMs',
  'headless',
  'profileMode',
  'providerKeys',
  'proxy',
  'credentialStorage',
  'chatgptProject',
] as const;

/**
 * The keys of a previous version that this build accepts and drops.
 *
 * They belong to the browser runtime that was removed: the headless mode, the
 * profile mode and the proxy of the browser are gone with it.
 */
const LEGACY_KEYS = ['providerKeys', 'headless', 'profileMode', 'proxy'] as const;

const PROFILE_MODES: readonly string[] = ['shared', 'isolated'];

/** The values of the `credentialStorage` setting. */
export const CREDENTIAL_STORAGE_VALUES: readonly CredentialStorage[] = ['auto', 'keyring', 'file'];

/** The schemes a proxy URL may have. */
const SUPPORTED_PROXY_SCHEMES = ['http', 'https', 'socks4', 'socks5'] as const;

/** The keys of the proxy section of a config of a previous version. */
const LEGACY_PROXY_KEYS = ['enabled', 'server', 'bypass'] as const;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** An error that names the config file and the problem in it. */
export function configError(configPath: string, problem: string): Error {
  return new Error(`Invalid config file ${configPath}: ${problem}`);
}

/**
 * Check the value of the `credentialStorage` setting.
 *
 * @param value the value from the config file or from the environment
 * @param context what the value is (for the message)
 */
export function parseCredentialStorage(
  value: unknown,
  context = '"credentialStorage"',
): CredentialStorage {
  if (
    typeof value === 'string' &&
    (CREDENTIAL_STORAGE_VALUES as readonly string[]).includes(value)
  ) {
    return value as CredentialStorage;
  }
  throw new Error(`${context} must be one of: ${CREDENTIAL_STORAGE_VALUES.join(', ')}`);
}

/**
 * Check the proxy section of a config of a previous version.
 *
 * The section itself is dropped — the browser that used it is gone — but a
 * broken value is still an error: a config file that names a proxy with a
 * password in it must not load silently.
 */
function checkLegacyProxy(raw: unknown, configPath: string): void {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw configError(configPath, '"proxy" must be an object');
  }
  const parsed = raw as Record<string, unknown>;
  for (const key of Object.keys(parsed)) {
    if (!(LEGACY_PROXY_KEYS as readonly string[]).includes(key)) {
      throw configError(configPath, `unknown key "proxy.${key}"`);
    }
  }
  if (typeof parsed.enabled !== 'boolean') {
    throw configError(configPath, '"proxy.enabled" must be true or false');
  }
  if (parsed.enabled === true && parsed.server === undefined) {
    throw configError(configPath, '"proxy.server" is required when the proxy is enabled');
  }
  if (parsed.bypass !== undefined) {
    const bypass = parsed.bypass;
    if (!Array.isArray(bypass) || bypass.some((host) => typeof host !== 'string')) {
      throw configError(configPath, '"proxy.bypass" must be an array of strings');
    }
  }
  if (parsed.server !== undefined) {
    if (typeof parsed.server !== 'string' || !parsed.server.trim()) {
      throw configError(configPath, '"proxy.server" must be a non-empty string');
    }
    const server = parsed.server.trim();
    if (!server.includes('://')) {
      throw configError(
        configPath,
        `"proxy.server" is invalid — the proxy URL must have a scheme (${SUPPORTED_PROXY_SCHEMES.join(', ')})`,
      );
    }
    const scheme = server.slice(0, server.indexOf('://')).toLowerCase();
    if (!(SUPPORTED_PROXY_SCHEMES as readonly string[]).includes(scheme)) {
      throw configError(
        configPath,
        `"proxy.server" is invalid — unsupported proxy scheme "${scheme}" ` +
          `(supported schemes: ${SUPPORTED_PROXY_SCHEMES.join(', ')})`,
      );
    }
    if (server.includes('@')) {
      throw configError(
        configPath,
        '"proxy.server" is invalid — the proxy URL must not contain credentials',
      );
    }
  }
}

/**
 * Validate the parsed config file.
 *
 * Only a *missing* file falls back to the defaults. A file that exists but is
 * broken is an error: a silent fallback would hide a typo or a half-written
 * file until some later run behaves unexpectedly.
 */
export function validateConfig(raw: unknown, configPath: string): Partial<AppConfig> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw configError(configPath, 'expected an object at the top level');
  }

  const parsed = raw as Record<string, unknown>;
  for (const key of Object.keys(parsed)) {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
      throw configError(configPath, `unknown key "${key}" (known keys: ${CONFIG_KEYS.join(', ')})`);
    }
  }

  const config: Partial<AppConfig> = {};

  // A config that migrated its default provider from a removed one also loses
  // the model of that provider: it may name a model of another provider, and
  // the run must not be pointed at a model the supported provider does not serve.
  let migratedFromRemovedProvider = false;

  if (parsed.defaultProvider !== undefined) {
    const requested = parsed.defaultProvider;
    if (typeof requested !== 'string') {
      throw configError(
        configPath,
        `"defaultProvider" must be one of: ${listProviders().join(', ')} ` +
          `(got ${JSON.stringify(requested)})`,
      );
    }
    let provider: ProviderName;
    if (isValidProvider(requested)) {
      provider = requested;
    } else if (isLegacyProviderName(requested)) {
      // The default of a provider that this build removed is migrated to the
      // one it supports — a config of a previous version must not become
      // unusable by the upgrade.
      provider = SUPPORTED_PROVIDER;
      migratedFromRemovedProvider = true;
    } else {
      throw configError(
        configPath,
        `"defaultProvider" must be one of: ${listProviders().join(', ')} ` +
          `(got ${JSON.stringify(requested)})`,
      );
    }
    config.defaultProvider = provider;
  }

  if (parsed.defaultModel !== undefined) {
    if (migratedFromRemovedProvider) {
      delete config.defaultModel;
    } else {
      if (typeof parsed.defaultModel !== 'string') {
        throw configError(
          configPath,
          `"defaultModel" must be a string (got ${JSON.stringify(parsed.defaultModel)})`,
        );
      }
      config.defaultModel = parsed.defaultModel;
    }
  }

  if (parsed.defaultTimeoutMs !== undefined) {
    const timeout = parsed.defaultTimeoutMs;
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
      throw configError(
        configPath,
        `"defaultTimeoutMs" must be a positive number of milliseconds ` +
          `(got ${JSON.stringify(parsed.defaultTimeoutMs)})`,
      );
    }
    config.defaultTimeoutMs = timeout;
  }

  if (parsed.credentialStorage !== undefined) {
    try {
      config.credentialStorage = parseCredentialStorage(parsed.credentialStorage);
    } catch (error) {
      throw configError(configPath, message(error));
    }
  }

  if (parsed.chatgptProject !== undefined) {
    if (typeof parsed.chatgptProject !== 'string' || !parsed.chatgptProject.trim()) {
      throw configError(
        configPath,
        '"chatgptProject" must be the name of an existing ChatGPT Project (a non-empty string)',
      );
    }
    config.chatgptProject = parsed.chatgptProject.trim();
  }

  // ── The keys of a previous version ────────────────────────────
  // They are checked and dropped: no run consumes them any more.
  if (parsed.headless !== undefined && typeof parsed.headless !== 'boolean') {
    throw configError(configPath, '"headless" must be true or false');
  }

  if (
    parsed.profileMode !== undefined &&
    (typeof parsed.profileMode !== 'string' || !PROFILE_MODES.includes(parsed.profileMode))
  ) {
    throw configError(
      configPath,
      `"profileMode" must be one of: ${PROFILE_MODES.join(', ')} ` +
        `(got ${JSON.stringify(parsed.profileMode)})`,
    );
  }

  if (parsed.providerKeys !== undefined) {
    const keys = parsed.providerKeys;
    if (typeof keys !== 'object' || keys === null || Array.isArray(keys)) {
      throw configError(
        configPath,
        '"providerKeys" must be an object with the provider names as keys',
      );
    }
    // The API-key surface is gone from the supported providers: the references
    // of a previous version are checked for shape and then dropped — the
    // migration persists the drop, so a config of a previous version keeps
    // loading after the upgrade instead of failing on a credential that no
    // run consumes any more.
    for (const [provider, secret] of Object.entries(keys)) {
      if (typeof secret !== 'string' || !secret.trim()) {
        throw configError(
          configPath,
          `"providerKeys.${provider}" must be the name of a secret (a non-empty string)`,
        );
      }
    }
  }

  if (parsed.proxy !== undefined) {
    checkLegacyProxy(parsed.proxy, configPath);
  }

  return config;
}

/**
 * Did the parsed config carry a value that this build does not use any more?
 *
 * Such a config is migrated on load — the removed provider becomes the
 * supported one, the obsolete keys are dropped — so a config of a previous
 * version keeps working after the upgrade instead of failing.
 */
export function hasLegacyValues(parsed: unknown): boolean {
  if (typeof parsed !== 'object' || parsed === null) return false;
  const raw = parsed as Record<string, unknown>;
  if (typeof raw.defaultProvider === 'string' && isLegacyProviderName(raw.defaultProvider)) {
    return true;
  }
  for (const key of LEGACY_KEYS) {
    if (raw[key] !== undefined) return true;
  }
  return false;
}
