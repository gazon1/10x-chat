import { diagnoseWorktree } from './launcher-client.js';
import type { ProcessRunner } from './process-runner.js';
import { projectIsolationOf } from './project-context.js';

/**
 * The isolation a run must have.
 *
 * - `project` — a program that an agent controls: the policy of the project
 *   of the run is in force, and the run needs the directory of that project.
 * - `uid-only` — the explicit opt-out of a developer: the account holds and
 *   nothing else does. It is loud.
 * - `maintenance` — a fixed command that no model composes: the login of a
 *   provider, the version of a CLI, the help of a flag, the cancel of a
 *   request of ours. It runs under the account of the agent, but without the
 *   policy of a project: it needs no directory and no approved worktree.
 */
export type IsolationMode = 'project' | 'uid-only' | 'maintenance';

/**
 * The policy of the project of a run, after the preflight.
 *
 * The preflight is the check that a run is allowed to happen at all: it is
 * fail-closed, and a run that cannot have the policy of its project is
 * refused before the program is started.
 */
export interface ProjectPreflight {
  /**
   * The state of the policy of the project: `active` when the launcher
   * applies the manifest of the project, `none` when there is no policy in
   * force (the run is under the account alone).
   */
  state: 'active' | 'none';
  /** Why the state is what it is — the reason is always there. */
  reason: string;
  /** The arguments of the launcher for the policy of the project. */
  args: string[];
  /**
   * The level of the isolation the run really had — never a promise that the
   * policy of the project is in force when it is not.
   */
  level: 'project' | 'uid-only';
}

/**
 * The preflight of a run: the project, its policy and its worktree.
 *
 * It answers one question — may this run happen? — and it refuses the run
 * when the answer is no. The refusal is loud and it names the reason:
 * a run of an agent-controlled program without the policy of its project
 * runs everywhere the account may reach, and a tree that the launcher does
 * not approve is a tree nobody prepared for the account.
 *
 * The state of the project is measured for every run and never cached: a
 * manifest that appears, disappears or is replaced while the runner lives
 * must not decide the next run, and a security decision of an earlier run
 * is not a decision about this one.
 */
export async function preflightProject(options: {
  /** The launcher of the account — the program that applies the policy. */
  program: string;
  /** The runner of the host-side programs. */
  host: ProcessRunner;
  /** The isolation the run must have. */
  isolation: IsolationMode;
  /** The path of the launcher, when it is not the default one. */
  command?: string;
  /** The directory of the run — the project context of the run. */
  cwd?: string;
}): Promise<ProjectPreflight> {
  const { program, host, isolation, cwd } = options;
  const maintenance = isolation === 'maintenance';
  const project = maintenance
    ? {
        state: 'none' as const,
        reason: 'a maintenance command runs without the policy of a project',
      }
    : isolation === 'uid-only'
      ? {
          state: 'none' as const,
          reason: 'the run is UID-only by the explicit choice of the operator',
        }
      : cwd === undefined
        ? { state: 'none' as const, reason: 'the run has no directory' }
        : await projectIsolationOf(program, cwd, host);
  if (isolation === 'project') {
    // The fail-closed mode: the run needs the policy of its project, and
    // every part of it is checked before the program is started.
    if (cwd === undefined) {
      throw new Error(
        'The run has no directory — the policy of a project cannot be in force. ' +
          'The run is refused: a program of an agent runs under the policy of its project.',
      );
    }
    if (project.state !== 'active') {
      throw new Error(
        `The policy of the project is not in force — ${project.reason}. ` +
          `The run is refused: a program of an agent does not run without the policy of its project.`,
      );
    }
    // The worktree of the run has to be one the launcher approves: an
    // agent that cannot reach the tree of the project cannot work in it,
    // and a tree the launcher does not approve is a tree nobody prepared
    // for the account.
    const verdict = await diagnoseWorktree(cwd, {
      ...(options.command ? { command: options.command } : {}),
      runner: host,
    });
    if (!verdict.approved) {
      throw new Error(
        `The worktree ${cwd} is not approved — ${verdict.failures.join('; ')}. ` +
          `The run is refused: the operator approves the worktree with 'agent-account apply ${cwd}'.`,
      );
    }
  }
  // The project of the run, when there is one: the launch of the program
  // and the launch that stops it are the same kind of launch, and a stop
  // that goes outside the policy of the project is a launch outside it.
  const args =
    project.state === 'active' && project.project !== undefined
      ? ['--project', project.project]
      : [];
  return {
    state: project.state === 'active' ? 'active' : 'none',
    reason: project.reason,
    args,
    level: project.state === 'active' ? 'project' : 'uid-only',
  };
}
