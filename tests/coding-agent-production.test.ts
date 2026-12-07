import { describe, expect, it } from 'vitest';
import { resolveAgentModel } from '../src/coding-agent/production.js';

/**
 * The tests of the model of the coding agent.
 *
 * The model is a tool-calling chat model of LangChain: the official
 * provider package of Anthropic speaks to an Anthropic-compatible endpoint,
 * and the key of it never reaches a log or a record.
 */

describe('the model of the coding agent', () => {
  it('refuses a model that is not named', async () => {
    await expect(resolveAgentModel({ model: '' })).rejects.toThrow(/is not named/);
  });

  it('refuses a model without a key', async () => {
    await expect(resolveAgentModel({ model: 'the-model', apiKey: '' })).rejects.toThrow(
      /is not there/,
    );
  });

  it('takes the model, the key and the endpoint of the caller', async () => {
    const config = await resolveAgentModel({
      model: 'the-model',
      apiKey: 'the-key',
      baseUrl: 'https://the-endpoint.example',
    });

    expect(config).toEqual({
      model: 'the-model',
      apiKey: 'the-key',
      baseUrl: 'https://the-endpoint.example',
    });
  });
});
