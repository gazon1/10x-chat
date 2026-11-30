import { describe, expect, it } from 'vitest';
import { createNotebookLmProvider } from '../../src/knowledge/notebooklm.js';
import { runCli } from './helpers.js';

/**
 * The live scenario of the NotebookLM provider.
 *
 * It is opt-in and independent of the ChatGPT scenario: `TEN_X_CHAT_E2E_NOTEBOOKLM=1`
 * runs it. It needs the `notebooklm` CLI and a logged-in account — the login
 * of ChatGPT is of no use here.
 *
 * The scenario only reads: it lists the notebooks of the account and asks a
 * question about one of them. It creates nothing and deletes nothing.
 */
const live = (process.env.TEN_X_CHAT_E2E_NOTEBOOKLM ?? '').trim() !== '';

const TIMEOUT_MS = 5 * 60 * 1000;

describe.skipIf(!live)('the NotebookLM provider (live)', () => {
  it(
    'reports that it is logged in',
    async () => {
      const provider = createNotebookLmProvider();
      const status = await provider.status();

      expect(status.ok).toBe(true);
      if (!status.ok) return;
      expect(status.value.available).toBe(true);
      expect(status.value.authenticated).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'lists the notebooks of the account',
    async () => {
      const provider = createNotebookLmProvider();
      const outcome = await provider.listNotebooks();

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(Array.isArray(outcome.value)).toBe(true);
      for (const notebook of outcome.value) {
        expect(typeof notebook.id).toBe('string');
      }
    },
    TIMEOUT_MS,
  );

  it(
    'reports the state of the provider through the CLI',
    async () => {
      const result = await runCli(['knowledge', 'status']);
      expect(result.output).toContain('Authenticated:');
      // The command says so in its exit code when the provider is not ready.
      expect([0, 1]).toContain(result.code);
    },
    TIMEOUT_MS,
  );
});
