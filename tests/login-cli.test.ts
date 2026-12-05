import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ProcessRunner } from '../src/backend/process-runner.js';
import { createLoginCommand } from '../src/cli/login.js';

/** The listing of the profiles of Chrome. */
const BROWSERS = JSON.stringify({
  data: {
    browsers: [
      { name: 'Work', connected: true, default: true },
      { name: 'Old', connected: false, default: false },
    ],
  },
  success: true,
});

/** The account behind the session of the profile. */
const ACCOUNT = JSON.stringify({
  data: { result: { email: 'someone@example.invalid', name: 'Someone', signed_in: true } },
  success: true,
});

/**
 * The listing of the CLI of Chrome.
 *
 * The CLI explains its own columns in a legend that always names "signed in"
 * and "session cookies present" — the legend is there whether a profile holds
 * the cookies or not.
 */
const LISTING =
  'PROFILE  CONNECTED  chatgpt.com  COOKIE NAMES\n' +
  'Work  yes  session cookies present  __Host-next-auth.session-token\n' +
  '\n"signed in" = a cookie chatgpt.com only sets for a signed-in user; ' +
  '"session cookies present" = session-like names, not proof.\n';

/** The answer of the adapter of a profile that is not signed in. */
const SIGNED_OUT = JSON.stringify({
  data: { result: { email: null, name: null, signed_in: false } },
  success: true,
});

/** What the fake CLIs of a run answer. */
interface FakeOptions {
  /** The exit code of the listing of the profiles. */
  listingCode?: number;
  /** The stdout of the listing of the profiles. */
  listing?: string;
  /** The answer of the adapter `chatgpt/me`. */
  probe?: string;
  /** The exit code of the adapter `chatgpt/me`. */
  probeCode?: number;
  /** The JSON of the listing of the profiles. */
  browsers?: string;
}

/** A runner that answers like the CLIs of a machine with a signed-in profile. */
function fakeRunner(options: FakeOptions = {}): ProcessRunner {
  return {
    run: async (command, args) => {
      if (command !== 'chrome-use') throw new Error(`unexpected command: ${command}`);
      if (args[0] === 'browsers' && args[1] === '--who') {
        return {
          code: options.listingCode ?? 0,
          stdout: options.listing ?? LISTING,
          stderr: '',
          timedOut: false,
        };
      }
      if (args[0] === 'browsers' && args[1] === '--json') {
        return { code: 0, stdout: options.browsers ?? BROWSERS, stderr: '', timedOut: false };
      }
      if (args.includes('chatgpt/me')) {
        return {
          code: options.probeCode ?? 0,
          stdout: options.probe ?? ACCOUNT,
          stderr: '',
          timedOut: false,
        };
      }
      throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
    },
  };
}

/**
 * A directory of the shared toolchain that the trust check accepts.
 *
 * It lives in the repository, not in `/tmp`: the trust check refuses a
 * directory that anybody may write, and `/tmp` is such a directory.
 */
async function toolchainDir(): Promise<string> {
  await mkdir(path.join(process.cwd(), 'build'), { recursive: true });
  return mkdtemp(path.join(process.cwd(), 'build', 'login-toolchain-'));
}

/** Run the login status and return what it printed. */
async function statusOf(runner: ProcessRunner): Promise<string> {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(' '));
  });
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  try {
    await createLoginCommand({ runner }).parseAsync(['node', '10x-chat', '--status']);
  } finally {
    log.mockRestore();
    error.mockRestore();
    exit.mockRestore();
  }
  return lines.join('\n');
}

describe('the status of the login', () => {
  it('names the account that receives the requests', async () => {
    // The cookies of a profile prove a session, not the account behind it.
    const output = await statusOf(fakeRunner());

    expect(output).toContain('someone@example.invalid');
    expect(output).toContain('Work');
  });

  it('never asks a profile that is not connected', async () => {
    const asked: string[] = [];
    const runner: ProcessRunner = {
      run: async (command, args) => {
        if (args[0] === 'browsers' && args[1] === '--who') {
          return { code: 0, stdout: LISTING, stderr: '', timedOut: false };
        }
        if (args[0] === 'browsers' && args[1] === '--json') {
          return { code: 0, stdout: BROWSERS, stderr: '', timedOut: false };
        }
        if (args.includes('chatgpt/me')) {
          const browser = args[args.indexOf('--browser') + 1];
          asked.push(browser);
          return { code: 0, stdout: ACCOUNT, stderr: '', timedOut: false };
        }
        throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
      },
    };

    await statusOf(runner);

    expect(asked).toEqual(['Work']);
  });

  it('does not read the legend of the CLI as a sign-in', async () => {
    // The legend of the listing names "signed in" and "session cookies
    // present" whether a profile holds the cookies or not: only the adapter
    // proves the sign-in.
    const output = await statusOf(fakeRunner({ probe: SIGNED_OUT }));

    expect(output).toContain('no Chrome profile is signed in');
    expect(output).not.toContain('✓ signed in');
  });

  it('refuses a status that the check of the profiles could not establish', async () => {
    // The listing printed the cookies of a profile and then failed: the check
    // did not finish, so it proves nothing.
    const output = await statusOf(fakeRunner({ listingCode: 1 }));

    expect(output).toContain('could not be established');
    expect(output).not.toContain('✓ signed in');
  });

  it('refuses a status that the adapter of the profile could not answer', async () => {
    // A profile that cannot be read is not a profile that is signed out, and
    // it is not a profile that is signed in either.
    const output = await statusOf(fakeRunner({ probe: '{"success":false}' }));

    expect(output).toContain('could not be established');
    expect(output).not.toContain('✓ signed in');
    expect(output).not.toContain('no Chrome profile is signed in');
  });

  it('does not read an answer without the flag of the sign-in as a sign-out', async () => {
    // An envelope that says nothing about the sign-in proves nothing: it is
    // not a profile that is signed out either.
    const output = await statusOf(
      fakeRunner({ probe: JSON.stringify({ data: { result: { email: null } } }) }),
    );

    expect(output).toContain('could not be established');
    expect(output).not.toContain('no Chrome profile is signed in');
  });

  it('does not read a listing that cannot be read as a listing without profiles', async () => {
    // A JSON that is not the listing of the profiles proves nothing: it is
    // not a proof that no profile is signed in either.
    const output = await statusOf(fakeRunner({ browsers: 'not json at all' }));

    expect(output).toContain('could not be established');
    expect(output).not.toContain('no Chrome profile is signed in');
  });

  it('does not read a listing of an unexpected shape as a listing without profiles', async () => {
    const output = await statusOf(fakeRunner({ browsers: '{"success":true}' }));

    expect(output).toContain('could not be established');
    expect(output).not.toContain('no Chrome profile is signed in');
  });

  it('does not read a sign-out of one profile as a sign-out of every profile', async () => {
    // Two connected profiles: one is signed out, the other cannot be read.
    // The unreadable one may still be signed in, so the verdict stays
    // unknown instead of claiming that no profile is signed in.
    const browsers = JSON.stringify({
      data: {
        browsers: [
          { name: 'Work', connected: true },
          { name: 'Personal', connected: true },
        ],
      },
      success: true,
    });
    const runner: ProcessRunner = {
      run: async (command, args) => {
        if (args[0] === 'browsers' && args[1] === '--who') {
          return { code: 0, stdout: LISTING, stderr: '', timedOut: false };
        }
        if (args[0] === 'browsers' && args[1] === '--json') {
          return { code: 0, stdout: browsers, stderr: '', timedOut: false };
        }
        if (args.includes('chatgpt/me')) {
          const browser = args[args.indexOf('--browser') + 1];
          if (browser === 'Work') {
            return { code: 0, stdout: SIGNED_OUT, stderr: '', timedOut: false };
          }
          return { code: 1, stdout: '', stderr: 'boom', timedOut: false };
        }
        throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
      },
    };

    const output = await statusOf(runner);

    expect(output).toContain('could not be established');
    expect(output).not.toContain('no Chrome profile is signed in');
  });

  it('reads every profile of the machine as signed out when every profile says so', async () => {
    // Two connected profiles, both of them signed out: that is a proof that
    // no profile is signed in.
    const browsers = JSON.stringify({
      data: {
        browsers: [
          { name: 'Work', connected: true },
          { name: 'Personal', connected: true },
        ],
      },
      success: true,
    });
    const runner: ProcessRunner = {
      run: async (command, args) => {
        if (args[0] === 'browsers' && args[1] === '--who') {
          return { code: 0, stdout: LISTING, stderr: '', timedOut: false };
        }
        if (args[0] === 'browsers' && args[1] === '--json') {
          return { code: 0, stdout: browsers, stderr: '', timedOut: false };
        }
        if (args.includes('chatgpt/me')) {
          return { code: 0, stdout: SIGNED_OUT, stderr: '', timedOut: false };
        }
        throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
      },
    };

    const output = await statusOf(runner);

    expect(output).toContain('no Chrome profile is signed in');
    expect(output).not.toContain('could not be established');
  });

  it('does not read a connected profile without a name as no profile at all', async () => {
    // A connected profile whose name the listing does not give cannot be
    // asked, and dropping it would claim that it does not exist.
    const browsers = JSON.stringify({
      data: { browsers: [{ connected: true }] },
      success: true,
    });
    const output = await statusOf(fakeRunner({ browsers }));

    expect(output).toContain('could not be established');
    expect(output).not.toContain('no Chrome profile is signed in');
  });

  it('reads a listing without a connected profile as a sign-out', async () => {
    // The listing was read and holds no connected profile: that is a proof
    // that no profile is signed in.
    const output = await statusOf(
      fakeRunner({ browsers: JSON.stringify({ data: { browsers: [] }, success: true }) }),
    );

    expect(output).toContain('no Chrome profile is signed in');
    expect(output).not.toContain('could not be established');
  });
});
describe('the setup of the token', () => {
  it('runs the CLI of the toolchain under the account of the agent', async () => {
    // The token belongs to the home of the account of the agent: the CLI
    // that writes it runs as the agent, and the browser of the developer
    // stays on the host.
    //
    // The toolchain lives in the repository, not in `/tmp`: the trust check
    // refuses a directory that anybody may write, and `/tmp` is such a
    // directory.
    const toolchain = await toolchainDir();
    const program = path.join(toolchain, 'chatgpt-use');
    await writeFile(program, '#!/bin/sh\nexit 0\n');
    const host: string[] = [];
    const agent: string[] = [];
    const runner = (calls: string[]): ProcessRunner => ({
      run: async (command, args) => {
        calls.push(`${command} ${args.join(' ')}`);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await createLoginCommand({
        runner: runner(host),
        agentRunner: runner(agent),
        toolchainDirs: [toolchain],
      }).parseAsync(['node', '10x-chat']);
    } finally {
      log.mockRestore();
      await rm(toolchain, { recursive: true, force: true });
    }

    expect(agent).toEqual([`${program} init`]);
    expect(host).toEqual([]);
  });

  it('refuses a CLI that anybody else may replace', async () => {
    // The CLI runs under the account of the agent: a third party. A file
    // that another user may replace is not a boundary, and the login must
    // not run it — the same rule the doctor applies to the same file.
    const toolchain = await toolchainDir();
    await chmod(toolchain, 0o777);
    const program = path.join(toolchain, 'chatgpt-use');
    await writeFile(program, '#!/bin/sh\nexit 0\n');
    const agent: string[] = [];
    const runner: ProcessRunner = {
      run: async (command, args) => {
        agent.push(`${command} ${args.join(' ')}`);
        return { code: 0, stdout: '', stderr: '', timedOut: false };
      },
    };
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(' '));
    });
    let exitCode: number | undefined;
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      exitCode = code ?? 0;
      throw new Error('the login refused to go on');
    }) as never);

    try {
      await createLoginCommand({
        agentRunner: runner,
        toolchainDirs: [toolchain],
      }).parseAsync(['node', '10x-chat']);
    } catch {
      // The login refused to go on: that is what this test looks for.
    } finally {
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
      await rm(toolchain, { recursive: true, force: true });
    }

    expect(exitCode).toBe(1);
    expect(lines.join(' ')).toMatch(/may be replaced/);
    // The CLI is never started: a program that anybody may replace is not
    // run under the account of the agent.
    expect(agent).toEqual([]);
  });
});
