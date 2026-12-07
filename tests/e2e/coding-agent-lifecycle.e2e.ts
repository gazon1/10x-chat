import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import { createAgentAccountScopes } from '../../src/backend/agent-account-scopes.js';
import { probeAgentAccount } from '../../src/backend/launcher-client.js';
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
 * is installed there, and the policy of the project of the scenarios is
 * applied to it. The suite does not skip itself when the machine cannot
 * provide it: the job wants the guarantee, not the attempt.
 */

/** The launcher of the account, when the machine has one. */
const probe = process.platform === 'linux' ? await probeAgentAccount() : undefined;
const launcher = probe?.installed === true ? probe.path : undefined;

/** Whether the scenarios of the lifecycle are REQUIRED. */
const required = (process.env.TEN_X_CHAT_AGENT_ACCOUNT_SANDBOX_E2E ?? '') === '1';

/** The PROJECT of the scenarios — the tree the run of the agent works in. */
const project = (process.env.TEN_X_CHAT_SANDBOX_E2E_PROJECT ?? '').trim();

/**
 * The WORKTREE of the scenarios — the checkout the agent works in.
 *
 * It is a LINKED worktree of the project of the scenarios and not the
 * project itself: the workflow of an Issue never works in the checkout of
 * the user, and the scenarios are the workflow of an Issue.
 */
const worktreePath =
  project === '' ? '' : path.join(path.dirname(project), 'worktree-of-the-scenario');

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

/** The repository of the Issue — the remote of the project of the scenarios. */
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

  constructor(private readonly script: (call: number) => AIMessage) {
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
    const message = this.script(this.calls.length);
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

describe.skipIf(!required || process.platform !== 'linux')(
  'the lifecycle of a run of the agent (the real launcher)',
  () => {
    /** The commit the work of the workflow started at. */
    let baseSha = '';
    /** The branch of the worktree of the scenarios. */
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
      expect(project, 'the suite has no project of its own').not.toBe('');
      expect(probe?.sessionApi, probe?.problems.join('; ')).toBe(true);
      expect(probe?.hardStop, probe?.problems.join('; ')).toBe(true);

      // The project of the scenarios is a repository of the developer: the
      // git of the workflow is the REAL one, and it has to have a head and a
      // remote — the workflow proves the worktree with them.
      await git(['remote', 'add', 'origin', `https://github.com/${repository}.git`], project);
      await writeFile(path.join(project, '.gitignore'), 'build/\n', { mode: 0o644 });
      await git(['add', '-A'], project);
      await git(
        [
          '-c',
          'user.name=10x-chat',
          '-c',
          'user.email=10x-chat@example.invalid',
          'commit',
          '-q',
          '-m',
          'the base of the scenarios',
        ],
        project,
      );
      baseSha = await git(['rev-parse', 'HEAD'], project);
      branch = '10x-chat/issue-59-lifecycle';
      await git(['worktree', 'add', '--quiet', '-b', branch, worktreePath, baseSha], project);
      checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
      scopeFile = path.join(home, 'the-scope-of-the-run.json');
    }, 120_000);

    afterAll(async () => {
      await git(['worktree', 'remove', '--force', worktreePath], project).catch(() => undefined);
      await rm(worktreePath, { recursive: true, force: true });
      await rm(home, { recursive: true, force: true });
      await rm(checkpointDir, { recursive: true, force: true });
    });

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
                command: 'mkdir -p build && printf residue > build/residue.txt && sleep 300',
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
          worktree: worktreePath,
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

      // The scope of the run is published by the launcher BEFORE the command
      // of the model starts.
      scopeId = await scopeArrived;
      expect(scopeId).not.toBe('');
      expect((await readFile(scopeFile, 'utf-8')).trim()).toBe(scopeId);

      // The residue of the turn is on the disk before the turn is cut off:
      // the turn is interrupted WHILE it works, not before it starts.
      const residue = path.join(worktreePath, 'build', 'residue.txt');
      const deadline = Date.now() + 60_000;
      while (!existsSync(residue) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(existsSync(residue), 'the command of the model did not leave its residue').toBe(true);

      // The interruption: the turn is cut off while its command runs, and
      // the runtime is closed — the checkpointer of the thread is released.
      controller.abort();
      for await (const _event of turn) {
        // The turn ends: the outcome is the last value of the stream.
      }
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
        worktree: worktreePath,
        baseCommit: baseSha,
        runtimeVersion: DEEPAGENTS_RUNTIME,
      });
      const turn = session.run({ invocationId: `${threadId}-i2`, prompt: 'the second task' });
      for await (const _event of turn) {
        // The turn ends.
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
        worktree: { path: worktreePath, branch, baseRef: branch, baseSha },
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
        cwd: project,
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
        worktree: { path: worktreePath, branch, baseRef: branch, baseSha },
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
      const ctx = createWorkflowContext({ cwd: project, scopes });

      const stopped = await stopWorkflow(id, ctx);

      // The workflow is cancelled: the stop of the scope was CONFIRMED, and a
      // workflow that cannot confirm it is blocked instead of cancelled.
      expect(stopped.state).toBe('cancelled');
      expect(await scopes.state(scopeId)).toBe('stopped');
    }, 300_000);
  },
);
