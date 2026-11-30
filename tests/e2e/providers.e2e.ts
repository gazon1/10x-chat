import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { runCli } from './helpers.ts';

/**
 * The live scenario of the chat of the CLI.
 *
 * It is opt-in: `TEN_X_CHAT_E2E_PROVIDERS=1` runs it. The browser belongs to
 * `chatgpt-use` now, so the scenario needs that CLI and a logged-in ChatGPT —
 * the login of the browser profile of 10x-chat is not a thing any more.
 */
const live = (process.env.TEN_X_CHAT_E2E_PROVIDERS ?? '').trim() !== '';

const TIMEOUT_MS = 5 * 60 * 1000;

describe.skipIf(!live)('the chat of the CLI (live)', () => {
  it(
    'reports the login status of the provider',
    async () => {
      const result = await runCli(['login', '--status']);
      expect(result.code).toBe(0);
      expect(result.output).toContain('ChatGPT');
    },
    TIMEOUT_MS,
  );

  it(
    'sends a prompt to ChatGPT and captures the answer',
    async () => {
      // A unique marker per run: it can only appear in the answer if the
      // provider really replied to this prompt, and a stale capture from an
      // earlier run cannot satisfy it.
      const marker = `tenxchate2e${randomBytes(3).toString('hex')}`;
      const result = await runCli([
        'chat',
        '-p',
        `Answer with the marker ${marker} and nothing else.`,
        '--provider',
        'chatgpt',
        '--timeout',
        '120000',
      ]);
      expect(result.output).not.toContain('Error:');
      expect(result.code).toBe(0);
      expect(result.stdout).toContain('--- Response ---');
      expect(result.stdout).toMatch(/Session:\s*\S+/);
      // A response that is empty or only the echoed prompt is not an answer.
      const response = result.stdout.split('--- Response ---')[1] ?? '';
      expect(response.trim().length).toBeGreaterThan(0);
      // The answer must be about the prompt we sent, not arbitrary UI text.
      expect(response.toLowerCase()).toContain(marker);
    },
    TIMEOUT_MS,
  );
});
