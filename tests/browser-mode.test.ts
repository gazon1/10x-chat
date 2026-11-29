import { describe, expect, it } from 'vitest';
import { resolveHeadlessMode } from '../src/browser/mode.js';
import { getProvider } from '../src/providers/index.js';

describe('resolveHeadlessMode', () => {
  it('follows the config file for the provider without a headed requirement', () => {
    expect(resolveHeadlessMode(getProvider('chatgpt').config, true)).toBe(true);
    expect(resolveHeadlessMode(getProvider('chatgpt').config, false)).toBe(false);
  });

  it('keeps headless mode for ChatGPT when config prefers headless', () => {
    expect(resolveHeadlessMode(getProvider('chatgpt').config, true)).toBe(true);
  });

  it('decides by the provider config, not by a list of provider names', () => {
    expect(resolveHeadlessMode({ requiresHeaded: false }, true)).toBe(true);
    expect(resolveHeadlessMode({ requiresHeaded: true }, false)).toBe(false);
  });

  it('honors explicit headed override for any provider', () => {
    expect(resolveHeadlessMode(getProvider('chatgpt').config, true, true)).toBe(false);
  });

  it('honors explicit headless override for providers that prefer headed', () => {
    expect(resolveHeadlessMode({ requiresHeaded: true }, true, false, true)).toBe(true);
  });
});
