import { readFile, writeFile } from 'node:fs/promises';
import { AIMessage } from '@langchain/core/messages';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import { createAgentAccountScopes } from '../../src/backend/agent-account-scopes.js';
import type {
  CodingAgent,
  CodingAgentSession,
  CodingAgentTurn,
} from '../../src/coding-agent/contract.js';
import {
  createDeepAgentsCodingAgent,
  DEEPAGENTS_RUNTIME,
} from '../../src/coding-agent/deepagents.js';
import { createWorkflowContext, resumeWorkflow } from '../../src/workflow/orchestrator.js';
import { ScriptedModel } from './scripted-model.js';

/**
 * The coordinator of a run of the agent — the CLI of the workflow, as a
 * process of its own.
 *
 * The lifecycle of a run has to survive the death of the CLI: the scope of a
 * run belongs to the launcher, and after the CLI is gone the launcher is the
 * only thing that can stop the tree of the agent. This file IS that CLI: it
 * runs the PRODUCTION workflow — the runtime of DeepAgents, the sandbox, the
 * launcher, the checkpointer of SQLite and the workflow itself — and it waits
 * until the scenario kills it.
 *
 * The scenario spawns this file twice:
 *
 * - in the mode `run` it starts the turn of the workflow and works while the
 *   model runs a command that never ends. The scope of the run is published
 *   by the launcher and handed over to the workflow, and the workflow writes
 *   it down in the ledger of its operations — this file never writes a scope
 *   itself, and the scenario never writes one either;
 * - in the mode `resume` it opens the same workflow of the same store and
 *   recovers it: the scope of the dead run is found in the ledger and
 *   stopped, and the agent of the retry starts ONLY when the recovery has
 *   nothing left to doubt — a turn whose command nobody can account for is
 *   not asked again, and the model is never called for it.
 *
 * It runs on Node: the checkpointer of the threads is over SQLite, and
 * SQLite is a native module that Bun cannot load.
 */

/** What the coordinator is told to do. */
interface CoordinatorConfig {
  /** `run` — start the turn; `resume` — recover the workflow. */
  mode: 'run' | 'resume';
  /** The home of the workflows — the store of the records. */
  home: string;
  /** The launcher of the account — the absolute path of it. */
  launcher: string;
  /** The checkout of the user — the repository that owns the worktree. */
  checkout: string;
  /** The worktree of the workflow — the only tree the agent may work in. */
  worktree: string;
  /** The directory of the checkpoints of the runtime. */
  checkpoints: string;
  /** The id of the workflow. */
  workflow: string;
  /** The repository of the Issue. */
  repository: string;
  /** The commit the work of the workflow started at. */
  baseSha: string;
  /** The branch of the worktree of the workflow. */
  branch: string;
  /** The scope of the dead run — the mode `resume` asks the launcher about it. */
  scope?: string;
  /**
   * Die in the handoff of the scope — the window between the scope of the
   * run and its durable record.
   *
   * The value is the file where the id of the scope is written before the
   * death: the scenario reads it there, and the launcher is asked about that
   * scope. The presence of the file is the signal that the coordinator dies
   * in the handoff.
   */
  crashOnScope?: string;
  /** The file of the report of the coordinator. */
  report: string;
}

/** What the coordinator tells the scenario. */
interface CoordinatorReport {
  /** The state of the workflow after the coordinator was done. */
  state?: string;
  /** The reason the workflow is blocked, when it is. */
  blocked?: string;
  /** The state of the scope of the dead run at the moment of every call. */
  observed: string[];
  /** The number of the calls of the model. */
  calls: number;
  /** The reason why the coordinator could not do its work. */
  error?: string;
}

const configPath = process.env.TEN_X_CHAT_COORDINATOR_CONFIG ?? '';
const config = JSON.parse(await readFile(configPath, 'utf-8')) as CoordinatorConfig;

// The store of the workflows reads the home of the app at the moment of the
// call: the coordinator of a scenario shares the store of the workflow it
// works on, and the store of the scenario is not the store of the user.
process.env.TEN_X_CHAT_HOME = config.home;

const scopes = createAgentAccountScopes({ command: config.launcher });

/** The states of the scope of the dead run — one per call of the model. */
const observed: string[] = [];

const model = new ScriptedModel(async (call) => {
  if (config.mode === 'run') {
    if (call !== 1) return new AIMessage({ content: 'the work is done' });
    // The command of the model: it never ends, and it leaves nothing behind.
    // The scenario proves the ORDER of the recovery — stop → confirm →
    // inspect → retry — and a residue would stop the retry for a reason that
    // has nothing to do with the order.
    return new AIMessage({
      content: '',
      tool_calls: [
        {
          name: 'execute',
          // The path is absolute: the PATH of the agent is the one of the
          // launcher, and a scenario that depends on the PATH of a machine is
          // a scenario that fails for the wrong reason.
          args: { command: '/bin/sleep 300' },
          id: 'call-of-the-scenario',
        },
      ],
    });
  }
  // The state of the scope of the dead run AT THE MOMENT the model is called:
  // the recovery has to stop it before the agent of the retry starts, and
  // this is the proof of the order. An empty list is the proof of the OTHER
  // order too — the model was never called, so no second agent started.
  observed.push(await scopes.state(config.scope ?? ''));
  return new AIMessage({ content: 'the work is done' });
});

const report: CoordinatorReport = { observed, calls: 0 };

/**
 * The agent of the coordinator — the runtime of the production, wrapped.
 *
 * The wrap is the WINDOW between the side effect and its receipt: the
 * workflow hands its own `onScope` to the runtime, and the wrap sees it at
 * the moment the launcher published the scope of the run. The coordinator
 * dies THERE — before the durable write of the record — and the ledger of
 * the workflow holds no scope: the id of a scope that the launcher holds and
 * that nobody wrote down.
 *
 * The wrap changes nothing else: the runtime of the production, the sandbox,
 * the launcher and the workflow are the ones of the scenario.
 */
function dyingAgent(agent: CodingAgent, scopeFile: string): CodingAgent {
  const session = (inner: CodingAgentSession): CodingAgentSession => ({
    threadId: inner.threadId,
    binding: inner.binding,
    run(turn: CodingAgentTurn) {
      const onScope = turn.onScope;
      if (!onScope) return inner.run(turn);
      return inner.run({
        ...turn,
        onScope: async (scopeId: string) => {
          // The scope of the run is published by the launcher: the id is
          // written down for the scenario, and the coordinator dies before
          // the record of the workflow carries it.
          await writeFile(scopeFile, scopeId, 'utf-8');
          process.kill(process.pid, 'SIGKILL');
          // The kill is the end of the process: the write of the record
          // never happens, and the process waits for it when the signal is
          // late.
          await new Promise<void>(() => {});
        },
      });
    },
    outcome: (invocationId) => inner.outcome(invocationId),
    cancel: (invocationId) => inner.cancel(invocationId),
  });
  return {
    start: async (binding, task) => session(await agent.start(binding, task)),
    resume: async (threadId, binding) => session(await agent.resume(threadId, binding)),
    close: () => agent.close(),
  };
}

try {
  const runner = createAgentAccountRunner({
    command: config.launcher,
    isolation: 'project',
    lifecycle: 'session',
  });
  const runtime = await createDeepAgentsCodingAgent({
    model,
    runner,
    checkpointDir: config.checkpoints,
  });
  const ctx = createWorkflowContext({
    agent: config.crashOnScope ? dyingAgent(runtime, config.crashOnScope) : runtime,
    cwd: config.checkout,
    scopes,
    runtimeVersion: DEEPAGENTS_RUNTIME,
    // The Issue of the scenario: the workflow reads the requirements while
    // the agent works, and the machine of the scenario has no GitHub to read
    // them from. The hash is the one of the record — the requirements did not
    // change under the agent.
    readRequirements: async (issue: number) => ({
      repository: config.repository,
      number: issue,
      url: `https://github.com/${config.repository}/issues/59`,
      title: 'The issue of the workflow',
      body: 'The body of the issue.',
      hash: 'hash-of-the-issue',
      status: 'unchanged',
      observedAt: new Date().toISOString(),
    }),
  });
  const record = await resumeWorkflow(config.workflow, ctx);
  report.state = record.state;
  report.blocked = record.blocked;
  await runtime.close();
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
}

report.calls = model.calls.length;
await writeFile(config.report, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');

// A coordinator that could not do its work says so and leaves: a CLI that
// stays alive after a failure would make the scenario wait for a scope that
// never comes.
if (report.error !== undefined) process.exit(1);

// The coordinator of the mode `run` stays alive until the scenario kills it:
// a CLI that ended by itself would take the scope of the run down with it,
// and the scenario would prove nothing.
if (config.mode === 'run') {
  await new Promise<void>(() => {});
}
