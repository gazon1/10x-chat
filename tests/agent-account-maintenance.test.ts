import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AGENT_ACCOUNT_ENV,
  createAgentAccountRunner,
  maintenanceProcessRunner,
} from '../src/backend/agent-account-runner.js';
import { AGENT_ACCOUNT_BIN_ENV } from '../src/backend/launcher-client.js';
import { createLoginCommand } from '../src/cli/login.js';
import { runDoctor } from '../src/core/doctor.js';

/**
 * The maintenance commands — with the real runner.
 *
 * The fake of the other suites answers whatever it is asked, and a fake
 * that ignores the directory of a run hides the defect these scenarios are
 * about: the policy of a project refuses a run without a directory, and the
 * fixed commands of the operator — the login, the doctor, the version of a
 * CLI — have no directory at all.
 */

/** The launcher of the test — a real program that records its argv. */
let LAUNCHER = '';
/** The file the launcher records its argv in. */
let LOG = '';
/** The directory of the launcher and of the toolchain. */
let DIRECTORY = '';
/** The shared toolchain of the test — the CLIs of the backend. */
let TOOLCHAIN = '';
/** A directory without a manifest — a tree that has no policy. */
let EMPTY = '';
/** The home of the application — the doctor reads the catalog of the reviews. */
let HOME = '';

const previousHome = process.env.TEN_X_CHAT_HOME;
const previousLauncher = process.env[AGENT_ACCOUNT_BIN_ENV];

beforeAll(async () => {
  await mkdir(path.join(process.cwd(), 'build'), { recursive: true });
  DIRECTORY = await mkdtemp(path.join(process.cwd(), 'build', 'maintenance-'));
  LOG = path.join(DIRECTORY, 'argv.log');
  LAUNCHER = path.join(DIRECTORY, 'agent-account');
  // The launcher records the argv of every call and answers with nothing:
  // the scenarios read what the runner handed over to it.
  await writeFile(
    LAUNCHER,
    [
      '#!/bin/sh',
      '{ printf "ARGV"; for a in "$@"; do printf " %s" "$a"; done; printf "\\n"; } >> "' +
        LOG +
        '"',
      'if [ "$1" = session ]; then exit 2; fi',
      'exit 0',
      '',
    ].join('\n'),
  );
  await chmod(LAUNCHER, 0o755);
  TOOLCHAIN = path.join(DIRECTORY, 'toolchain');
  await mkdir(TOOLCHAIN, { recursive: true });
  await writeFile(path.join(TOOLCHAIN, 'chatgpt-use'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  await writeFile(path.join(TOOLCHAIN, 'notebooklm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  EMPTY = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-no-manifest-'));
  HOME = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-home-'));
  process.env.TEN_X_CHAT_HOME = HOME;
});

afterAll(async () => {
  if (previousHome === undefined) delete process.env.TEN_X_CHAT_HOME;
  else process.env.TEN_X_CHAT_HOME = previousHome;
  if (previousLauncher === undefined) delete process.env[AGENT_ACCOUNT_BIN_ENV];
  else process.env[AGENT_ACCOUNT_BIN_ENV] = previousLauncher;
  await rm(DIRECTORY, { recursive: true, force: true });
  await rm(EMPTY, { recursive: true, force: true });
  await rm(HOME, { recursive: true, force: true });
});

beforeEach(async () => {
  // The log of the launcher is the record of one scenario: the calls of a
  // scenario are its own.
  await writeFile(LOG, '');
});

afterEach(() => {
  delete process.env[AGENT_ACCOUNT_ENV];
  delete process.env[AGENT_ACCOUNT_BIN_ENV];
  vi.restoreAllMocks();
});

/** The argv of every call of the launcher — one line per call. */
async function calls(): Promise<string[]> {
  let text = '';
  try {
    text = await readFile(LOG, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((line) => line.startsWith('ARGV '))
    .map((line) => line.slice('ARGV '.length));
}

describe('the runner of the account, with a real launcher', () => {
  it('runs a fixed command without a directory', async () => {
    const runner = createAgentAccountRunner({ command: LAUNCHER, isolation: 'maintenance' });

    const result = await runner.run('/bin/echo', ['hello']);

    expect(result.code).toBe(0);
    // The launch happened: the program was handed over to the launcher, and
    // the launcher was told nothing about a project.
    expect(await calls()).toContain('run -- /bin/echo hello');
    // The policy of a project is not in force, and the run says so.
    expect(result.isolationLevel).toBe('uid-only');
  });

  it('refuses a run without a directory under the policy of a project', async () => {
    // The lifecycle is the explicit one: the launcher of the test has no
    // session API, and the policy of the project is what this scenario is
    // about.
    const runner = createAgentAccountRunner({ command: LAUNCHER, lifecycle: 'group' });

    await expect(runner.run('/bin/echo', ['hello'])).rejects.toThrow(/no directory/);
    // The program was never started.
    expect(await calls()).not.toContain('run -- /bin/echo hello');
  });

  it('names the policy of the project when the run has a directory', async () => {
    const runner = createAgentAccountRunner({ command: LAUNCHER, lifecycle: 'group' });

    // The directory is a tree without a manifest: the refusal is the policy
    // of the project, not the missing directory.
    await expect(runner.run('/bin/echo', ['hello'], { cwd: EMPTY })).rejects.toThrow(
      /policy of the project is not in force/,
    );
  });

  it('refuses a run whose launcher has no session API', async () => {
    // The launcher of the test answers no session verb: the lifecycle of a
    // run cannot be bound to a scope of it, and the group of the processes
    // is not a substitute for one.
    const runner = createAgentAccountRunner({ command: LAUNCHER, isolation: 'uid-only' });

    await expect(runner.run('/bin/echo', ['hello'])).rejects.toThrow(/no session API/);
    // The program was never started.
    expect(await calls()).not.toContain('run -- /bin/echo hello');
  });
});

describe('the login of the provider', () => {
  it('sets the token up under the account of the agent, without a directory', async () => {
    process.env[AGENT_ACCOUNT_BIN_ENV] = LAUNCHER;
    const out: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      out.push(args.map((arg) => String(arg)).join(' '));
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      await createLoginCommand({ toolchainDirs: [TOOLCHAIN] }).parseAsync(['node', '10x-chat']);
    } finally {
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    }

    // The setup of the token went through the launcher, with no directory.
    expect(await calls()).toContain(`run -- ${path.join(TOOLCHAIN, 'chatgpt-use')} init`);
    // The refusal of the policy of a project is not what the login says.
    expect(out.join('\n')).not.toContain('The run has no directory');
  });
});

describe('the doctor of the external CLIs', () => {
  it('asks the CLIs under the account of the agent, without a directory', async () => {
    process.env[AGENT_ACCOUNT_BIN_ENV] = LAUNCHER;

    const report = await runDoctor({
      agentRunner: maintenanceProcessRunner(),
      toolchainDirs: [TOOLCHAIN],
      skipChrome: true,
      cwd: EMPTY,
    });

    // The version of the CLI of the backend was asked through the launcher.
    expect(await calls()).toContain(`run -- ${path.join(TOOLCHAIN, 'chatgpt-use')} --version`);
    // No check says that the run has no directory: the fixed commands of the
    // doctor have none.
    const details = report.checks.map((check) => check.detail).join('\n');
    expect(details).not.toContain('The run has no directory');
  });
});
