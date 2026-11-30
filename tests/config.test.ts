import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('Config Loading', () => {
  const originalEnv = process.env;
  let tempHome = '';

  beforeEach(async () => {
    tempHome = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-config-'));
    process.env = {
      ...originalEnv,
      TEN_X_CHAT_HOME: tempHome,
    };
  });

  afterEach(async () => {
    process.env = originalEnv;
    if (tempHome) await rm(tempHome, { recursive: true, force: true });
  });

  const writeConfig = (content: string) =>
    writeFile(path.join(tempHome, 'config.json'), content, 'utf8');

  it('loads JSON config from disk', async () => {
    await writeConfig(JSON.stringify({ defaultModel: 'pro', defaultTimeoutMs: 30_000 }, null, 2));

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();

    expect(config.defaultModel).toBe('pro');
    expect(config.defaultTimeoutMs).toBe(30_000);
  });

  it('loads JSON5 config from disk', async () => {
    await writeConfig(
      '{\n        // the model of the run\n        defaultModel: "pro",\n        defaultTimeoutMs: 30000,\n      }',
    );

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();

    expect(config.defaultModel).toBe('pro');
    expect(config.defaultTimeoutMs).toBe(30_000);
  });

  it('falls back to the defaults without a config file', async () => {
    const { CONFIG_KEYS, loadConfig } = await import('../src/config.js');
    const config = await loadConfig();

    expect(config.defaultProvider).toBe('chatgpt');
    expect(config.defaultTimeoutMs).toBeUndefined();
    expect(CONFIG_KEYS).toContain('profileMode');
  });

  it('drops the keys of the browser runtime and persists the migration', async () => {
    // The headless mode, the profile mode and the proxy belong to the browser
    // runtime that was removed: the config of a previous version keeps loading
    // and the values are dropped.
    await writeConfig(JSON.stringify({ profileMode: 'isolated', headless: false }));

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();

    expect(config.profileMode).toBeUndefined();
    expect(config.headless).toBeUndefined();

    const persisted = await readFile(path.join(tempHome, 'config.json'), 'utf8');
    expect(persisted).not.toContain('profileMode');
    expect(persisted).not.toContain('headless');
  });

  it('reports an unparsable config file with its path', async () => {
    await writeConfig('{ profileMode: "isolated"');

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/Invalid config file .*config\.json/);
  });

  it('reports an unknown key instead of ignoring it', async () => {
    await writeConfig(JSON.stringify({ profileMod: 'isolated' }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/unknown key "profileMod"/);
  });

  it('reports an invalid provider', async () => {
    await writeConfig(JSON.stringify({ defaultProvider: 'nope' }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/"defaultProvider" must be one of/);
  });

  it('migrates a defaultProvider of a removed provider to the supported one', async () => {
    // A config of a previous version may still name a provider that this
    // build removed: the default becomes the supported provider instead of
    // making the whole config file unusable.
    await writeConfig(JSON.stringify({ defaultProvider: 'gemini', defaultModel: 'pro' }));

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();

    expect(config.defaultProvider).toBe('chatgpt');
  });

  it('migrates a defaultModel of a removed provider away with it', async () => {
    // The model of a removed provider may belong to a model the supported
    // provider does not serve — the migration drops it with the provider, so
    // the chat of the supported provider falls back to its own default model.
    await writeConfig(
      JSON.stringify({ defaultProvider: 'gemini', defaultModel: 'Gemini 2.5 Pro' }),
    );

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();

    expect(config.defaultProvider).toBe('chatgpt');
    expect(config.defaultModel).toBeUndefined();

    // The migrated values are persisted — the next loads read them back.
    const persisted = await readFile(path.join(tempHome, 'config.json'), 'utf8');
    expect(persisted).toContain('"defaultProvider": "chatgpt"');
    expect(persisted).not.toContain('Gemini 2.5 Pro');
  });

  it('migrates a config that names a removed provider and persists it', async () => {
    await writeConfig(
      JSON.stringify({ defaultProvider: 'deepseek', providerKeys: { deepseek: 'deepseek-key' } }),
    );

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();
    expect(config.defaultProvider).toBe('chatgpt');

    // The migrated values are persisted — the next loads read them back.
    const persisted = await readFile(path.join(tempHome, 'config.json'), 'utf8');
    expect(persisted).toContain('"defaultProvider": "chatgpt"');
    expect(persisted).not.toContain('deepseek');
  });

  it('reports an invalid profile mode', async () => {
    await writeConfig(JSON.stringify({ profileMode: 'per-provider' }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/"profileMode" must be one of/);
  });

  it('reports an invalid headless value', async () => {
    await writeConfig(JSON.stringify({ headless: 'yes' }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/"headless" must be true or false/);
  });

  it('reports an invalid timeout', async () => {
    await writeConfig(JSON.stringify({ defaultTimeoutMs: -1 }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/"defaultTimeoutMs" must be a positive number/);
  });

  it('saves and reloads a config', async () => {
    const { loadConfig, saveConfig } = await import('../src/config.js');

    await saveConfig({
      defaultProvider: 'chatgpt',
      defaultModel: 'pro',
      defaultTimeoutMs: 60_000,
    });

    const config = await loadConfig();
    expect(config.defaultProvider).toBe('chatgpt');
    expect(config.defaultModel).toBe('pro');
    expect(config.defaultTimeoutMs).toBe(60_000);
  });

  it('loads and trims chatgptProject', async () => {
    await writeConfig(JSON.stringify({ chatgptProject: '  chatgpt-use  ' }));

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();

    expect(config.chatgptProject).toBe('chatgpt-use');
  });

  it('reports an empty chatgptProject', async () => {
    await writeConfig(JSON.stringify({ chatgptProject: '   ' }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(
      /"chatgptProject" must be the name of an existing ChatGPT Project/,
    );
  });

  it('refuses to save an invalid config', async () => {
    const { saveConfig } = await import('../src/config.js');

    await expect(
      saveConfig({
        defaultProvider: 'nope',
      }),
    ).rejects.toThrow(/"defaultProvider" must be one of/);
  });
});

describe('The proxy section of a config of a previous version', () => {
  const originalEnv = process.env;
  let tempHome = '';

  beforeEach(async () => {
    tempHome = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-config-proxy-'));
    process.env = { ...originalEnv, TEN_X_CHAT_HOME: tempHome };
  });

  afterEach(async () => {
    process.env = originalEnv;
    if (tempHome) await rm(tempHome, { recursive: true, force: true });
  });

  const writeConfig = (content: string) =>
    writeFile(path.join(tempHome, 'config.json'), content, 'utf8');

  it('drops the proxy section', async () => {
    // The proxy of the browser is gone with the browser: the section is
    // checked and dropped, so the config of a previous version keeps loading.
    await writeConfig(
      JSON.stringify({
        proxy: {
          enabled: true,
          server: 'http://proxy.example.com:3128',
          bypass: ['localhost'],
        },
      }),
    );

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();

    expect(config.proxy).toBeUndefined();
  });

  it('drops a proxy that is switched off', async () => {
    await writeConfig(JSON.stringify({ proxy: { enabled: false } }));

    const { loadConfig } = await import('../src/config.js');
    const config = await loadConfig();

    expect(config.proxy).toBeUndefined();
  });

  it('reports an unknown key in the proxy section', async () => {
    await writeConfig(JSON.stringify({ proxy: { enabled: true, user: 'name' } }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/unknown key "proxy\.user"/);
  });

  it('reports a proxy without an explicit state', async () => {
    await writeConfig(JSON.stringify({ proxy: { server: 'http://proxy.example.com:3128' } }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/"proxy\.enabled" must be true or false/);
  });

  it('reports an enabled proxy without a server', async () => {
    await writeConfig(JSON.stringify({ proxy: { enabled: true } }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/"proxy\.server" is required/);
  });

  it('reports an unsupported scheme without naming the URL', async () => {
    await writeConfig(
      JSON.stringify({ proxy: { enabled: true, server: 'ftp://proxy.example.com:21' } }),
    );

    const { loadConfig } = await import('../src/config.js');
    const error = await loadConfig().then(
      () => undefined,
      (reason: unknown) => reason as Error,
    );

    expect(error?.message).toMatch(/unsupported proxy scheme "ftp"/);
    expect(error?.message).not.toContain('proxy.example.com');
  });

  it('reports credentials in the server without naming them', async () => {
    await writeConfig(
      JSON.stringify({
        proxy: { enabled: true, server: 'http://proxy-user:sup3r-s3cret@proxy.example.com:3128' },
      }),
    );

    const { loadConfig } = await import('../src/config.js');
    const error = await loadConfig().then(
      () => undefined,
      (reason: unknown) => reason as Error,
    );

    expect(error?.message).toMatch(/must not contain credentials/);
    expect(error?.message).not.toContain('sup3r-s3cret');
    expect(error?.message).not.toContain('proxy-user');
  });

  it('reports credentials in the server of a disabled proxy without naming them', async () => {
    // `enabled: false` switches the proxy off — it must not make the
    // credentials of a plaintext config file acceptable.
    await writeConfig(
      JSON.stringify({
        proxy: { enabled: false, server: 'http://proxy-user:sup3r-s3cret@proxy.example.com:3128' },
      }),
    );

    const { loadConfig } = await import('../src/config.js');
    const error = await loadConfig().then(
      () => undefined,
      (reason: unknown) => reason as Error,
    );

    expect(error?.message).toMatch(/must not contain credentials/);
    expect(error?.message).not.toContain('sup3r-s3cret');
    expect(error?.message).not.toContain('proxy-user');
  });

  it('reports a bypass list that is not a list of strings', async () => {
    await writeConfig(
      JSON.stringify({
        proxy: { enabled: true, server: 'http://proxy.example.com:3128', bypass: 5 },
      }),
    );

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/"proxy\.bypass" must be an array of strings/);
  });

  it('reports a proxy that is not an object', async () => {
    await writeConfig(JSON.stringify({ proxy: 'http://proxy.example.com:3128' }));

    const { loadConfig } = await import('../src/config.js');
    await expect(loadConfig()).rejects.toThrow(/"proxy" must be an object/);
  });
});
