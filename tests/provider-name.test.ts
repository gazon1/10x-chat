import { describe, expect, it } from 'vitest';
import {
  isLegacyProviderName,
  isValidProvider,
  LEGACY_PROVIDER_NAMES,
  listProviders,
  SUPPORTED_PROVIDER,
} from '../src/provider-name.js';

describe('the names of the providers', () => {
  it('offers the provider the backend of ChatGPT serves', () => {
    expect(listProviders()).toEqual(['chatgpt']);
    expect(SUPPORTED_PROVIDER).toBe('chatgpt');
  });

  it('does not validate a provider that was removed from the supported set', () => {
    expect(isValidProvider('chatgpt')).toBe(true);
    for (const name of LEGACY_PROVIDER_NAMES) {
      expect(isLegacyProviderName(name)).toBe(true);
    }
    expect(isLegacyProviderName('notebooklm')).toBe(false);
    expect(isLegacyProviderName('unknown')).toBe(false);
  });

  it('validates provider names', () => {
    expect(isValidProvider('chatgpt')).toBe(true);
    expect(isValidProvider('notebooklm')).toBe(false);
    expect(isValidProvider('flow')).toBe(false);
    expect(isValidProvider('dreamina')).toBe(false);
    expect(isValidProvider('unknown')).toBe(false);
    expect(isValidProvider('')).toBe(false);
    // Prototype pollution guard
    expect(isValidProvider('toString')).toBe(false);
    expect(isValidProvider('__proto__')).toBe(false);
  });
});
