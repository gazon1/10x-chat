import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConfigCommand } from '../src/cli/config.js';
import { getSecretStore } from '../src/secrets.js';

let home = '';
/** The output of the last run — it survives a command that exits with a code. */
let captured = '';

async function run(args: string[]): Promise<string> {
  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => logs.push(a.join(' '));
  console.error = (...a: unknown[]) => logs.push(a.join(' '));
  try {
    await createConfigCommand().parseAsync(args, { from: 'user' });
  } finally {
    console.log = origLog;
    console.error = origErr;
    captured = logs.join('\n');
  }
  return captured;
}

async function readConfig(): Promise<any> {
  return JSON.parse(await readFile(path.join(home, 'config.json'), 'utf-8'));
}

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-config-cli-'));
  process.env.TEN_X_CHAT_HOME = home;
  process.env.TEN_X_CHAT_CREDENTIAL_STORAGE = 'file';
  await mkdir(home, { recursive: true });
});

afterEach(() => {
  delete process.env.TEN_X_CHAT_HOME;
  delete process.env.TEN_X_CHAT_CREDENTIAL_STORAGE;
});

describe('the settings of the browser runtime', () => {
  it('refuses the proxy command instead of ignoring it', async () => {
    const exit = process.exit;
    let code: number | undefined;
    (process.exit as any) = (c: number) => {
      code = c;
      throw new Error('exit');
    };
    try {
      await expect(run(['proxy', 'set', 'http://proxy.example:3128'])).rejects.toThrow();
      expect(code).toBe(1);
      const cfg = await readConfig().catch(() => ({}));
      expect(cfg.proxy).toBeUndefined();
    } finally {
      process.exit = exit;
    }
  });

  it('refuses to set a setting that no run consumes any more', async () => {
    const exit = process.exit;
    let code: number | undefined;
    (process.exit as any) = (c: number) => {
      code = c;
      throw new Error('exit');
    };
    try {
      await expect(run(['set', 'headless', 'true'])).rejects.toThrow();
      expect(code).toBe(1);
      expect(captured).toContain('chatgpt-use');
    } finally {
      process.exit = exit;
    }
  });
});

describe('config chatgpt-project', () => {
  it('sets, shows and unsets chatgpt-project', async () => {
    await run(['set', 'chatgpt-project', 'chatgpt-use']);
    let cfg = await readConfig();
    expect(cfg.chatgptProject).toBe('chatgpt-use');

    const shown = await run(['show']);
    expect(shown).toContain('chatgptProject');
    expect(shown).toContain('chatgpt-use');

    await run(['unset', 'chatgpt-project']);
    cfg = await readConfig();
    expect(cfg.chatgptProject).toBeUndefined();
  });

  it('rejects an empty chatgpt-project', async () => {
    const exit = process.exit;
    let code: number | undefined;
    (process.exit as any) = (c: number) => {
      code = c;
      throw new Error('exit');
    };
    try {
      await expect(run(['set', 'chatgpt-project', '   '])).rejects.toThrow();
      expect(code).toBe(1);
      const cfg = await readConfig().catch(() => ({}));
      expect(cfg.chatgptProject).toBeUndefined();
    } finally {
      process.exit = exit;
    }
  });
});

describe('config show effective state', () => {
  it('reports the credential storage without printing secret values', async () => {
    const secretValue = 'proxy-user-secret';
    await writeFile(
      path.join(home, 'config.json'),
      JSON.stringify({ defaultProvider: 'chatgpt', defaultModel: 'pro' }),
      'utf-8',
    );
    await getSecretStore().set('proxy.username', secretValue);
    await getSecretStore().set('proxy.password', 'proxy-pass-secret');

    const out = await run(['show']);
    expect(out).toContain('chatgpt');
    expect(out).toContain('defaultModel');
    expect(out).toContain('credentialStorage');
    expect(out).not.toContain(secretValue);
    expect(out).not.toContain('proxy-pass-secret');
  });
});
