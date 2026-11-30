import type { ProviderName } from './types.js';

/**
 * The chat provider this build supports — the target of a migration from a
 * provider that was removed from the supported set.
 */
export const SUPPORTED_PROVIDER: ProviderName = 'chatgpt';

/**
 * The names of the supported providers.
 *
 * The name is the identity of a provider in the config file and in the
 * persisted sessions. The implementation of a provider is not here: ChatGPT is
 * served by its backend (`src/backend/chatgpt-use.ts`) and there is no browser
 * path any more.
 */
export function listProviders(): ProviderName[] {
  return [SUPPORTED_PROVIDER];
}

/** Check if a string is the name of a supported provider. */
export function isValidProvider(name: string): name is ProviderName {
  return name === SUPPORTED_PROVIDER;
}

/**
 * The chat providers that were removed from the supported set.
 *
 * They are not offered any more, but a persisted conversation or session of
 * one of them is still read — the store keeps the key, the run just never asks
 * for that provider. Reading never rewrites history.
 */
export const LEGACY_PROVIDER_NAMES: readonly string[] = [
  'gemini',
  'claude',
  'grok',
  'perplexity',
  'deepseek',
];

/** Is a provider name one that this build does not support any more? */
export function isLegacyProviderName(name: string): boolean {
  return LEGACY_PROVIDER_NAMES.includes(name);
}
