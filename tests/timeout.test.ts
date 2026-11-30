import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chatTimeoutMs } from '../src/core/timeout.js';

describe('timeout of a chat', () => {
  it('prefers the flag over the config file', () => {
    expect(chatTimeoutMs(1000, 2000, 3000)).toBe(1000);
  });

  it('prefers the config file over the default of the provider', () => {
    expect(chatTimeoutMs(undefined, 2000, 3000)).toBe(2000);
  });

  it('falls back to the default of the provider', () => {
    expect(chatTimeoutMs(undefined, undefined, 3000)).toBe(3000);
  });
});

describe('the config file sets the timeout of a chat', () => {
  const read = (file: string) =>
    readFile(path.join(import.meta.dirname, '..', 'src', 'core', file), 'utf8');

  it('is used by the chat', async () => {
    expect(await read('backend-runner.ts')).toContain('config.defaultTimeoutMs');
  });
});
