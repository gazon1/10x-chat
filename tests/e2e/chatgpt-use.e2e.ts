import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createChatgptUseBackend, readChatgptUseProjects } from '../../src/backend/chatgpt-use.js';
import { sessionForIssue } from '../../src/pipeline/review.js';
import { runCli } from './helpers.js';

/**
 * The live scenario of the ChatGPT backend: it drives the real `chatgpt-use`
 * CLI, so it needs the CLI and a logged-in ChatGPT.
 *
 * It is opt-in: `TEN_X_CHAT_E2E_CHATGPT_USE=1` runs it.
 */
const live = (process.env.TEN_X_CHAT_E2E_CHATGPT_USE ?? '').trim() !== '';

const TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Run a command and return its stdout.
 *
 * A command that fails is a failure of the scenario: the check that needs it
 * is not optional, so its error must not be swallowed into an empty string.
 */
function run(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 30_000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

/** Run a command and return its exit code with its stdout. */
function runForResult(
  command: string,
  args: string[],
  timeoutMs = 300_000,
): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs }, (error, stdout) => {
      if (error && typeof (error as { code?: unknown }).code !== 'number') reject(error);
      else
        resolve({ code: (error as { code?: number } | null)?.code ?? 0, stdout: String(stdout) });
    });
  });
}

/**
 * Wait until a file exists.
 *
 * The receipt of a request is written before the submission: it is the proof
 * that the process holds the window of ChatGPT.
 */
async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`the file '${file}' did not appear within ${timeoutMs} ms`);
}

/**
 * The URL of the tab of a session that shows a conversation.
 *
 * The URL of the tab is read from the browser itself — the pages of ChatGPT
 * are not readable from the outside (`chrome-use read` gets HTTP 403), but
 * the URL of the tab of a session is not a page.
 */
async function tabUrlOf(session: string, conversationId: string): Promise<string | undefined> {
  const raw = await run('chrome-use', ['--session', session, 'tab', 'list', '--json']);
  const parsed = JSON.parse(raw) as { data?: { tabs?: { url?: unknown }[] } };
  const tabs = parsed.data?.tabs ?? [];
  const tab = tabs.find(
    (candidate) =>
      typeof candidate.url === 'string' && candidate.url.includes(`/c/${conversationId}`),
  );
  return typeof tab?.url === 'string' ? tab.url : undefined;
}

/** The id of the conversation of an answer of the CLI. */
function conversationOf(stdout: string): string | undefined {
  const envelope = JSON.parse(stdout) as { conversation_id?: unknown };
  return typeof envelope.conversation_id === 'string' ? envelope.conversation_id : undefined;
}

describe.skipIf(!live)('the ChatGPT backend of chatgpt-use (live)', () => {
  it(
    'sends a prompt to ChatGPT and reads the answer',
    async () => {
      const backend = createChatgptUseBackend();
      const marker = `tenxchate2e${randomBytes(3).toString('hex')}`;
      const requestId = `e2e-${randomBytes(4).toString('hex')}`;

      const outcome = await backend.ask({
        requestId,
        prompt: `Answer with the marker ${marker} and nothing else.`,
        timeoutMs: 120_000,
      });

      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.value.text).toContain(marker);
      expect(outcome.value.submission).toBe('submitted');

      // The receipt of the request knows that it reached ChatGPT.
      const state = await backend.status(requestId);
      expect(state.submission).toBe('submitted');

      // A resume waits for the reply of the request — it never sends the
      // prompt again.
      const resumed = await backend.resume({
        requestId,
        prompt: `Answer with the marker ${marker} and nothing else.`,
      });
      expect(resumed.ok).toBe(true);
      if (resumed.ok) expect(resumed.value.text).toContain(marker);

      // A finished request cannot be cancelled any more.
      const cancelled = await backend.cancel(requestId);
      expect(cancelled.ok).toBe(true);
      if (cancelled.ok) expect(cancelled.value.cancelled).toBe(false);
    },
    TIMEOUT_MS,
  );

  it(
    'runs a chat through the CLI',
    async () => {
      const marker = `tenxchate2e${randomBytes(3).toString('hex')}`;
      const res = await runCli(
        [
          'chat',
          '-p',
          `Answer with the marker ${marker} and nothing else.`,
          '--backend',
          'chatgpt-use',
        ],
        { TEN_X_CHAT_HOME: await mkdtemp(path.join(os.tmpdir(), '10x-chat-e2e-')) },
      );

      expect(res.code).toBe(0);
      expect(res.stdout).toContain('Backend: chatgpt-use');
      expect(res.stdout).toContain(marker);
    },
    TIMEOUT_MS,
  );

  it(
    'gives two Issues two sessions of their own',
    async () => {
      // The session of a review run is the tab the conversations of the Issue
      // live in: two Issues of one run never share a tab. The upstream proves
      // it — `chatgpt-use` names a session of the browser, and two names are
      // two sessions.
      const backend = createChatgptUseBackend();
      const suffix = randomBytes(3).toString('hex');
      // The names of the sessions are the ones of the review pipeline: the
      // live scenario has to show that the names the production path builds
      // are the names the CLI takes.
      const runId = `e2e-${suffix}`;
      const first = sessionForIssue(runId, 900001) as string;
      const second = sessionForIssue(runId, 900002) as string;
      const firstMarker = `tenxchate2e${randomBytes(3).toString('hex')}`;
      const secondMarker = `tenxchate2e${randomBytes(3).toString('hex')}`;

      // The two Issues submit at the same time: the queue of the backend runs
      // them one after the other, and the answer of a request stays the answer
      // of its own request — the marker of one Issue never reaches the other.
      const [firstOutcome, secondOutcome] = await Promise.all([
        backend.ask({
          requestId: `e2e-${randomBytes(4).toString('hex')}`,
          prompt: `Answer with the marker ${firstMarker} and nothing else.`,
          chatgptSession: first,
          timeoutMs: 180_000,
        }),
        backend.ask({
          requestId: `e2e-${randomBytes(4).toString('hex')}`,
          prompt: `Answer with the marker ${secondMarker} and nothing else.`,
          chatgptSession: second,
          timeoutMs: 180_000,
        }),
      ]);

      expect(firstOutcome.ok).toBe(true);
      expect(secondOutcome.ok).toBe(true);
      if (!firstOutcome.ok || !secondOutcome.ok) return;
      expect(firstOutcome.value.text).toContain(firstMarker);
      expect(firstOutcome.value.text).not.toContain(secondMarker);
      expect(secondOutcome.value.text).toContain(secondMarker);
      expect(secondOutcome.value.text).not.toContain(firstMarker);
      // The second request waited for the first one: the concurrency of
      // ChatGPT stays 1.
      expect(secondOutcome.value.queueWaitMs ?? 0).toBeGreaterThan(0);

      // The isolation is not only a name: the conversation of an Issue lives
      // in a tab of its own session, and in no tab of the other one. The
      // browser itself is the proof of it — the pages of ChatGPT cannot be
      // read from the outside, but the URL of a tab can.
      const firstConversation = firstOutcome.value.conversationId;
      const secondConversation = secondOutcome.value.conversationId;
      expect(firstConversation).toBeTruthy();
      expect(secondConversation).toBeTruthy();
      if (!firstConversation || !secondConversation) return;

      expect(await tabUrlOf(first, firstConversation)).toBeTruthy();
      expect(await tabUrlOf(second, secondConversation)).toBeTruthy();
      // The conversation of one Issue is in no tab of the other Issue.
      expect(await tabUrlOf(second, firstConversation)).toBeUndefined();
      expect(await tabUrlOf(first, secondConversation)).toBeUndefined();

      // The browser knows the two sessions: they are two sessions of their
      // own, not one shared session with two names. The check is not
      // optional — `chatgpt-use` drives `chrome-use`, so a machine without it
      // cannot run this scenario at all.
      const sessions = await run('chrome-use', ['session', 'list']);
      expect(sessions).not.toBe('');
      expect(sessions).toContain(first);
      expect(sessions).toContain(second);
    },
    TIMEOUT_MS,
  );

  it(
    'refuses a second process while the first one uses ChatGPT',
    async (ctx) => {
      // The concurrency of ChatGPT is 1 for the account, not for a session:
      // two independent processes, each with a session of its own, must not
      // run a turn at the same time. The second one is refused with `busy` —
      // the lock of the upstream is on the window of ChatGPT, not on the
      // name of the session.
      const suffix = randomBytes(3).toString('hex');
      const first = `10x-e2e-busy1-${suffix}`;
      const second = `10x-e2e-busy2-${suffix}`;
      const requestId = `e2e-busy1-${suffix}`;
      const receipt = path.join(os.homedir(), '.chatgpt-use', 'requests', `${requestId}.json`);

      // The first process takes the window of ChatGPT and keeps it: the prompt
      // asks for a long text. It needs more time than a usual answer — the
      // scenario waits for the whole turn.
      const running = runForResult(
        'chatgpt-use',
        [
          'ask',
          '--json',
          '--no-stdin',
          '--request-id',
          requestId,
          '--session',
          first,
          '--busy',
          'fail',
          'Write an essay of 800 words about the history of the bicycle.',
        ],
        8 * 60 * 1000,
      ).catch(() => ({ code: -1, stdout: '' }));

      // The receipt of a request is written before the submission: it is the
      // proof that the first process holds the window.
      await waitForFile(receipt, 180_000);

      const refused = await runForResult('chatgpt-use', [
        'ask',
        '--json',
        '--no-stdin',
        '--request-id',
        `e2e-busy2-${suffix}`,
        '--session',
        second,
        '--busy',
        'fail',
        'Answer with the word busy and nothing else.',
      ]);

      expect(refused.code).not.toBe(0);
      const envelope = JSON.parse(refused.stdout) as { error?: { kind?: string } };
      expect(envelope.error?.kind).toBe('busy');

      await running;

      // The proof is only a proof when the first process really held the
      // window: when the account was busy before the scenario started, both
      // processes are refused and nothing is shown. Such a run says nothing.
      // The receipt of the first request holds the outcome of the request —
      // `busy` means it never got the window.
      const firstReceipt = JSON.parse(await readFile(receipt, 'utf8')) as {
        outcome?: string;
        submitted?: string;
      };
      if (firstReceipt.outcome !== 'completed') {
        ctx.skip(
          `the first request did not get the window of ChatGPT (outcome: ${firstReceipt.outcome ?? 'unknown'})`,
        );
      }
    },
    // The scenario waits for a whole turn of ChatGPT: it needs more time than
    // a usual answer.
    10 * 60 * 1000,
  );

  it(
    'files the conversation under the ChatGPT Project it was given',
    async (ctx) => {
      const projects = await readChatgptUseProjects();
      // The names of the account are the keys the CLI takes; the entries that
      // are an id are the leftovers of a probe, not a name.
      const names = Object.keys(projects).filter((name) => !name.startsWith('g-p-'));
      if (names.length === 0) {
        ctx.skip('the account has no ChatGPT Project in ~/.chatgpt-use/projects.json');
        return;
      }
      // The project of the default of the CLI is no proof of the flag: the
      // conversation must land in another project when another one is named.
      const defaultId = projects['chatgpt-use'];
      const name = names.find((candidate) => projects[candidate] !== defaultId) ?? names[0];
      const projectId = projects[name];
      const suffix = randomBytes(3).toString('hex');
      const session = `10x-e2e-project-${suffix}`;
      const plainSession = `10x-e2e-plain-${suffix}`;

      // The product path: the backend resolves the name and passes it to the
      // CLI.
      const backend = createChatgptUseBackend();
      const outcome = await backend.ask({
        requestId: `e2e-${randomBytes(4).toString('hex')}`,
        prompt: 'Answer with the word project and nothing else.',
        chatgptSession: session,
        chatgptProject: name,
        timeoutMs: 180_000,
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const conversationId = outcome.value.conversationId;
      expect(conversationId).toBeTruthy();
      if (!conversationId) return;

      // The tab of the session shows the conversation under the project: the
      // URL of the tab of a session names the project of the conversation.
      const url = await tabUrlOf(session, conversationId);
      expect(url).toBeTruthy();
      expect(url).toContain(`/g/${projectId}`);
      expect(url).toContain(`/c/${conversationId}`);

      // The contrast: a plain chat of the same CLI carries no project in its
      // URL. Without it, the `/g/…` of the URL above would prove nothing.
      const plain = await runForResult(
        'chatgpt-use',
        [
          'ask',
          '--json',
          '--no-stdin',
          '--request-id',
          `e2e-plain-${suffix}`,
          '--session',
          plainSession,
          '--project',
          '',
          'Answer with the word plain and nothing else.',
        ],
        8 * 60 * 1000,
      );
      expect(plain.code).toBe(0);
      const plainId = conversationOf(plain.stdout);
      expect(plainId).toBeTruthy();
      if (!plainId) return;
      const plainUrl = await tabUrlOf(plainSession, plainId);
      expect(plainUrl).toBeTruthy();
      expect(plainUrl).not.toContain('/g/');
    },
    // Two turns of ChatGPT: the conversation of the project and the plain one.
    15 * 60 * 1000,
  );
});
