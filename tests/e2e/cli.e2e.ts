import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeToolchainDirs, runCli, toolchainDir, withTempHome } from './helpers.ts';

/**
 * End-to-end scenarios of the CLI flows that need neither a browser nor a
 * login. They are stable enough for CI and cover the argument surface of the
 * CLI (every command, the config round-trip and the error paths).
 */
afterEach(async () => {
  await removeToolchainDirs();
});

describe('cli flows', () => {
  it('lists every command', async () => {
    const result = await runCli(['--help']);
    expect(result.code).toBe(0);
    for (const command of [
      'login',
      'chat',
      'doctor',
      'knowledge',
      'review',
      'workflow',
      'status',
      'session',
      'config',
      'secrets',
      'skill',
    ]) {
      expect(result.output).toContain(command);
    }
    // The commands of the browser runtime are gone with it.
    for (const command of ['delegate', 'history', 'image', 'research', 'migrate', 'daemon']) {
      expect(result.output).not.toContain(command);
    }
  });

  it('bundles prompt and files with --dry-run', async () => {
    await withTempHome(async (home) => {
      const result = await runCli(
        ['chat', '--dry-run', '-p', 'Explain this error', '--file', 'package.json'],
        { TEN_X_CHAT_HOME: home },
      );
      expect(result.code).toBe(0);
      expect(result.output).toContain('Explain this error');
      expect(result.output).toContain('10x-chat');
    });
  });

  it('rejects an unknown provider', async () => {
    const result = await runCli(['chat', '--dry-run', '-p', 'hi', '--provider', 'notebooklm']);
    expect(result.code).toBe(1);
    expect(result.output).toContain('Unknown provider');
  });

  it('writes and reads the configuration', async () => {
    await withTempHome(async (home) => {
      const set = await runCli(['config', 'set', 'provider', 'chatgpt'], { TEN_X_CHAT_HOME: home });
      expect(set.code).toBe(0);

      const show = await runCli(['config', 'show'], { TEN_X_CHAT_HOME: home });
      expect(show.code).toBe(0);
      expect(show.output).toContain('"defaultProvider": "chatgpt"');
    });
  });

  it('rejects a broken configuration instead of falling back', async () => {
    await withTempHome(async (home) => {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const path = await import('node:path');
      await mkdir(home, { recursive: true });
      await writeFile(path.join(home, 'config.json'), '{ "defaultProvider": "nope" }');

      const show = await runCli(['config', 'show'], { TEN_X_CHAT_HOME: home });
      expect(show.code).toBe(1);
      expect(show.output).toContain('Invalid config file');
    });
  });

  it('lists sessions and reports an unknown session id', async () => {
    await withTempHome(async (home) => {
      const status = await runCli(['status'], { TEN_X_CHAT_HOME: home });
      expect(status.code).toBe(0);

      const session = await runCli(['session', 'does-not-exist'], { TEN_X_CHAT_HOME: home });
      expect(session.code).toBe(1);
      expect(session.output.toLowerCase()).toContain('not found');
    });
  });

  it('stores a secret, lists its name and removes it again', async () => {
    await withTempHome(async (home) => {
      const value = 'sk-do-not-print-me';
      const env = { TEN_X_CHAT_HOME: home };

      const set = await runCli(['secrets', 'set', 'proxy.username'], env, value);
      expect(set.code).toBe(0);
      expect(set.output).not.toContain(value);

      const list = await runCli(['secrets', 'list'], env);
      expect(list.code).toBe(0);
      expect(list.output).toContain('proxy.username');
      expect(list.output).not.toContain(value);

      // The secret is still there in the next invocation.
      const show = await runCli(['config', 'show'], env);
      expect(show.code).toBe(0);
      expect(show.output).not.toContain(value);

      const remove = await runCli(['secrets', 'remove', 'proxy.username'], env);
      expect(remove.code).toBe(0);

      const empty = await runCli(['secrets', 'list'], env);
      expect(empty.output).not.toContain('proxy.username');
    });
  });

  it('refuses to store a secret when the config file is broken', async () => {
    await withTempHome(async (home) => {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const path = await import('node:path');
      await mkdir(home, { recursive: true });
      await writeFile(path.join(home, 'config.json'), '{ not json');

      // The command must not fall back to the plaintext file behind the back
      // of the user — the config file chooses where the secrets live. The
      // environment must not decide it either.
      const result = await runCli(
        ['secrets', 'set', 'proxy.username'],
        { TEN_X_CHAT_HOME: home, TEN_X_CHAT_CREDENTIAL_STORAGE: undefined },
        'value',
      );
      expect(result.code).toBe(1);
      expect(result.output).toContain('Invalid config file');

      const { access } = await import('node:fs/promises');
      await expect(access(path.join(home, 'secrets.json'))).rejects.toThrow();
    });
  });

  it('migrates a config that still holds provider-key references', async () => {
    await withTempHome(async (home) => {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const path = await import('node:path');
      await mkdir(home, { recursive: true });
      await writeFile(
        path.join(home, 'config.json'),
        JSON.stringify({ defaultProvider: 'chatgpt', providerKeys: { chatgpt: 'openai-key' } }),
      );

      const show = await runCli(['config', 'show'], { TEN_X_CHAT_HOME: home });
      expect(show.code).toBe(0);
      expect(show.output).not.toContain('providerKeys');

      // The migration is persisted: the file of the run no longer holds the
      // key of the browser runtime.
      const written = JSON.parse(await readFile(path.join(home, 'config.json'), 'utf-8'));
      expect(written.providerKeys).toBeUndefined();
    });
  });

  it('drops the proxy of a previous version but refuses a broken one', async () => {
    await withTempHome(async (home) => {
      const { mkdir, writeFile } = await import('node:fs/promises');
      const path = await import('node:path');
      await mkdir(home, { recursive: true });
      await writeFile(
        path.join(home, 'config.json'),
        JSON.stringify({
          defaultProvider: 'chatgpt',
          proxy: { enabled: true, server: 'http://proxy.example:3128', bypass: ['localhost'] },
        }),
      );

      // The section is dropped — no run proxies anything any more — but the
      // config still loads.
      const show = await runCli(['config', 'show'], { TEN_X_CHAT_HOME: home });
      expect(show.code).toBe(0);
      expect(show.output).not.toContain('proxy.example');

      // A proxy URL with credentials in it is still an error: a config file
      // that hides a credential must not load silently.
      await writeFile(
        path.join(home, 'config.json'),
        JSON.stringify({
          defaultProvider: 'chatgpt',
          proxy: { enabled: true, server: 'http://user:pass@proxy.example:3128' },
        }),
      );
      const broken = await runCli(['config', 'show'], { TEN_X_CHAT_HOME: home });
      expect(broken.code).toBe(1);
      expect(broken.output).toMatch(/must not contain credentials/i);
      expect(broken.output).not.toContain('user:pass');
    });
  });

  it('refuses a setting that no run consumes any more', async () => {
    await withTempHome(async (home) => {
      const env = { TEN_X_CHAT_HOME: home };
      for (const key of ['headless', 'profile-mode', 'proxy']) {
        const result = await runCli(['config', 'set', key, 'true'], env);
        expect(result.code).toBe(1);
        expect(result.output).toContain('is gone');
      }
    });
  });

  it('installs the skill with its playbooks and working links', async () => {
    await withTempHome(async (home) => {
      const { existsSync } = await import('node:fs');
      const { readFile } = await import('node:fs/promises');
      const path = await import('node:path');

      const result = await runCli(['skill', 'install'], { HOME: home });
      expect(result.code).toBe(0);

      const skillDir = path.join(home, '.codex', 'skills', '10x-chat');
      for (const file of [
        'SKILL.md',
        'workflows/pr-review.md',
        'workflows/helix-development.md',
        'workflows/idea-adoption.md',
        'workflows/report-format.md',
      ]) {
        expect(existsSync(path.join(skillDir, file))).toBe(true);
      }

      // Every relative link of the installed skill must resolve in the
      // installed copy — the paths differ from the repository checkout. The
      // workflows link to each other, so every file is checked.
      for (const file of [
        'SKILL.md',
        'workflows/pr-review.md',
        'workflows/helix-development.md',
        'workflows/idea-adoption.md',
        'workflows/report-format.md',
      ]) {
        const filePath = path.join(skillDir, file);
        const content = await readFile(filePath, 'utf-8');
        const links = [...content.matchAll(/\]\(([^)]+)\)/g)]
          .map((m) => m[1])
          .filter((link) => !/^[a-z]+:\/\//i.test(link));
        for (const link of links) {
          expect(existsSync(path.resolve(path.dirname(filePath), link))).toBe(true);
        }
      }

      // The links of the skill must exist, too — the check above only fails
      // when a link is broken, not when the skill has none.
      const skill = await readFile(path.join(skillDir, 'SKILL.md'), 'utf-8');
      const links = [...skill.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
      expect(links.length).toBeGreaterThan(0);
    });
  });

  it('installs the review playbook with two complete reviewer commands', async () => {
    await withTempHome(async (home) => {
      const { readFile } = await import('node:fs/promises');
      const path = await import('node:path');

      const result = await runCli(['skill', 'install'], { HOME: home });
      expect(result.code).toBe(0);

      const playbook = await readFile(
        path.join(home, '.codex', 'skills', '10x-chat', 'workflows', 'pr-review.md'),
        'utf-8',
      );

      const count = (needle: string): number => playbook.split(needle).length - 1;

      // A placeholder that points at the other role is not a command: copied
      // literally it sends a reviewer into the chat without the pull request.
      expect(playbook).not.toMatch(/same repository coordinates|same block as Role A/i);
      expect(count('10x-chat chat --provider')).toBe(2);

      // Both roles get the coordinates and the finding schema of their own.
      for (const command of playbook.split('10x-chat chat --provider').slice(1)) {
        expect(command).toMatch(/Repository:\s+https:\/\/github\.com\/<owner>\/<name>/);
        expect(command).toMatch(/Pull request: #<n> — https:\/\/github\.com\/<owner>/);
        expect(command).toMatch(/Base:\s+<base-sha>/);
        expect(command).toMatch(/Head:\s+<head-sha>/);
        expect(command).toMatch(/Changed files:/);
        expect(command).toMatch(/SEVERITY: BLOCKING \| MAJOR \| MINOR \| INFO/);
        expect(command).toMatch(/LOCATION:/);
        expect(command).toMatch(/PROBLEM:/);
        expect(command).toMatch(/IMPACT:/);
        expect(command).toMatch(/EVIDENCE:/);
        expect(command).toMatch(/FIX:/);
      }
    });
  });
});

it('refuses an unknown backend of the chat command', async () => {
  await withTempHome(async (home) => {
    const env = { TEN_X_CHAT_HOME: home };
    const result = await runCli(['chat', '-p', 'hi', '--backend', 'nope'], env);
    expect(result.code).toBe(1);
    expect(result.output).toContain('Unknown backend');
  });
});

it('refuses a backend that is not there for the chat command', async () => {
  await withTempHome(async (home) => {
    const env = { TEN_X_CHAT_HOME: home, TEN_X_CHAT_CREDENTIAL_STORAGE: 'file' };

    const result = await runCli(['chat', '-p', 'hi', '--backend', 'nope'], env);
    expect(result.code).toBe(1);
    expect(result.output).toContain('Unknown backend');
  });
});

it('refuses a pull request number that is not a number', async () => {
  await withTempHome(async (home) => {
    const env = { TEN_X_CHAT_HOME: home, TEN_X_CHAT_CREDENTIAL_STORAGE: 'file' };
    // `42garbage` is not the pull request 42 — a mistake must not review
    // another pull request than the one that was named.
    const result = await runCli(['review', '--pr', '42garbage'], env);
    expect(result.code).toBe(1);
    expect(result.output).toContain('Invalid --pr value');
  });
});

it('refuses a timeout that is not a number', async () => {
  await withTempHome(async (home) => {
    const env = { TEN_X_CHAT_HOME: home, TEN_X_CHAT_CREDENTIAL_STORAGE: 'file' };
    const result = await runCli(['review', '--timeout', '100ms'], env);
    expect(result.code).toBe(1);
    expect(result.output).toContain('Invalid --timeout value');
  });
});

it('refuses an issue without a pull request and an issue that is not a number', async () => {
  await withTempHome(async (home) => {
    const env = { TEN_X_CHAT_HOME: home, TEN_X_CHAT_CREDENTIAL_STORAGE: 'file' };
    // The Issue is the requirements of a pull request: without one there is
    // nothing for it to govern.
    const alone = await runCli(['review', '--issue', '57'], env);
    expect(alone.code).toBe(1);
    expect(alone.output).toContain('--issue option is supported together with --pr');
    const garbage = await runCli(['review', '--pr', '42', '--issue', '57garbage'], env);
    expect(garbage.code).toBe(1);
    expect(garbage.output).toContain('Invalid --issue value');
  });
});

/**
 * A `chatgpt-use` that answers with the envelope of the CLI: one finding for
 * the reviewers, a verdict for every candidate of the verification.
 *
 * The double answers the probes of the adapter too — the help of the
 * subcommand and the version — because the adapter refuses a request whose
 * CLI it could not inspect.
 */
const FAKE_CHATGPT_USE = `#!/usr/bin/env node
const args = process.argv.slice(2);
const subcommand = args[0] || '';
if (args.indexOf('--version') >= 0) {
  process.stdout.write('chatgpt-use 0.1.0\\n');
  process.exit(0);
}
if (args.indexOf('--help') >= 0) {
  process.stdout.write(
    'Usage: chatgpt-use ' + subcommand + ' [OPTIONS]\\n\\nOptions:\\n' +
      '  --json <BOOL>\\n  --request-id <ID>\\n  --session <ID>\\n' +
      '  --output-schema <PATH>\\n  --busy <MODE>\\n  --no-stdin\\n',
  );
  process.exit(0);
}
const idAt = args.indexOf('--request-id');
const requestId = idAt >= 0 ? args[idAt + 1] : '';
const sepAt = args.indexOf('--');
const prompt = sepAt >= 0 ? args.slice(sepAt + 1).join(' ') : '';
// The requests are logged when a test asks for it: the question of whether
// the instructions of a prompt of the user reach the backend is answered by
// the prompt the backend was asked with.
if (process.env.FAKE_CHATGPT_USE_LOG) {
  require('fs').appendFileSync(process.env.FAKE_CHATGPT_USE_LOG, prompt + '\\n---\\n');
}
// The arguments are logged when a test asks for it: the session of the run
// reaches the CLI as an argument, and the test has to see it there.
if (process.env.FAKE_CHATGPT_USE_ARGS_LOG) {
  require('fs').appendFileSync(process.env.FAKE_CHATGPT_USE_ARGS_LOG, args.join(' ') + '\\n');
}
let text;
if (prompt.indexOf('# The remediation plan') >= 0) {
  // The advisory assessment is its own request with its own schema: an
  // answer of the reviewer shape would fail it, and a report that renders the
  // heading anyway would hide the failure.
  text = JSON.stringify({
    recommendations: [
      {
        id: 'name-the-profile-in-the-record',
        title: 'Name the profile in the workflow record',
        rationale: 'An operator reads the record to know how a change was judged.',
        evidence: ['src/pipeline/review.ts'],
        benefit: 'The coverage of a review is visible where it is stored.',
        scope: 'One field of the workflow review record.',
        priority: 'RECOMMENDED',
        kind: 'refactor',
        findingIds: [],
        separateWork: true,
        acceptanceCriteria: ['The record names the profile of the run.'],
        nonGoals: ['No change to the gate of the verdict.'],
      },
    ],
    rejected: [],
  });
} else if (prompt.indexOf('# Verification') >= 0) {
  const ids = Array.from(new Set(prompt.match(/f-[0-9a-f]{8}/g) || []));
  text = JSON.stringify({
    verdicts: ids.map((id) => ({
      id: id,
      verdict: 'confirmed',
      evidence: 'the excerpt of the file shows the defect',
      note: 'confirmed by the test double',
    })),
  });
} else {
  const findings =
    process.env.FAKE_REVIEW_FINDINGS === 'none'
      ? []
      : [
          {
            title: 'The reviewer names a defect of the change',
            severity: 'MAJOR',
            category: 'correctness',
            file: 'src/app.ts',
            line: 1,
            problem: 'The function of the file is wrong.',
            impact: 'A caller gets a wrong result.',
            evidence: ['the first line of the file'],
            fix: 'Fix the function.',
          },
        ];
  text = JSON.stringify({ findings: findings, decisions: [] });
}
process.stdout.write(
  JSON.stringify({
    status: 'completed',
    request_id: requestId,
    // The CLI names the conversation of every answer: the check of the
    // isolation of the stages of a run reads it.
    conversation_id: 'conv-' + requestId,
    result: { text: text },
  }),
);
`;

/** Run a git command in a directory. */
async function gitIn(cwd: string, ...args: string[]): Promise<void> {
  const { execFile } = await import('node:child_process');
  await new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'user.email=t@example.com', '-c', 'user.name=Test', ...args],
      { cwd },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}

/** A repository with a commit on `main` and a change on `feature`. */
async function createReviewRepo(): Promise<string> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), '10x-chat-e2e-review-'));
  await mkdir(path.join(cwd, 'src'), { recursive: true });
  await writeFile(path.join(cwd, 'src', 'app.ts'), 'export const a = 1;\n', 'utf-8');
  await gitIn(cwd, 'init', '--initial-branch=main');
  await gitIn(cwd, 'add', '.');
  await gitIn(cwd, 'commit', '-m', 'first');
  await gitIn(cwd, 'checkout', '-b', 'feature');
  await writeFile(path.join(cwd, 'src', 'app.ts'), 'export const a = 2;\n', 'utf-8');
  await gitIn(cwd, 'add', '.');
  await gitIn(cwd, 'commit', '-m', 'second');
  return cwd;
}

/**
 * A `gh` that answers with the pull request and with the governing Issue.
 *
 * The commits of the pull request are the commits of the checkout: the script
 * asks git for them, so the review compares the branches of the repository.
 */
const FAKE_GH = `#!/bin/sh
case "$1 $2" in
"pr view")
  printf '{"number":42,"url":"https://github.com/owner/name/pull/42","title":"Add the run function","baseRefName":"main","baseRefOid":"%s","headRefName":"feature","headRefOid":"%s"}' "$(git rev-parse main)" "$(git rev-parse feature)"
  ;;
"issue view")
  printf '{"number":7,"url":"https://github.com/owner/name/issues/7","title":"The requirements of the change","body":"The change must do what the issue says."}'
  ;;
esac
`;

/**
 * A `chatgpt-use` whose request never answers.
 *
 * The `ask` waits for the process that asked it to leave, and the `cancel`
 * takes a moment: the scenario interrupts a review and watches the request of
 * the external CLI being cancelled — and it watches the cancel being over
 * before the process leaves, because a cancel that is still running leaves the
 * request of the CLI alive.
 */
const FAKE_CHATGPT_USE_HANGING = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
// The double answers the probes of the adapter too — the help of the
// subcommand and the version — because the adapter refuses a request whose
// CLI it could not inspect.
if (args.indexOf('--version') >= 0) {
  process.stdout.write('chatgpt-use 0.1.0\\n');
  process.exit(0);
}
if (args.indexOf('--help') >= 0) {
  process.stdout.write(
    'Usage: chatgpt-use ' + (args[0] || '') + ' [OPTIONS]\\n\\nOptions:\\n' +
      '  --json <BOOL>\\n  --request-id <ID>\\n  --session <ID>\\n' +
      '  --output-schema <PATH>\\n  --busy <MODE>\\n  --no-stdin\\n',
  );
  process.exit(0);
}
if (process.env.FAKE_CHATGPT_USE_ARGS_LOG) {
  fs.appendFileSync(process.env.FAKE_CHATGPT_USE_ARGS_LOG, args.join(' ') + '\\n');
}
if (args[0] === 'cancel') {
  // The cancel is slow on purpose: a process that leaves before it is over
  // leaves the request of the CLI alive.
  setTimeout(() => {
    if (process.env.FAKE_CHATGPT_USE_CANCELLED) {
      fs.writeFileSync(process.env.FAKE_CHATGPT_USE_CANCELLED, 'cancelled');
    }
    process.stdout.write(JSON.stringify({ status: 'cancelled', request_id: args[1] || '' }));
    process.exit(0);
  }, 300);
  return;
}
// The request is running: the marker tells the test that it may interrupt
// the run now.
if (process.env.FAKE_CHATGPT_USE_ASKED) {
  fs.writeFileSync(process.env.FAKE_CHATGPT_USE_ASKED, 'asked');
}
const parent = process.ppid;
const timer = setInterval(() => {
  // The CLI left: this request must not keep the account of ChatGPT.
  if (process.ppid !== parent) process.exit(0);
}, 50);
setTimeout(() => process.exit(0), 60000);
`;

it('cancels the request of the backend when the review is interrupted', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    await gitIn(repo, 'remote', 'add', 'origin', 'https://github.com/owner/name.git');
    const bin = await toolchainDir();
    const argsLog = path.join(home, 'args.log');
    const asked = path.join(home, 'asked');
    const cancelled = path.join(home, 'cancelled');
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE_HANGING, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      await writeFile(path.join(bin, 'gh'), FAKE_GH, 'utf-8');
      await chmod(path.join(bin, 'gh'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
        FAKE_CHATGPT_USE_ARGS_LOG: argsLog,
        FAKE_CHATGPT_USE_ASKED: asked,
        FAKE_CHATGPT_USE_CANCELLED: cancelled,
      };

      const result = await runCli(['review', '--pr', '42', '--issue', '7'], env, undefined, {
        cwd: repo,
        interruptWhenFile: asked,
      });

      // The interrupt leaves the process with the code of the signal.
      expect(result.code).toBe(130);
      // The cancel of the request was over before the process left: a cancel
      // that is still running when the process leaves would leave the request
      // of the external CLI alive — it holds the account of ChatGPT against
      // every other run.
      expect(await readFile(cancelled, 'utf-8').catch(() => '')).toBe('cancelled');
      // And the request of the external CLI was cancelled: the line of the
      // `cancel` is the command itself — the prompt of a request mentions the
      // word.
      const deadline = Date.now() + 10_000;
      let logged = '';
      while (Date.now() < deadline) {
        logged = await readFile(argsLog, 'utf-8').catch(() => '');
        if (/^cancel /m.test(logged)) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(logged).toMatch(/^cancel /m);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('passes the session of the command line to the backend and to the record', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    await gitIn(repo, 'remote', 'add', 'origin', 'https://github.com/owner/name.git');
    const bin = await toolchainDir();
    const argsLog = path.join(home, 'args.log');
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      await writeFile(path.join(bin, 'gh'), FAKE_GH, 'utf-8');
      await chmod(path.join(bin, 'gh'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
        FAKE_CHATGPT_USE_ARGS_LOG: argsLog,
      };

      const result = await runCli(
        ['review', '--pr', '42', '--issue', '7', '--chatgpt-session', 'e2e-session'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );

      expect(result.code).toBe(0);
      // The session of the command line reaches the CLI as its argument.
      const logged = await readFile(argsLog, 'utf-8');
      expect(logged).toContain('--session e2e-session');
      // And it is kept in the record of the run.
      const id = /Run: ([0-9a-f-]{36})/.exec(result.output)?.[1];
      expect(id).toBeTruthy();
      const record = JSON.parse(
        await readFile(path.join(home, 'reviews', id as string, 'review.json'), 'utf-8'),
      ) as { chatgptSession?: string };
      expect(record.chatgptSession).toBe('e2e-session');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('keeps the session of the command line and the profile of the review together', async () => {
  // The profile of the run and the session of the command line are two
  // independent options: neither of them may consume the other, and the
  // session of the command line wins over the session the profile would name.
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    await gitIn(repo, 'remote', 'add', 'origin', 'https://github.com/owner/name.git');
    const bin = await toolchainDir();
    const argsLog = path.join(home, 'args.log');
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      await writeFile(path.join(bin, 'gh'), FAKE_GH, 'utf-8');
      await chmod(path.join(bin, 'gh'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
        FAKE_CHATGPT_USE_ARGS_LOG: argsLog,
      };

      const result = await runCli(
        [
          'review',
          '--pr',
          '42',
          '--issue',
          '7',
          '--chatgpt-session',
          'e2e-session',
          '--profile',
          'quick',
        ],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );

      // The profile of the run is the one the command line asked for — and it
      // is a profile that verifies nothing, so the run is not an approval.
      expect(result.code).toBe(1);
      expect(result.output).toContain('Profile: quick');
      // The session of the command line reaches the CLI as its argument.
      const logged = await readFile(argsLog, 'utf-8');
      expect(logged).toContain('--session e2e-session');
      const id = /Run: ([0-9a-f-]{36})/.exec(result.output)?.[1];
      expect(id).toBeTruthy();
      const record = JSON.parse(
        await readFile(path.join(home, 'reviews', id as string, 'review.json'), 'utf-8'),
      ) as { chatgptSession?: string; profile?: string };
      expect(record.chatgptSession).toBe('e2e-session');
      expect(record.profile).toBe('quick');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('gives a run its own session when the command line names none', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    await gitIn(repo, 'remote', 'add', 'origin', 'https://github.com/owner/name.git');
    const bin = await toolchainDir();
    const argsLog = path.join(home, 'args.log');
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      await writeFile(path.join(bin, 'gh'), FAKE_GH, 'utf-8');
      await chmod(path.join(bin, 'gh'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
        FAKE_CHATGPT_USE_ARGS_LOG: argsLog,
      };

      const result = await runCli(
        ['review', '--pr', '42', '--issue', '7'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );

      expect(result.code).toBe(0);
      // The session that the run builds itself reaches the CLI through the
      // whole path — the command line, the pipeline and the backend — and it
      // is the session of this Issue, not the shared default one.
      const logged = await readFile(argsLog, 'utf-8');
      expect(logged).toMatch(/--session 10x-review-[^\s]+-i7\b/);
      // And the record of the run carries the same name.
      const id = /Run: ([0-9a-f-]{36})/.exec(result.output)?.[1];
      expect(id).toBeTruthy();
      const record = JSON.parse(
        await readFile(path.join(home, 'reviews', id as string, 'review.json'), 'utf-8'),
      ) as { chatgptSession?: string };
      expect(record.chatgptSession).toMatch(/^10x-review-[^\s]+-i7(-[a-f0-9]{16})?$/);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('reviews a pull request against the requirements of its issue', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    // The repository of the checkout: the Issue is read from it.
    await gitIn(repo, 'remote', 'add', 'origin', 'https://github.com/owner/name.git');
    const bin = await toolchainDir();
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      await writeFile(path.join(bin, 'gh'), FAKE_GH, 'utf-8');
      await chmod(path.join(bin, 'gh'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
      };

      const approve = await runCli(
        ['review', '--pr', '42', '--issue', '7'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );

      expect(approve.code).toBe(0);
      expect(approve.output).toContain('APPROVE');
      // The report names the Issue and the version of it that was judged.
      expect(approve.output).toContain('issue #7');
      expect(approve.output).toContain('The requirements of the change');
      // The baseline of the Issue is written by the completed review.
      const baseline = path.join(home, 'requirements', 'owner', 'name', '7.json');
      const stored = JSON.parse(await readFile(baseline, 'utf-8'));
      expect(stored.number).toBe(7);
      expect(stored.repository).toBe('owner/name');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('tells the caller of a review what the verdict is', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    const bin = await toolchainDir();
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
      };

      // A confirmed MAJOR finding asks for changes: the exit code says so.
      const changes = await runCli(
        ['review', '--base', 'main', '--head', 'feature'],
        env,
        undefined,
        { cwd: repo },
      );
      expect(changes.code).toBe(1);
      expect(changes.output).toContain('REQUEST CHANGES');

      // A review without a finding approves: the exit code says that too.
      const approve = await runCli(
        ['review', '--base', 'main', '--head', 'feature'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );
      expect(approve.code).toBe(0);
      expect(approve.output).toContain('APPROVE');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('refuses a review profile that the catalog does not know', async () => {
  await withTempHome(async (home) => {
    const env = { TEN_X_CHAT_HOME: home, TEN_X_CHAT_CREDENTIAL_STORAGE: 'file' };
    const result = await runCli(['review', '--pr', '42', '--profile', 'thorough'], env);
    expect(result.code).toBe(1);
    expect(result.output).toContain('Invalid --profile value');
    // The available ids are the ones of the catalog, not a closed list of four.
    expect(result.output).toContain('quick, standard, deep, critical');
  });
});

it('names the profiles of the user when the requested id is unknown', async () => {
  await withTempHome(async (home) => {
    const profiles = path.join(home, 'review', 'profiles');
    await mkdir(profiles, { recursive: true });
    await writeFile(
      path.join(profiles, 'security.yaml'),
      [
        'version: 1',
        'id: security',
        'summary: the security pass of the user',
        'coverage:',
        '  roles: [correctness]',
        '  verification: false',
        '  assessment: false',
        '  settleEveryFinding: false',
        '  requiresIssue: false',
        'prompts:',
        '  correctness: correctness',
        '',
      ].join('\n'),
      'utf-8',
    );
    const env = { TEN_X_CHAT_HOME: home, TEN_X_CHAT_CREDENTIAL_STORAGE: 'file' };
    const result = await runCli(['review', '--pr', '42', '--profile', 'thorough'], env);
    expect(result.code).toBe(1);
    expect(result.output).toContain('Invalid --profile value');
    // The profile of the user is named with the profiles of the application.
    expect(result.output).toContain('security');
  });
});

it('refuses a critical review that has no issue to judge the change against', async () => {
  await withTempHome(async (home) => {
    const env = { TEN_X_CHAT_HOME: home, TEN_X_CHAT_CREDENTIAL_STORAGE: 'file' };
    const result = await runCli(['review', '--pr', '42', '--profile', 'critical'], env);
    expect(result.code).toBe(1);
    expect(result.output).toContain('needs --pr and --issue');
  });
});

it('runs a quick review as an explicitly incomplete review', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    const bin = await toolchainDir();
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
      };

      // The only reviewer pass finds nothing, and the run still is not an
      // approval: the stages the profile omits are named, and the reason is
      // the coverage of the profile — it verifies nothing.
      const quick = await runCli(
        ['review', '--base', 'main', '--head', 'feature', '--profile', 'quick'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );
      expect(quick.code).toBe(1);
      expect(quick.output).toContain('REQUEST CHANGES');
      expect(quick.output).toContain('Profile: quick');
      expect(quick.output).toContain('cannot approve a change');
      expect(quick.output).toContain('does not verify the findings');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('runs a review with a profile of the user', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    const bin = await toolchainDir();
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      // A profile of the user that reuses a packaged prompt.
      const profiles = path.join(home, 'review', 'profiles');
      await mkdir(profiles, { recursive: true });
      await writeFile(
        path.join(profiles, 'security.yaml'),
        [
          'version: 1',
          'id: security',
          'summary: the security pass of the user',
          'coverage:',
          '  roles: [correctness]',
          '  verification: false',
          '  assessment: false',
          '  settleEveryFinding: false',
          '  requiresIssue: false',
          'prompts:',
          '  correctness: correctness',
          '',
        ].join('\n'),
        'utf-8',
      );
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
      };

      const run = await runCli(
        ['review', '--base', 'main', '--head', 'feature', '--profile', 'security'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );
      // The profile of the user is the one that ran, and the report says it.
      expect(run.output).toContain('Profile: security');
      expect(run.output).toContain('the security pass of the user');
      // The provenance names the definition and says that it is the user's.
      expect(run.output).toContain('## Provenance');
      expect(run.output).toContain('Definitions: security (user)');
      // The profile does not verify the findings, so it cannot approve.
      expect(run.code).toBe(1);
      expect(run.output).toContain('REQUEST CHANGES');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('asks the backend with the prompt of the user and keeps its snapshot', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    const bin = await toolchainDir();
    const log = path.join(home, 'requests.log');
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      // A prompt of the user and the profile of the user that names it.
      const prompts = path.join(home, 'review', 'prompts');
      await mkdir(prompts, { recursive: true });
      await writeFile(
        path.join(prompts, 'security.yaml'),
        [
          'version: 2',
          'id: security',
          'stage: correctness',
          'role:',
          '  title: Independent correctness reviewer',
          '  objective: Look for security defects and nothing else.',
          'workflow:',
          '  - instruction: Look for security defects and nothing else.',
          'boundaries:',
          '  owns: [correctness]',
          '  excludes: [redesign]',
          '',
        ].join('\n'),
        'utf-8',
      );
      const profiles = path.join(home, 'review', 'profiles');
      await mkdir(profiles, { recursive: true });
      await writeFile(
        path.join(profiles, 'security.yaml'),
        [
          'version: 1',
          'id: security',
          'summary: the security pass of the user',
          'coverage:',
          '  roles: [correctness]',
          '  verification: true',
          '  assessment: false',
          '  settleEveryFinding: false',
          '  requiresIssue: false',
          'prompts:',
          '  correctness: security',
          '',
        ].join('\n'),
        'utf-8',
      );
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
        FAKE_CHATGPT_USE_LOG: log,
      };

      const run = await runCli(
        ['review', '--base', 'main', '--head', 'feature', '--profile', 'security'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );

      // The instructions of the prompt of the user reached the backend: the
      // request it was asked with carries them.
      const asked = await readFile(log, 'utf-8');
      expect(asked).toContain('Look for security defects and nothing else.');
      // The run of the profile of the user approves — it verifies the
      // findings, so nothing holds it back.
      expect(run.code).toBe(0);
      expect(run.output).toContain('APPROVE');

      // The snapshot of the configuration is on the disk, with the exact
      // text of the prompt of the user and the hashes of the definitions.
      const id = /Run:\s*([0-9a-f-]{36})/.exec(run.output)?.[1];
      expect(id).toBeTruthy();
      const snapshot = JSON.parse(
        await readFile(path.join(home, 'reviews', id as string, 'definition.json'), 'utf-8'),
      ) as {
        profileId: string;
        hash: string;
        prompts: Array<{ id: string; hash: string; instructions: string }>;
      };
      expect(snapshot.profileId).toBe('security');
      expect(snapshot.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(snapshot.prompts[0]?.id).toBe('security');
      expect(snapshot.prompts[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(snapshot.prompts[0]?.instructions).toContain(
        'Look for security defects and nothing else.',
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('runs the full review through the CLI when no profile is named', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    const bin = await toolchainDir();
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
      };

      // Omitting --profile is the common invocation: it has to reach the
      // pipeline as standard, with the advisory assessment intact. The
      // library-level test cannot catch a CLI default that drifts.
      const approve = await runCli(
        ['review', '--base', 'main', '--head', 'feature'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );
      expect(approve.code).toBe(0);
      expect(approve.output).toContain('- Profile: standard');
      expect(approve.output).toContain('APPROVE');
      // The advisory assessment ran — a profile that omitted it says so.
      // The assessment ran and its recommendation is in the report — the
      // heading alone says nothing, because it renders for a failed
      // assessment too.
      expect(approve.output).toContain('## Remediation plan');
      expect(approve.output).toContain('Name the profile in the workflow record');
      expect(approve.output).not.toContain('The advisory assessment was unavailable');
      expect(approve.output).not.toContain('does not run the advisory assessment');
      expect(approve.output).not.toContain('SKIPPED');

      // The explicit name does the same thing.
      const named = await runCli(
        ['review', '--base', 'main', '--head', 'feature', '--profile', 'standard'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );
      expect(named.code).toBe(0);
      expect(named.output).toContain('- Profile: standard');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('explains the cost and coverage of every profile in the help', async () => {
  await withTempHome(async (home) => {
    const env = { TEN_X_CHAT_HOME: home, TEN_X_CHAT_CREDENTIAL_STORAGE: 'file' };
    const help = await runCli(['review', '--help'], env);

    expect(help.code).toBe(0);
    // The acceptance criterion is the help itself: an operator chooses a
    // profile from here, and it has to say what each one costs and omits.
    expect(help.output).toContain('--profile');
    for (const profile of ['quick', 'standard', 'deep', 'critical']) {
      expect(help.output).toContain(profile);
    }
    // The help wraps to the width of the terminal, so the phrases are checked
    // in a text whose line breaks are collapsed — a phrase that survives a
    // line break must be found whatever the width of the terminal is.
    const flat = help.output.replace(/\s+/g, ' ');
    expect(flat).toContain('cost/coverage profile');
    expect(flat).toContain('verification, no advisory assessment');
    expect(flat).toContain('never');
    expect(flat).toContain('every unverified finding asks for changes');
    expect(flat).toContain('--issue is required');
    expect(flat).toContain('default: standard');
  });
});

it('runs a deep review through the CLI and applies its stricter gate', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    const bin = await toolchainDir();
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
      };

      // deep is standard plus the gate: the stages are the same, so a run
      // with nothing to verify still approves — and the profile really
      // reached the pipeline rather than falling back to standard.
      const deep = await runCli(
        ['review', '--base', 'main', '--head', 'feature', '--profile', 'deep'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );
      expect(deep.code).toBe(0);
      expect(deep.output).toContain('- Profile: deep');
      expect(deep.output).toContain('APPROVE');
      // Every stage ran: deep omits nothing, unlike quick.
      expect(deep.output).not.toContain('SKIPPED');
      expect(deep.output).toContain('## Remediation plan');
      expect(deep.output).toContain('Name the profile in the workflow record');
      expect(deep.output).not.toContain('does not run the advisory assessment');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

it('runs a critical review through the CLI with its Issue', async () => {
  await withTempHome(async (home) => {
    const repo = await createReviewRepo();
    // The repository of the checkout: the Issue is read from it.
    await gitIn(repo, 'remote', 'add', 'origin', 'https://github.com/owner/name.git');
    const bin = await toolchainDir();
    try {
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, 'chatgpt-use'), FAKE_CHATGPT_USE, 'utf-8');
      await chmod(path.join(bin, 'chatgpt-use'), 0o755);
      await writeFile(path.join(bin, 'gh'), FAKE_GH, 'utf-8');
      await chmod(path.join(bin, 'gh'), 0o755);
      const env = {
        TEN_X_CHAT_HOME: home,
        TEN_X_CHAT_CREDENTIAL_STORAGE: 'file',
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        TEN_X_CHAT_TOOLCHAIN_DIRS: bin,
      };

      // The refusal of `critical` without an Issue is tested next door. What
      // this pins is the other half of the path: --pr, --issue and --profile
      // all reach the pipeline together, and the run approves.
      const critical = await runCli(
        ['review', '--pr', '42', '--issue', '7', '--profile', 'critical'],
        { ...env, FAKE_REVIEW_FINDINGS: 'none' },
        undefined,
        { cwd: repo },
      );
      expect(critical.code).toBe(0);
      expect(critical.output).toContain('- Profile: critical');
      expect(critical.output).toContain('APPROVE');
      // The Issue really reached the pipeline — not only the option parser.
      expect(critical.output).toContain('issue #7');
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
