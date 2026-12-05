import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * The root of the fixtures of the tests — a directory the trust check of a
 * program accepts.
 *
 * The backend refuses a CLI that another user may replace, and the check
 * walks the chain of the directories of the path: the temporary directory
 * of the machine is world-writable, so a fixture there is refused for a
 * reason that has nothing to do with the scenario. The fixtures live under
 * `build/` instead — in the tree of the repository, where no directory of
 * the chain is writable by another user.
 */
const ROOT = path.join(process.cwd(), 'build');

/** The directories of the fixtures — removed when the test ends. */
const dirs: string[] = [];

/**
 * A directory of a fixture — in the root of the fixtures.
 */
export async function fixtureDir(prefix: string): Promise<string> {
  await mkdir(ROOT, { recursive: true });
  const dir = await mkdtemp(path.join(ROOT, prefix));
  dirs.push(dir);
  return dir;
}

/**
 * A program of the CLI in a directory of the fixtures.
 *
 * The backend opens the program and reads the identity of the file before
 * it runs anything, so a test that injects a fake runner still needs the
 * file to be there: installing the real `chatgpt-use` is not a
 * precondition of a unit test.
 */
export async function fixtureProgram(name = 'chatgpt-use'): Promise<string> {
  const dir = await fixtureDir('ten-x-chat-fixture-cli-');
  const file = path.join(dir, name);
  await writeFile(file, '#!/bin/sh\necho "chatgpt-use 0.1.0"\n');
  return file;
}

/**
 * Remove the directories of the fixtures.
 */
export async function removeFixtureDirs(): Promise<void> {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}
