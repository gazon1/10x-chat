import type { Provider, ProviderName } from '../types.js';
import { CHATGPT_CONFIG, chatgptActions } from './chatgpt.js';

const PROVIDERS: Record<ProviderName, Provider> = {
  chatgpt: { config: CHATGPT_CONFIG, actions: chatgptActions },
};

/**
 * The chat provider this build supports — the target of a migration from a
 * provider that was removed from the supported set.
 */
export const SUPPORTED_PROVIDER: ProviderName = 'chatgpt';

/** Get a provider by name, throws if not found. */
export function getProvider(name: ProviderName): Provider {
  if (!Object.hasOwn(PROVIDERS, name)) {
    const available = Object.keys(PROVIDERS).join(', ');
    throw new Error(`Unknown provider "${name}". Available: ${available}`);
  }
  return PROVIDERS[name];
}

/** List all registered provider names. */
export function listProviders(): ProviderName[] {
  return Object.keys(PROVIDERS) as ProviderName[];
}

/** Check if a string is a valid provider name. */
export function isValidProvider(name: string): name is ProviderName {
  return Object.hasOwn(PROVIDERS, name);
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
