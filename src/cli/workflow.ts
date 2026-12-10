import chalk from 'chalk';
import { Command } from 'commander';
import { createAgentAccountScopes } from '../backend/agent-account-scopes.js';
import { getBackend, listBackends, providerOfBackend } from '../backend/index.js';
import type { CodingAgent } from '../coding-agent/contract.js';
import { createProductionCodingAgent } from '../coding-agent/production.js';
import { DEEPAGENTS_RUNTIME } from '../coding-agent/runtime-version.js';
import { loadConfig } from '../config.js';
import {
  createWorkflowContext,
  removeWorktree,
  renderWorkflowReport,
  resumeWorkflow,
  startWorkflow,
  stopWorkflow,
  WorkflowError,
} from '../workflow/orchestrator.js';
import {
  loadWorkflow,
  readEventCount,
  readEvents,
  readEventsSince,
  WorkflowNotFoundError,
} from '../workflow/store.js';
import { isTerminal } from '../workflow/transitions.js';
import { DEFAULT_AGENT, type WorkflowRecord } from '../workflow/types.js';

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
 * The old names of the agent — the dispatchers of Orca.
 *
 * The option `--agent` named the agent of Orca, and the workflow of the Issue
 * runs one runtime now. The old names are kept as aliases of it, so that the
 * scripts that pass one keep working, and any other name is refused with the
 * name of the runtime that is there.
 */
const LEGACY_AGENT_NAMES = new Set(['codex']);

/** How often a follow reads the history of a workflow again. */
const FOLLOW_POLL_MS = 500;

/**
 * How long a follow keeps polling after the count says that the history is
 * complete.
 *
 * The record and the event of a state are two writes: the count is complete
 * while the event of a terminal state may still be on its way. One poll of
 * grace covers the window, without waiting for ever on a stored count.
 */
const END_GRACE_MS = 1_000;

/**
 * The agent of the command line — the option is old and it is kept.
 *
 * The option is not removed: a script that names an agent must say what it
 * wants, and the answer is either the runtime that is there or a refusal that
 * names it. An arbitrary value is never taken silently — the workflow of the
 * Issue runs one agent, and a name that is not it is a mistake of the script.
 */
export function agentOptionOf(value: string | undefined): {
  agent?: string;
  /** The old name that was given, when the name is an alias of the runtime. */
  legacy?: string;
} {
  if (value === undefined) return {};
  const name = value.trim();
  if (name === '') {
    throw new WorkflowError('The --agent option is empty — the name of the agent is missing.');
  }
  if (name === DEFAULT_AGENT) return { agent: DEFAULT_AGENT };
  if (LEGACY_AGENT_NAMES.has(name)) return { agent: DEFAULT_AGENT, legacy: name };
  throw new WorkflowError(
    `The agent '${value}' is gone — the workflow of the Issue runs the ${DEFAULT_AGENT} runtime. Pass --agent ${DEFAULT_AGENT} or drop the option.`,
  );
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
  agent?: string;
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
    ...(options.agent ? { agent: options.agent } : {}),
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
 * One line of the history of a workflow.
 *
 * The text is the human one, the JSON is the same event the store holds: a
 * script reads the history without parsing the formatting of a terminal.
 */
function formatEvent(event: { at: string; state: string; detail: string }, json: boolean): string {
  if (json) return JSON.stringify(event);
  return `${chalk.dim(event.at)} ${chalk.bold(event.state)} ${event.detail}`;
}

/**
 * Wait for a while, or until the wait is aborted.
 *
 * The wait of the follow is the wait of a stream that has no event yet: it is
 * ended at once when the consumer goes away, so that the read of the history
 * does not outlive the process that asked for it.
 */
function waitFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    // The timer is what keeps the command going: it is NOT unref'd. An
    // unref'd timer lets the process exit between two polls when nothing else
    // holds the event loop, and a follow would end before it read again.
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Follow the history of a workflow until it is over.
 *
 * The history is read by its byte offset: only the new lines are parsed, and a
 * line that has no newline yet is left for the next read, so an event is never
 * printed twice and never cut.
 *
 * The count of the history is written after every event by `appendEvent()`,
 * so a terminal record is followed until the count says that every event is on
 * the disk. A count that cannot be read (an older store) falls back to two
 * quiet polls after the terminal state, once something was printed. And the
 * record and the event of it are two writes: when the count is reached but the
 * record just turned terminal, one more poll is made before the end
 * (`END_GRACE_MS`), so an event written right after the record is not missed.
 */
export async function followEvents(
  id: string,
  options: { json: boolean; signal?: AbortSignal; pollMs?: number; endGraceMs?: number },
): Promise<void> {
  const pollMs = options.pollMs ?? FOLLOW_POLL_MS;
  const endGraceMs = options.endGraceMs ?? END_GRACE_MS;
  let offset = 0;
  let seen = 0;
  // The polls that saw a terminal state and no new event (the fallback), and
  // whether the end was already within reach once.
  let settled = 0;
  let graceUntil = 0;
  for (;;) {
    const read = await readEventsSince(id, offset);
    offset = read.offset;
    for (const event of read.events) console.log(formatEvent(event, options.json));
    seen += read.events.length;
    if (options.signal?.aborted) return;
    let record: WorkflowRecord;
    try {
      record = await loadWorkflow(id);
    } catch (error) {
      // A workflow that is gone ends the follow. Any other read failure is an
      // error of the store and is reported, never taken for the end.
      if (error instanceof WorkflowNotFoundError) return;
      throw error;
    }
    if (isTerminal(record.state)) {
      const count = await readEventCount(id);
      // The history is complete when the count covers it (or, for an older
      // store without a count, after two quiet polls once something printed).
      const complete = count > 0 ? seen >= count : seen > 0 && settled >= 2;
      if (complete) {
        if (graceUntil === 0) {
          graceUntil = Date.now() + endGraceMs;
        } else if (Date.now() >= graceUntil) {
          return;
        }
      } else {
        graceUntil = 0;
      }
      settled = read.events.length > 0 ? 0 : settled + 1;
    } else {
      settled = 0;
      graceUntil = 0;
    }
    await waitFor(pollMs, options.signal);
  }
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
      '--agent <id>',
      `The agent that implements the change (deprecated: the workflow runs the ${DEFAULT_AGENT} runtime — the old names are aliases of it)`,
    )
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
        // The name of the agent is old: the workflow runs one runtime, and the
        // old names are aliases of it. A name that is neither is refused with
        // the name of the runtime that is there.
        const agentOption = agentOptionOf(options.agent as string | undefined);
        if (agentOption.legacy) {
          console.warn(
            chalk.yellow(
              `The agent '${agentOption.legacy}' is gone — the workflow of the Issue runs the ${DEFAULT_AGENT} runtime.`,
            ),
          );
        }
        const { backend, label } = resolveBackend(options.backend as string | undefined);
        const config = await loadConfig();
        const backendProvider = providerOfBackend(
          ((options.backend as string | undefined) ?? 'chatgpt-use') as string,
        );
        const chatgptProject = backendProvider === 'chatgpt' ? config.chatgptProject : undefined;
        const translated = startOptionsOf({
          issue,
          backend: (options.backend as string | undefined) ?? 'chatgpt-use',
          ...(agentOption.agent ? { agent: agentOption.agent } : {}),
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
          // The version of the runtime is a part of the bindings of the
          // thread: a resume with another version of the runtime is refused.
          runtimeVersion: DEEPAGENTS_RUNTIME,
          ...(options.model ? { model: options.model as string } : {}),
          ...(chatgptProject ? { chatgptProject } : {}),
          ...(wait !== undefined ? { waitTimeoutMs: wait } : {}),
        });
        const record = await startWorkflow(
          {
            issue: translated.issue,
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
    .option(
      '--new-thread',
      'Allow a new thread of the agent when the record names none but its ledger holds a turn — the history of the work is lost',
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
          // The version of the runtime is a part of the bindings of the
          // thread: a resume with another version of the runtime is refused.
          runtimeVersion: DEEPAGENTS_RUNTIME,
          ...(chosen.model ? { model: chosen.model } : {}),
          ...(stored.chatgptProject ? { chatgptProject: stored.chatgptProject } : {}),
          ...(wait !== undefined ? { waitTimeoutMs: wait } : {}),
          // A review that may have reached the backend is never asked again:
          // the flag is the authorization of a human for a new one.
          ...(options.newReview ? { allowNewReview: true } : {}),
          // A thread that is not on the record but whose turn may have run is
          // never silently another thread: the flag is the wish of a human.
          ...(options.newThread ? { allowNewThread: true } : {}),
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
        if (record.state === 'stopping') {
          // The stop did not finish: another process works on the workflow
          // and the agent may still be running. The state is not a success,
          // and the exit code says that a human has to look.
          console.log(
            chalk.yellow(
              'The stop is not finished yet — the process that works on the workflow stops the agent. Run `resume` to finish it, or `stop` again.',
            ),
          );
          process.exitCode = 2;
        }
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

  cmd
    .command('logs')
    .description('Show the history of a workflow — the events of the run, in order')
    .argument('<workflow-id>', 'The id of the workflow')
    .option('-f, --follow', 'Keep printing the events until the workflow is over')
    .option('--json', 'Print every event as the JSON line the store holds')
    .action(async (id: string, options) => {
      const controller = new AbortController();
      let interrupted = false;
      const interrupt = (): void => {
        interrupted = true;
        controller.abort();
      };
      try {
        // The history is read first: a workflow that is not there is an error,
        // and the follow of it is not started.
        await loadWorkflow(id);
        if (!options.follow) {
          for (const event of await readEvents(id)) {
            console.log(formatEvent(event, options.json === true));
          }
          return;
        }
        process.once('SIGINT', interrupt);
        await followEvents(id, { json: options.json === true, signal: controller.signal });
        // A follow that a Ctrl+C ended is a manual cancellation: the shell and
        // the scripts tell it apart from a follow that ended by itself.
        if (interrupted) process.exitCode = 130;
      } catch (error) {
        console.error(
          chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`),
        );
        process.exit(1);
      } finally {
        process.removeListener('SIGINT', interrupt);
      }
    });

  // The controls the pinned runtime does not offer are named, not emulated: a
  // command that does nothing would look like one that worked.
  for (const [name, why] of [
    [
      'steer',
      'the pinned runtime has no safe, documented way to send a message into a running turn',
    ],
    [
      'pause',
      'the workflow has no pause — a turn runs to its end, and `stop` is the way to end the workflow',
    ],
  ] as const) {
    cmd
      .command(name)
      .description(`Unsupported: ${why}`)
      .argument('<workflow-id>', 'The id of the workflow')
      .allowUnknownOption()
      .allowExcessArguments()
      .action(() => {
        console.error(chalk.red(`The '${name}' control is not supported: ${why}.`));
        process.exit(1);
      });
  }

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
        // The removal is the use case of the workflow: the owner of the
        // worktree is found there, the record of the owner is read again
        // under its lock, and the runs of its agent are confirmed stopped
        // before the directory goes.
        await removeWorktree(target, ctx);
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
