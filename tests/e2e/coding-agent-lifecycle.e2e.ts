import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import { createAgentAccountScopes } from '../../src/backend/agent-account-scopes.js';
import { probeAgentAccount } from '../../src/backend/launcher-client.js';
import type { CodingAgentOutcome } from '../../src/coding-agent/contract.js';
import {
  createDeepAgentsCodingAgent,
  DEEPAGENTS_RUNTIME,
} from '../../src/coding-agent/deepagents.js';
import {
  createWorkflowContext,
  resumeWorkflow,
  stopWorkflow,
} from '../../src/workflow/orchestrator.js';
import { saveWorkflow } from '../../src/workflow/store.js';
import type { WorkflowRecord } from '../../src/workflow/types.js';

/**
 * The lifecycle of a run of the agent, with the REAL launcher.
 *
 * The pieces of the protocol of a run only work TOGETHER: the runtime of
 * DeepAgents builds the sandbox, the launcher runs the commands of the model
 * under the account of the agent and publishes the scope of the run, the
 * scope is written down WHILE the turn runs, the checkpointer of LangGraph
 * keeps the thread in SQLite, the recovery of an interrupted turn has to find
 * that turn, and a stop has to confirm the end of every scope.
 *
 * A unit test with a fake for every piece proves that every piece works
 * ALONE. This scenario runs the real runtime, the real checkpointer, the
 * real launcher, the real sandbox and the real git of the worktree — with a
 * deterministic model, so that the scenario needs no LLM and no network.
 *
 * It runs on Node and not on Bun: the checkpointer is over SQLite, and
 * SQLite is a native module that Bun cannot load. The machine of the
 * scenarios is the one of the job of the account of the agent: the launcher
 * is installed there, and the policy of the project is applied to it. The
 * suite does not skip itself when the machine cannot provide it: the job
 * wants the guarantee, not the attempt.
 */

/** The launcher of the account, when the machine has one. */
const probe = process.platform === 'linux' ? await probeAgentAccount() : undefined;
const launcher = probe?.installed === true ? probe.path : undefined;

/** Whether the scenarios of the lifecycle are REQUIRED. */
const required = (process.env.TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE_E2E ?? '') === '1';

/**
 * The CHECKOUT of the user of the scenarios — the repository that owns the
 * worktree of the workflow.
 *
 * The workflow of an Issue never works in the checkout of the user: it works
 * in a worktree of it. The two trees are provisioned by the job — the
 * operator authorizes the worktree, because the launcher approves a worktree
 * it has prepared for the account of the agent.
 */
const checkout = (process.env.TEN_X_CHAT_LIFECYCLE_E2E_CHECKOUT ?? '').trim();

/** The WORKTREE of the workflow of the scenarios — a linked worktree of it. */
const worktree = (process.env.TEN_X_CHAT_LIFECYCLE_E2E_WORKTREE ?? '').trim();

/** The runner of the account with the policy of a project — the production one. */
const projectRunner =
  launcher === undefined
    ? undefined
    : createAgentAccountRunner({ command: launcher, isolation: 'project', lifecycle: 'session' });

/** The home of the workflows of the scenarios — the store of the records. */
const home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-lifecycle-'));
process.env.TEN_X_CHAT_HOME = home;

/** The id of the workflow of the scenarios. */
const workflowId = 'issue-59-lifecycle';

/** The repository of the Issue — the remote of the checkout of the user. */
const repository = 'gazon1/10x-chat';

const exec = promisify(execFile);

/** Run git in a checkout and return what it says. */
async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

/**
 * The model of the scenarios — deterministic, and no LLM.
 *
 * The model is the ONLY part of the run that is a fake: the runtime, the
 * checkpointer, the sandbox, the launcher and the git are the real ones. The
 * calls are counted: a second agent that starts beside the first one shows
 * here.
 */
class ScriptedModel extends BaseChatModel {
  /** The messages of every call — the history of the thread is in them. */
  readonly calls: unknown[][] = [];

  constructor(private readonly script: (call: number) => AIMessage | Promise<AIMessage>) {
    super({});
  }

  _llmType(): string {
    return 'scripted';
  }

  bindTools(): this {
    return this;
  }

  async _generate(messages: unknown[]): Promise<{ generations: unknown[] }> {
    this.calls.push(messages);
    const message = await this.script(this.calls.length);
    return {
      generations: [{ text: typeof message.content === 'string' ? message.content : '', message }],
    };
  }
}

/** The text of a message — the history of the thread is read through it. */
function textOf(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  return typeof content === 'string' ? content : JSON.stringify(content);
}

/** The answer of a turn that ended — the words of its outcome. */
function wordsOf(outcome: CodingAgentOutcome): string {
  return `${outcome.kind}${outcome.message === undefined ? '' : `: ${outcome.message}`}`;
}

describe.skipIf(!required || process.platform !== 'linux')(
  'the lifecycle of a run of the agent (the real launcher)',
  () => {
    /** The commit the work of the workflow started at. */
    let baseSha = '';
    /** The branch of the worktree of the workflow. */
    let branch = '';
    /** The directory of the checkpoints of the runtime. */
    let checkpointDir = '';
    /** The thread of the workflow — the id of the checkpoint. */
    let threadId = '';
    /** The scope of the interrupted run — the unit of the cleanup. */
    let scopeId = '';
    /** The file the scope was written down to — the proof of the handoff. */
    let scopeFile = '';

    beforeAll(async () => {
      expect(
        projectRunner,
        'the machine has no launcher of the agent account with the policy of a project',
      ).toBeDefined();
      expect(checkout, 'the suite has no checkout of its own').not.toBe('');
      expect(worktree, 'the suite has no worktree of its own').not.toBe('');
      expect(existsSync(worktree), `the worktree ${worktree} is not there`).toBe(true);
      expect(probe?.sessionApi, probe?.problems.join('; ')).toBe(true);
      expect(probe?.hardStop, probe?.problems.join('; ')).toBe(true);

      // The remote of the checkout of the user: the workflow proves the
      // worktree with it, and the repository of the Issue is the remote.
      const remotes = await git(['remote'], checkout);
      if (!remotes.split('\n').includes('origin')) {
        await git(['remote', 'add', 'origin', `https://github.com/${repository}.git`], checkout);
      }

      // The worktree of the workflow is a LINKED worktree of the checkout of
      // the user: the workflow of an Issue never works in the checkout of the
      // user itself, and the git of the repository owns the worktrees.
      baseSha = await git(['rev-parse', 'HEAD'], worktree);
      branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree);
      checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
      scopeFile = path.join(home, 'the-scope-of-the-run.json');
    }, 120_000);

    afterAll(async () => {
      await rm(home, { recursive: true, force: true });
      await rm(checkpointDir, { recursive: true, force: true });
    });

    it('recovers a workflow whose CLI died while the agent was working', async () => {
      // The DANGEROUS case: the CLI of the workflow dies while the agent of
      // the account works, and the tree of the agent is still there. The
      // scope belongs to the launcher, and the launcher is the only thing
      // that can stop it now — the recovery of the workflow has to find the
      // scope, stop it, and only THEN look at the worktree.
      //
      // The CLI is a process of its own (`the-dead-cli.ts`): it runs a
      // command of the agent that never ends, and it is killed — not asked
      // to stop. A scenario that stops the agent itself before the recovery
      // proves nothing: the scope would be over before the workflow looks
      // at it.
      const id = 'issue-59-lifecycle-dead-cli';
      const logFile = path.join(home, 'the-dead-cli.log');
      const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'the-dead-cli.ts');
      const child = spawn('bun', [script], {
        env: {
          ...process.env,
          TEN_X_CHAT_DEAD_CLI_LAUNCHER: launcher as string,
          TEN_X_CHAT_DEAD_CLI_WORKTREE: worktree,
          TEN_X_CHAT_DEAD_CLI_LOG: logFile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      /** What the child said — the reason of a failure of the scenario. */
      let noise = '';
      /** The reason why the child could not be started at all. */
      let spawnFailure: string | undefined;
      /** Whether the child is gone. */
      let gone = false;
      child.on('error', (error: Error) => {
        spawnFailure = error.message;
      });
      child.on('exit', () => {
        gone = true;
      });
      child.stdout?.on('data', (chunk: Buffer) => {
        noise += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        noise += chunk.toString();
      });

      // The scope of the run is published by the launcher BEFORE the command
      // of the agent starts.
      const scopeOfDeadCli = await (async (): Promise<string> => {
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
          if (spawnFailure !== undefined) {
            throw new Error(`the CLI of the workflow could not be started: ${spawnFailure}`);
          }
          if (existsSync(logFile)) {
            const text = await readFile(logFile, 'utf-8');
            const published = text.split('\n').find((line) => line.startsWith('scope '));
            if (published !== undefined) return published.slice('scope '.length).trim();
            const failure = text.split('\n').find((line) => line.startsWith('error '));
            if (failure !== undefined) {
              throw new Error(`the CLI of the workflow failed: ${failure}\n${noise}`);
            }
          }
          if (gone) {
            throw new Error(`the CLI of the workflow is gone and published no scope:\n${noise}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`the CLI of the workflow published no scope:\n${noise}`);
      })();
      expect(scopeOfDeadCli).not.toBe('');

      // The CLI DIES: the signal is not a request, and the process is gone
      // before it can stop anything.
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.on('exit', () => resolve());
      });

      const scopes = createAgentAccountScopes({ command: launcher });

      // The scope of the dead CLI is ALIVE: the tree of the agent is still
      // there, and the launcher is the only thing that can stop it.
      const alive = Date.now() + 30_000;
      let state = await scopes.state(scopeOfDeadCli);
      while (state !== 'running' && Date.now() < alive) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        state = await scopes.state(scopeOfDeadCli);
      }
      expect(state, 'the scope of the dead CLI is not running').toBe('running');

      // The worktree is CLEAN: this scenario proves the order of the
      // recovery (stop → confirm → inspect → retry), and not the residue of
      // a turn — the residue has a scenario of its own.
      const residue = await exec('git', ['status', '--porcelain', '--ignored', '-z'], {
        cwd: worktree,
        maxBuffer: 8 * 1024 * 1024,
      });
      expect(residue.stdout, 'the worktree of the scenario is not clean').toBe('');

      // The record of the workflow whose CLI died: the turn is `started`, and
      // the scope of its run is on the disk.
      const now = new Date().toISOString();
      const record: WorkflowRecord = {
        version: 1,
        id,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${id}-i1`,
          },
        ],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'started',
            scopes: [scopeOfDeadCli],
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      // The agent of the resume — the REAL runtime over the real launcher.
      // Its model counts its calls, and it reads the state of the scope of
      // the dead CLI AT THE MOMENT it is called: that is the proof of the
      // order of the recovery.
      const observed: string[] = [];
      const model = new ScriptedModel(async () => {
        observed.push(await scopes.state(scopeOfDeadCli));
        return new AIMessage({ content: 'the work is done' });
      });
      const runtime = await createDeepAgentsCodingAgent({
        model,
        runner: projectRunner as NonNullable<typeof projectRunner>,
        checkpointDir,
      });
      const ctx = createWorkflowContext({
        agent: runtime,
        cwd: checkout,
        scopes,
        runtimeVersion: DEEPAGENTS_RUNTIME,
        // The Issue of the scenario: the workflow reads the requirements
        // while the agent works, and the scenario has no GitHub to read them
        // from. The version is the one of the record — the requirements did
        // not change under the agent.
        readRequirements: async (issue: number) => ({
          repository,
          number: issue,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          status: 'unchanged',
          observedAt: now,
        }),
      });

      // The recovery goes on: the agent of the retry works, it changes
      // nothing (the model of the scenario answers with words), and the
      // workflow stops there — there is no change to review. The words of the
      // block are the proof that the recovery went THROUGH the gate of the
      // scope: a workflow that could not stop the scope never reaches the
      // agent.
      const resumed = await resumeWorkflow(id, ctx);
      expect(resumed.state).toBe('blocked');
      expect(resumed.blocked ?? '').toMatch(/changed nothing/);
      expect(resumed.blocked ?? '').not.toMatch(/scope/);

      // The second agent started ONLY after the scope of the dead one was
      // confirmed stopped: the launcher said `stopped` at the moment of the
      // call, and it says so now.
      expect(observed.length).toBeGreaterThan(0);
      expect(observed.every((state) => state === 'stopped')).toBe(true);
      expect(model.calls.length).toBe(observed.length);
      expect(await scopes.state(scopeOfDeadCli)).toBe('stopped');

      await runtime.close();
    }, 300_000);

    it('runs a turn in the sandbox and hands the scope of the run over', async () => {
      const model = new ScriptedModel((call) => {
        if (call !== 1) return new AIMessage({ content: 'the work is done' });
        // The command of the model: it leaves a residue that the git ignores
        // and waits, so that the turn is interrupted while it runs.
        return new AIMessage({
          content: '',
          tool_calls: [
            {
              name: 'execute',
              args: {
                // The paths are absolute: the PATH of the agent is the one
                // of the launcher, and a scenario that depends on the PATH
                // of a machine is a scenario that fails for the wrong reason.
                command:
                  '/bin/mkdir -p build && echo residue > build/residue.txt && /bin/sleep 300',
              },
              id: 'call-of-the-scenario',
            },
          ],
        });
      });
      const runtime = await createDeepAgentsCodingAgent({
        model,
        runner: projectRunner as NonNullable<typeof projectRunner>,
        checkpointDir,
      });
      const session = await runtime.start(
        {
          workflowId,
          repository,
          worktree,
          baseCommit: baseSha,
          runtimeVersion: DEEPAGENTS_RUNTIME,
        },
        'the task of the run',
      );
      threadId = session.threadId;

      // The DURABLE handoff of the scope: the runtime waits for the answer
      // of the write — a scope that nobody holds is a tree nobody could stop.
      let arrived: (id: string) => void = () => undefined;
      const scopeArrived = new Promise<string>((resolve) => {
        arrived = resolve;
      });
      const controller = new AbortController();
      const turn = session.run({
        invocationId: `${threadId}-i1`,
        prompt: 'leave the residue of the turn',
        signal: controller.signal,
        onScope: async (id: string): Promise<void> => {
          await writeFile(scopeFile, id, 'utf-8');
          arrived(id);
        },
      });

      // The turn is read in the background: the end of it is the answer of the
      // scenario when the scope never comes.
      const iterator = turn[Symbol.asyncIterator]();
      const ended = (async (): Promise<CodingAgentOutcome> => {
        for (;;) {
          const step = await iterator.next();
          if (step.done) return step.value as CodingAgentOutcome;
        }
      })();

      // The scope of the run is published by the launcher BEFORE the command
      // of the model starts. A turn that ends before it is a turn that never
      // reached the launcher — and the words of its outcome say why.
      const first = await Promise.race([
        scopeArrived.then((id) => ({ scope: id })),
        ended.then((outcome) => ({ outcome })),
      ]);
      if ('outcome' in first) {
        throw new Error(
          `the turn ended before the scope of the run arrived: ${wordsOf(first.outcome)}`,
        );
      }
      scopeId = first.scope;
      expect(scopeId).not.toBe('');
      expect((await readFile(scopeFile, 'utf-8')).trim()).toBe(scopeId);

      // The residue of the turn is on the disk before the turn is cut off:
      // the turn is interrupted WHILE it works, not before it starts.
      const residue = path.join(worktree, 'build', 'residue.txt');
      const deadline = Date.now() + 60_000;
      while (!existsSync(residue) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(existsSync(residue), 'the command of the model did not leave its residue').toBe(true);

      // The interruption: the turn is cut off while its command runs, and
      // the runtime is closed — the checkpointer of the thread is released.
      controller.abort();
      await ended;
      await runtime.close();
    }, 300_000);

    it('reopens the checkpoint of the thread and finds its history', async () => {
      const model = new ScriptedModel(() => new AIMessage({ content: 'the second turn is done' }));
      const runtime = await createDeepAgentsCodingAgent({
        model,
        runner: projectRunner as NonNullable<typeof projectRunner>,
        checkpointDir,
      });
      const session = await runtime.resume(threadId, {
        workflowId,
        repository,
        worktree,
        baseCommit: baseSha,
        runtimeVersion: DEEPAGENTS_RUNTIME,
      });
      const turn = session.run({ invocationId: `${threadId}-i2`, prompt: 'the second task' });
      const iterator = turn[Symbol.asyncIterator]();
      for (;;) {
        const step = await iterator.next();
        if (step.done) break;
      }
      await runtime.close();

      // The model of the second turn saw the messages of the first one: the
      // history of the thread came out of the checkpoint of SQLite, and not
      // out of the memory of the process.
      const seen = (model.calls[0] ?? []).map(textOf).join('\n');
      expect(seen).toContain('leave the residue of the turn');
    }, 300_000);

    it('never starts a second agent before the first one is confirmed stopped', async () => {
      // The record of a workflow whose CLI died while the agent was working:
      // the turn is `started`, and the scope of its run is on the disk.
      const now = new Date().toISOString();
      const record: WorkflowRecord = {
        version: 1,
        id: workflowId,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        threadId,
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${workflowId}-i1`,
          },
        ],
        operations: [
          {
            id: `${workflowId}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'started',
            scopes: [scopeId],
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      // The agent of the resume — the REAL runtime over the real launcher.
      // Its model counts its calls: a second agent shows here.
      const model = new ScriptedModel(() => new AIMessage({ content: 'the work is done' }));
      const runtime = await createDeepAgentsCodingAgent({
        model,
        runner: projectRunner as NonNullable<typeof projectRunner>,
        checkpointDir,
      });
      const scopes = createAgentAccountScopes({ command: launcher });
      const ctx = createWorkflowContext({
        agent: runtime,
        cwd: checkout,
        scopes,
        runtimeVersion: DEEPAGENTS_RUNTIME,
      });

      const resumed = await resumeWorkflow(workflowId, ctx);

      // The workflow is blocked: the residue of the interrupted turn is in
      // the worktree, and it is a file that the git IGNORES — no review reads
      // it, and a retry beside it inherits a state nobody judged.
      expect(resumed.state).toBe('blocked');
      expect(resumed.blocked ?? '').toMatch(/ignores/);

      // The SECOND AGENT DID NOT START: the model of the resume was never
      // called. The workflow reconciled the scope of the interrupted turn
      // first, and the residue of that turn is what stops it.
      expect(model.calls).toHaveLength(0);

      // The scope of the interrupted turn is over: the launcher says so, and
      // the workflow asked it BEFORE it went on.
      expect(await scopes.state(scopeId)).toBe('stopped');

      await runtime.close();
    }, 300_000);

    it('stops a workflow and confirms the stop of every scope', async () => {
      // A second workflow with the same scope: the stop of a workflow that
      // nobody works on reaches the tree of the agent through the scopes.
      const now = new Date().toISOString();
      const id = 'issue-59-lifecycle-stop';
      const record: WorkflowRecord = {
        version: 1,
        id,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        threadId,
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${id}-i1`,
          },
        ],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'started',
            scopes: [scopeId],
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      const scopes = createAgentAccountScopes({ command: launcher });
      const ctx = createWorkflowContext({ cwd: checkout, scopes });

      const stopped = await stopWorkflow(id, ctx);

      // The workflow is cancelled: the stop of the scope was CONFIRMED, and a
      // workflow that cannot confirm it is blocked instead of cancelled.
      expect(stopped.state).toBe('cancelled');
      expect(await scopes.state(scopeId)).toBe('stopped');
    }, 300_000);
  },
);
