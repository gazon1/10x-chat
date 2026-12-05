import type { Stats } from 'node:fs';
import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  checkEnded,
  errorMessage,
  lastLine,
  PROBE_TIMEOUT_MS,
  resolveLauncher,
  whyNotEnded,
} from './launcher-client.js';
import { nodeProcessRunner, type ProcessResult, type ProcessRunner } from './process-runner.js';

/**
 * The manifest of a project.
 *
 * The manifest is the configuration of the project: it names what the agent
 * may run, and the launcher of the machine resolves it against its
 * root-owned policy. 10x-chat never writes it and never resolves it — it
 * only tells the launcher which project the run belongs to, when the
 * project has one and the launcher can apply one.
 */
const PROJECT_MANIFEST = '.agent-isolation.yaml';

/**
 * The state of the project isolation of a run.
 *
 * The three states are told apart, because they are three different
 * guarantees:
 *
 * - `none` — the project has no manifest: there is no policy of a project,
 *   and the run is under the account alone;
 * - `unavailable` — the policy of the project is NOT in force: the
 *   manifest could not be read, or the launcher could not apply it. It is
 *   never the same as "there is no project";
 * - `active` — the launcher applies the manifest of the project, and the
 *   agent is limited to what it allows.
 */
export type ProjectIsolationState = 'none' | 'unavailable' | 'active';

/** The state of the project isolation of a run. */
export interface ProjectIsolation {
  /** The state of the isolation of the project. */
  state: ProjectIsolationState;
  /** The project the launcher was told about — the root of the manifest. */
  project?: string;
  /** Why the state is what it is — the reason is always there. */
  reason: string;
}

/**
 * The project of a run: the nearest directory at or above the working
 * directory that holds a manifest.
 *
 * A manifest that is there but cannot be read is a problem, not the absence
 * of a project: the two are told apart, because only the second one means
 * that there is no policy to apply.
 */
async function projectManifestOf(
  cwd: string,
): Promise<{ root?: string; problem?: string; reason: string }> {
  let current: string;
  try {
    current = await realpath(cwd);
  } catch (error) {
    const problem = `the working directory could not be resolved: ${errorMessage(error)}`;
    return { problem, reason: problem };
  }
  for (;;) {
    const manifest = path.join(current, PROJECT_MANIFEST);
    // The manifest is looked at with lstat: a broken link is not an absent
    // manifest, it is a manifest that points at nothing — and a project
    // whose manifest cannot be read is a project whose policy cannot be
    // applied. The difference is a refusal, never a pass.
    let link: Stats | undefined;
    try {
      link = await lstat(manifest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        const problem = `the manifest of the project could not be read: ${errorMessage(error)}`;
        return { root: current, problem, reason: problem };
      }
      // There is no manifest here: the search walks up.
    }
    if (link !== undefined) {
      if (link.isSymbolicLink()) {
        let target: Stats;
        try {
          target = await stat(manifest);
        } catch (error) {
          const problem = `${manifest} is a broken link — the manifest of the project cannot be read: ${errorMessage(error)}`;
          return { root: current, problem, reason: problem };
        }
        if (!target.isFile()) {
          const problem = `${manifest} does not point at a regular file`;
          return { root: current, problem, reason: problem };
        }
        return { root: current, reason: `the project holds a manifest (${PROJECT_MANIFEST})` };
      }
      if (!link.isFile()) {
        const problem = `${manifest} is not a regular file`;
        return { root: current, problem, reason: problem };
      }
      return { root: current, reason: `the project holds a manifest (${PROJECT_MANIFEST})` };
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return { reason: `the project holds no manifest (${PROJECT_MANIFEST})` };
}

/**
 * The state of the project isolation of a run.
 *
 * The capability of the launcher is confirmed by a REAL RUN of it, never by
 * the help of it: a help text names a flag, and only a run shows that the
 * policy of the project is in force behind it.
 */
export async function projectIsolationOf(
  program: string,
  cwd: string | undefined,
  runner: ProcessRunner,
): Promise<ProjectIsolation> {
  if (cwd === undefined) {
    return { state: 'none', reason: 'the run has no directory' };
  }
  const manifest = await projectManifestOf(cwd);
  if (manifest.problem) {
    return { state: 'unavailable', reason: manifest.problem };
  }
  if (manifest.root === undefined) {
    return { state: 'none', reason: manifest.reason };
  }
  let confirmation: ProcessResult;
  try {
    confirmation = await runner.run(
      program,
      ['run', '--project', manifest.root, '--', '/usr/bin/id', '-u'],
      { timeoutMs: PROBE_TIMEOUT_MS, cwd: manifest.root },
    );
  } catch (error) {
    return {
      state: 'unavailable',
      project: manifest.root,
      reason: `the launcher could not be asked about the project: ${errorMessage(error)}`,
    };
  }
  if (checkEnded(confirmation) && confirmation.code === 0) {
    return {
      state: 'active',
      project: manifest.root,
      reason: 'the launcher applies the manifest of the project',
    };
  }
  return {
    state: 'unavailable',
    project: manifest.root,
    reason: `the launcher does not apply the manifest of the project: ${
      lastLine(confirmation.stderr) || lastLine(confirmation.stdout) || whyNotEnded(confirmation)
    }`,
  };
}

/**
 * The state of the project isolation of a run — for the doctor and for the
 * callers that want to know before they ask.
 */
export async function resolveProjectIsolation(
  options: { command?: string; runner?: ProcessRunner; cwd?: string } = {},
): Promise<ProjectIsolation> {
  const runner = options.runner ?? nodeProcessRunner;
  const trust = await resolveLauncher(options.command);
  if (!trust.trusted) {
    return {
      state: 'unavailable',
      reason: `the launcher of the agent account is not usable — ${trust.problems.join('; ')}`,
    };
  }
  return projectIsolationOf(trust.path, options.cwd, runner);
}
