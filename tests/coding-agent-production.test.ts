import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_API_KEY_ENV,
  AGENT_API_KEY_SECRET,
  resolveAgentModel,
} from '../src/coding-agent/production.js';
import { getSecretStore } from '../src/secrets.js';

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

  describe('the key of the model', () => {
    const originalHome = process.env.TEN_X_CHAT_HOME;
    const originalKey = process.env[AGENT_API_KEY_ENV];
    let home = '';

    beforeEach(async () => {
      home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-model-'));
      process.env.TEN_X_CHAT_HOME = home;
      await getSecretStore().set(AGENT_API_KEY_SECRET, 'the-key-of-the-store');
    });

    afterEach(() => {
      if (originalHome === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = originalHome;
      if (originalKey === undefined) delete process.env[AGENT_API_KEY_ENV];
      else process.env[AGENT_API_KEY_ENV] = originalKey;
    });

    it('takes the key of the store when the environment holds nothing', async () => {
      // An environment that holds nothing does not win over the store: an
      // empty value and a value of spaces are the absence of a key, and the
      // key that is stored is taken then.
      for (const value of ['', '   ']) {
        process.env[AGENT_API_KEY_ENV] = value;
        const config = await resolveAgentModel({ model: 'the-model' });
        expect(config.apiKey).toBe('the-key-of-the-store');
      }
    });

    it('takes the key of the store when the environment is not there at all', async () => {
      delete process.env[AGENT_API_KEY_ENV];
      const config = await resolveAgentModel({ model: 'the-model' });
      expect(config.apiKey).toBe('the-key-of-the-store');
    });

    it('takes the key of the environment when it holds one', async () => {
      process.env[AGENT_API_KEY_ENV] = 'the-key-of-the-environment';
      const config = await resolveAgentModel({ model: 'the-model' });
      expect(config.apiKey).toBe('the-key-of-the-environment');
    });
  });
});
