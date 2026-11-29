import { describe, expect, it } from 'vitest';
import { PROVIDERS } from '../spike/readiness/providers.mjs';

describe('the provider table of the readiness matrix', () => {
  it('covers the providers that can be measured with a session', () => {
    // The supported chat surface is the single provider ChatGPT (issue #126):
    // the other web AI surfaces left the product, so the matrix measures the
    // backend that is there.
    expect(PROVIDERS.map((provider) => provider.name)).toEqual(['chatgpt']);
  });

  it('gives every provider a selector on one DOM level', () => {
    for (const provider of PROVIDERS) {
      expect(provider.composer, `${provider.name} composer`).toBeTruthy();
      expect(provider.send, `${provider.name} send`).toBeTruthy();
      expect(provider.response, `${provider.name} response`).toBeTruthy();
      expect(provider.runs, `${provider.name} runs`).toBeGreaterThan(0);
    }
  });
});
