import path from 'node:path';
import chalk from 'chalk';
import { Command } from 'commander';
import { createAgentAccountScopes } from '../backend/agent-account-scopes.js';
import { getBackend, listBackends, providerOfBackend } from '../backend/index.js';
import type { CodingAgent } from '../coding-agent/contract.js';
import { createProductionCodingAgent } from '../coding-agent/production.js';
import { loadConfig } from '../config.js';
import {
  createWorkflowContext,
  removeWorkflowWorktree,
  renderWorkflowReport,
  resumeWorkflow,
  startWorkflow,
  stopWorkflow,
  WorkflowError,
} from '../workflow/orchestrator.js';
import { listWorkflows, loadWorkflow, WorkflowNotFoundError } from '../workflow/store.js';
import type { WorkflowRecord } from '../workflow/types.js';

/**
 * The command of the development workflow.
 *
 * The workflow automates the loop of the Helix playbook: the Issue, an
 * isolated worktree, a coding agent, an independent review, the findings back
 * to the agent — until the review approves the change or the workflow blocks.
 */

/**
 * Release the runtime of the coding agent. A failure to release it is a
 * warning, not a failure of the workflow: the work of the agent is already
 * on the disk, and a checkpointer that stays open does not undo it.
 */
async function closeCodingAgent(agent: CodingAgent | undefined): Promise<void> {
  if (!agent) return;
  try {
    await agent.close();
  } catch (error) {
    console.error(
      chalk.yellow(
        `Warning: the runtime of the coding agent was not released: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
  }
}

/** A positive integer of the command line — the whole argument, or nothing. */
function positiveInteger(raw: string): number | undefined {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** The backend that reviews the change — the one the review command uses. */
function resolveBackend(name: string | undefined) {
  const backendName = name ?? 'chatgpt-use';
  const available = listBackends().filter((candidate) => !getBackend(candidate).testDouble);
  if (!available.includes(backendName)) {
    throw new WorkflowError(
      `Unknown backend: ${backendName}. Available: ${available.join(', ') || 'none'}`,
    );
  }
  return {
    backend: getBackend(backendName),
    label: providerOfBackend(backendName)
      ? `${backendName} (${providerOfBackend(backendName)})`
      : backendName,
  };
}

/**
 * The backend and the model of a resume.
 *
 * A workflow that was reviewed by one backend is resumed with the same one:
 * the review of the next iteration has to be the review of the same kind, and
 * a backend that is silently another one is a review nobody asked for. The
 * command line still wins — the user may change the model on purpose.
 */
export function resumeBackendOf(
  record: { backendName?: string; backend?: string; model?: string },
  options: { backend?: string; model?: string },
): { backend: string; model?: string } {
  // The backend of the record is the backend the workflow was started with:
  // the name of the backend of the command line is the one it prefers, and the
  // label of the record is the fallback for a record that has no name. A
  // backend of the record that is not available is a refusal and never a
  // silent fallback to another one.
  const name = options.backend ?? record.backendName ?? record.backend ?? 'chatgpt-use';
  const available = listBackends().filter((candidate) => !getBackend(candidate).testDouble);
  if (!available.includes(name)) {
    throw new WorkflowError(
      `The backend ${name} of the workflow is not available. Available: ${available.join(', ') || 'none'}. Name another one with --backend.`,
    );
  }
  const model = options.model ?? record.model;
  return { backend: name, ...(model ? { model } : {}) };
}

/**
 * The options of the start — the translation of the command line.
 *
 * The translation is a function of its own: the command line is the boundary
 * of the workflow, and the numbers that it carries have to reach the workflow
 * unchanged.
 */
export function startOptionsOf(options: {
  issue: number;
  backend: string;
  model?: string;
  maxIterations?: number;
  base?: string;
  wait?: number;
}): {
  issue: number;
  agent?: string;
  backendName: string;
  model?: string;
  maxIterations?: number;
  baseRef?: string;
  waitTimeoutMs?: number;
} {
  return {
    issue: options.issue,
    backendName: options.backend,
    ...(options.model ? { model: options.model } : {}),
    ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
    ...(options.base ? { baseRef: options.base } : {}),
    ...(options.wait !== undefined ? { waitTimeoutMs: options.wait } : {}),
  };
}

/**
 * The exit code of a command that ran a workflow.
 *
 * A workflow that is blocked is not a clean exit: the change was not judged
 * and nobody approved it — the same reason the review of a pull request exits
 * with a failure on a verdict that is not `APPROVE`. A workflow that waits for
 * its agent is not a failure either: it continues with a `resume`, and a
 * workflow that was stopped on purpose is the will of the user.
 */
export function exitCodeOf(state: string): number {
  return state === 'blocked' ? 1 : 0;
}

/** Print the state of a workflow. */
function printState(record: { id: string; state: string; blocked?: string }): void {
  console.log(`${record.id}: ${record.state}`);
  if (record.blocked) console.log(chalk.yellow(record.blocked));
}

/**
 * The workflow that owns a worktree — the record of the workflow that made it.
 *
 * The worktree of a workflow is removed differently: the work of its agent
 * has to be proven over first, and a workflow that cannot be read may be the
 * owner of the worktree — a worktree that nobody can prove is free is not
 * removed.
 */
async function workflowOfWorktree(target: string): Promise<WorkflowRecord | undefined> {
  const ids = await listWorkflows();
  for (const id of ids) {
    let record: WorkflowRecord;
    try {
      record = await loadWorkflow(id);
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) continue;
      throw new WorkflowError(
        `The workflow ${id} cannot be read — the worktree ${target} is not removed: a workflow that cannot be read may be the owner of it.`,
      );
    }
    const owned = record.worktree?.path;
    if (owned && path.resolve(owned) === path.resolve(target)) return record;
  }
  return undefined;
}

export function createWorkflowCommand(): Command {
  const cmd = new Command('workflow').description(
    'Run the development workflow of a GitHub Issue — the coding agent works in an isolated worktree, the review pipeline judges the change',
  );

  cmd
    .command('start')
    .description('Start the workflow of an Issue of the repository of the checkout')
    .requiredOption('--issue <number>', 'The Issue to implement')
    .option('--backend <name>', 'The backend that reviews the change (default: chatgpt-use)')
    .option('--model <name>', 'The model the reviewers use')
    .option('--max-iterations <n>', 'The maximum number of iterations (default: 3)')
    .option(
      '--base <ref>',
      'The ref the worktree is created from (default: the default branch of origin)',
    )
    .option('--wait <ms>', 'How long to wait for the agent before the workflow gives the turn back')
    .action(async (options) => {
      const issue = positiveInteger(options.issue as string);
      if (issue === undefined) {
        console.error(chalk.red(`Invalid --issue value: ${options.issue} (expected a number)`));
        process.exit(1);
      }
      const maxIterations = (() => {
        if (options.maxIterations === undefined) return undefined;
        const value = positiveInteger(options.maxIterations as string);
        if (value === undefined) {
          console.error(
            chalk.red(
              `Invalid --max-iterations value: ${options.maxIterations} (expected a number)`,
            ),
          );
          process.exit(1);
        }
        return value;
      })();
      const wait = (() => {
        if (options.wait === undefined) return undefined;
        const value = positiveInteger(options.wait as string);
        if (value === undefined) {
          console.error(chalk.red(`Invalid --wait value: ${options.wait} (expected a number)`));
          process.exit(1);
        }
        return value;
      })();

      let agent: CodingAgent | undefined;
      let failure: unknown;
      try {
        const { backend, label } = resolveBackend(options.backend as string | undefined);
        const config = await loadConfig();
        const backendProvider = providerOfBackend(
          ((options.backend as string | undefined) ?? 'chatgpt-use') as string,
        );
        const chatgptProject = backendProvider === 'chatgpt' ? config.chatgptProject : undefined;
        const translated = startOptionsOf({
          issue,
          backend: (options.backend as string | undefined) ?? 'chatgpt-use',
          ...(options.model ? { model: options.model as string } : {}),
          ...(maxIterations !== undefined ? { maxIterations } : {}),
          ...(options.base ? { base: options.base as string } : {}),
          ...(wait !== undefined ? { wait } : {}),
        });
        agent = await createProductionCodingAgent();
        const ctx = createWorkflowContext({
          agent,
          backend,
          cwd: process.cwd(),
          scopes: createAgentAccountScopes(),
          backendLabel: label,
          backendName: translated.backendName,
          ...(options.model ? { model: options.model as string } : {}),
          ...(chatgptProject ? { chatgptProject } : {}),
          ...(wait !== undefined ? { waitTimeoutMs: wait } : {}),
        });
        const record = await startWorkflow(
          {
            issue: translated.issue,
            cwd: process.cwd(),
            backend,
            backendLabel: label,
            backendName: translated.backendName,
            ...(translated.agent ? { agent: translated.agent } : {}),
            ...(translated.model ? { model: translated.model } : {}),
            ...(chatgptProject ? { chatgptProject } : {}),
            ...(translated.baseRef ? { baseRef: translated.baseRef } : {}),
            ...(translated.maxIterations !== undefined
              ? { maxIterations: translated.maxIterations }
              : {}),
            ...(translated.waitTimeoutMs !== undefined
              ? { waitTimeoutMs: translated.waitTimeoutMs }
              : {}),
          },
          ctx,
        );
        printState(record);
        if (record.state === 'completed') {
          console.log(chalk.green('The review approved the change.'));
        }
        // A blocked workflow is not a clean exit: the change was not judged.
        process.exitCode = exitCodeOf(record.state);
      } catch (error) {
        failure = error;
      } finally {
        // The runtime of the agent holds the checkpointer of its threads:
        // a workflow that ends must release it.
        await closeCodingAgent(agent);
      }
      if (failure !== undefined) {
        console.error(
          chalk.red(`Error: ${failure instanceof Error ? failure.message : String(failure)}`),
        );
        process.exit(1);
      }
    });

  cmd
    .command('status')
    .description('Show the state of a workflow — it never changes it')
    .argument('<workflow-id>', 'The id of the workflow')
    .action(async (id: string) => {
      try {
        const record = await loadWorkflow(id);
        printState(record);
        console.log(chalk.dim(`Issue: #${record.issue.number} — ${record.issue.title}`));
        console.log(
          chalk.dim(`Iterations: ${record.iterations.length} of ${record.maxIterations}`),
        );
        if (record.worktree) {
          console.log(chalk.dim(`Worktree: ${record.worktree.path} (${record.worktree.branch})`));
        }
        const review = record.iterations[record.iterations.length - 1]?.review;
        if (review) {
          console.log(chalk.dim(`Review: ${review.verdict} — ${review.verdictReason}`));
        }
      } catch (error) {
        console.error(
          chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`),
        );
        process.exit(1);
      }
    });

  cmd
    .command('resume')
    .description('Continue a workflow that was interrupted')
    .argument('<workflow-id>', 'The id of the workflow')
    .option('--backend <name>', 'The backend that reviews the change (default: chatgpt-use)')
    .option('--model <name>', 'The model the reviewers use')
    .option('--wait <ms>', 'How long to wait for the agent before the workflow gives the turn back')
    .option(
      '--new-review',
      'Allow a new review of the change — the review that may have reached the backend is not asked again without it',
    )
    .action(async (id: string, options) => {
      let agent: CodingAgent | undefined;
      let failure: unknown;
      try {
        // The record is read before the backend is resolved: a workflow is
        // resumed with the backend and the model it was started with.
        const stored = await loadWorkflow(id);
        const chosen = resumeBackendOf(stored, {
          ...(options.backend ? { backend: options.backend as string } : {}),
          ...(options.model ? { model: options.model as string } : {}),
        });
        const { backend, label } = resolveBackend(chosen.backend);
        const wait = (() => {
          if (options.wait === undefined) return undefined;
          const value = positiveInteger(options.wait as string);
          if (value === undefined) {
            console.error(chalk.red(`Invalid --wait value: ${options.wait} (expected a number)`));
            process.exit(1);
          }
          return value;
        })();
        agent = await createProductionCodingAgent();
        const ctx = createWorkflowContext({
          agent,
          backend,
          cwd: process.cwd(),
          scopes: createAgentAccountScopes(),
          backendLabel: label,
          backendName: chosen.backend,
          ...(chosen.model ? { model: chosen.model } : {}),
          ...(stored.chatgptProject ? { chatgptProject: stored.chatgptProject } : {}),
          ...(wait !== undefined ? { waitTimeoutMs: wait } : {}),
          // A review that may have reached the backend is never asked again:
          // the flag is the authorization of a human for a new one.
          ...(options.newReview ? { allowNewReview: true } : {}),
        });
        const record = await resumeWorkflow(id, ctx);
        printState(record);
        // A blocked workflow is not a clean exit: the change was not judged.
        process.exitCode = exitCodeOf(record.state);
      } catch (error) {
        failure = error;
      } finally {
        // The runtime of the agent holds the checkpointer of its threads:
        // a workflow that ends must release it.
        await closeCodingAgent(agent);
      }
      if (failure !== undefined) {
        console.error(
          chalk.red(`Error: ${failure instanceof Error ? failure.message : String(failure)}`),
        );
        process.exit(1);
      }
    });

  cmd
    .command('stop')
    .description('Stop a workflow — the state and the worktree stay for the inspection')
    .argument('<workflow-id>', 'The id of the workflow')
    .action(async (id: string) => {
      try {
        const ctx = createWorkflowContext({
          cwd: process.cwd(),
          // The scopes of the runs of the agent: a stop that happens after
          // the death of the CLI reaches the tree of the agent through them.
          scopes: createAgentAccountScopes(),
        });
        const record = await stopWorkflow(id, ctx);
        printState(record);
        // A stop that ends in a blocked workflow is not a clean exit: the
        // agent that still works in the worktree could not be stopped, and
        // the workflow needs a human.
        process.exitCode = exitCodeOf(record.state);
      } catch (error) {
        console.error(
          chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`),
        );
        process.exit(1);
      }
    });

  cmd
    .command('report')
    .description('Show the report of a workflow')
    .argument('<workflow-id>', 'The id of the workflow')
    .action(async (id: string) => {
      try {
        const record = await loadWorkflow(id);
        console.log(renderWorkflowReport(record));
      } catch (error) {
        console.error(
          chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`),
        );
        process.exit(1);
      }
    });

  const worktree = cmd
    .command('worktree')
    .description('The worktree of a workflow — the workflow never removes it on its own accord');

  worktree
    .command('remove')
    .description(
      'Remove a worktree of the repository by its path — the files the git does not know are kept, a worktree that holds something is left alone, and the worktree of a workflow is removed only when its agent is confirmed stopped',
    )
    .argument('<path>', 'The path of the worktree')
    .action(async (target: string) => {
      try {
        const ctx = createWorkflowContext({
          cwd: process.cwd(),
          // The scopes of the runs of the agent: the worktree of a workflow
          // is removed only when every run of its agent is confirmed
          // stopped.
          scopes: createAgentAccountScopes(),
        });
        // The worktree of a workflow is the worktree of an agent that may
        // still work in it: the work of the agent has to be proven over
        // before the directory goes.
        const owner = await workflowOfWorktree(target);
        if (owner) {
          await removeWorkflowWorktree(owner, target, ctx);
          console.log(`The worktree ${target} was removed.`);
          return;
        }
        // The repository of the worktree is the one of the checkout of the
        // developer, and the one of the worktree itself: the worktree of
        // another repository is not a worktree of it.
        const repoPath =
          (await ctx.git.mainWorktree(target)) || (await ctx.git.root(process.cwd()));
        if (repoPath === '') {
          throw new WorkflowError(
            'The checkout is not a repository — there is no worktree of the git to remove.',
          );
        }
        // The removal of a worktree is the removal of a directory: the
        // command refuses a worktree that holds something the git does not
        // know, and it never removes anything with a force.
        await ctx.worktrees.remove(repoPath, target);
        console.log(`The worktree ${target} was removed.`);
      } catch (error) {
        console.error(
          chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`),
        );
        process.exit(1);
      }
    });

  return cmd;
}
