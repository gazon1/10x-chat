import { describe, expect, it } from 'vitest';
import {
  getProvider,
  isLegacyProviderName,
  isValidProvider,
  listProviders,
} from '../src/providers/index.js';

describe('Provider Registry', () => {
  it('should list all providers', () => {
    const providers = listProviders();
    expect(providers).toEqual(['chatgpt']);
  });

  it('should get a provider by name', () => {
    const provider = getProvider('chatgpt');
    expect(provider.config.name).toBe('chatgpt');
    expect(provider.config.displayName).toBe('ChatGPT');
    expect(provider.config.url).toBe('https://chatgpt.com');
    expect(provider.actions).toBeDefined();
  });

  it('should throw for unknown provider', () => {
    expect(() => getProvider('unknown' as never)).toThrow('Unknown provider');
    // Prototype pollution guard
    expect(() => getProvider('toString' as never)).toThrow('Unknown provider');
    expect(() => getProvider('__proto__' as never)).toThrow('Unknown provider');
  });

  it('should not validate a provider that was removed from the supported set', () => {
    expect(isValidProvider('chatgpt')).toBe(true);
    expect(isLegacyProviderName('gemini')).toBe(true);
    expect(isLegacyProviderName('claude')).toBe(true);
    expect(isLegacyProviderName('grok')).toBe(true);
    expect(isLegacyProviderName('perplexity')).toBe(true);
    expect(isLegacyProviderName('deepseek')).toBe(true);
    expect(isLegacyProviderName('notebooklm')).toBe(false);
    expect(isLegacyProviderName('unknown')).toBe(false);
  });

  it('should validate provider names', () => {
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
