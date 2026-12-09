import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import type { AgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import type {
  CodingAgentBinding,
  CodingAgentOutcome,
  CodingAgentSession,
  CodingAgentTurn,
} from '../../src/coding-agent/contract.js';
import { createDeepAgentsCodingAgent } from '../../src/coding-agent/deepagents.js';

/**
 * The runtime of the coding agent, with the REAL checkpointer and the REAL
 * graph.
 *
 * The suite runs on Node and not on Bun: the checkpointer of LangGraph is
 * over SQLite, and SQLite is a native module that Bun cannot load. The
 * ordinary suite runs on Bun, so the real path of the thread of a workflow is
 * checked here — on the runtime the CLI of the user runs on.
 *
 * What is real here: the checkpointer of the thread (the official SQLite
 * saver), the graph of DeepAgents (the official package), the loop of the
 * agent and the durable handoff of the scopes. What is a seam: the model (a
 * scripted one — no network, no key) and the sandbox (a fake one — the
 * launcher of the account of the agent is checked in the job of the account,
 * where it is installed).
 */

/** A runner of the account of the agent that runs nothing. */
const aRunner: AgentAccountRunner = {
  isolation: 'project',
  lifecycle: 'session',
  async run() {
    return { code: 0, stdout: '', stderr: '', timedOut: false };
  },
};

/** The bindings of a run — they do not change while it lasts. */
function aBinding(worktree: string): CodingAgentBinding {
  return {
    workflowId: 'issue-59-20260101000000-abcd1234',
    repository: 'gazon1/10x-chat',
    worktree,
    baseCommit: 'base-sha',
    runtimeVersion: 'deepagents',
  };
}

/** The answer of the model — a command of the sandbox, or the end of the turn. */
type Answer =
  | { readonly kind: 'command'; readonly command: string }
  | { readonly kind: 'done'; readonly text: string };

/**
 * The model of the scenarios — it asks for the commands of its script.
 *
 * It is a real chat model of LangChain: the graph of DeepAgents binds the
 * tools of the sandbox to it, and the turn of the agent is a real turn of the
 * real graph.
 */
class ScriptedModel extends BaseChatModel {
  /** The answers of the model — one per call. */
  private readonly script: Answer[];
  /** The messages every call of the model has seen. */
  readonly seen: unknown[][] = [];

  constructor(script: Answer[]) {
    super({});
    this.script = script;
  }

  _llmType(): string {
    return 'scripted';
  }

  /** The tools of the graph are bound to the model — the script knows them. */
  bindTools(): this {
    return this;
  }

  async _generate(messages: unknown[]): Promise<{ generations: unknown[] }> {
    this.seen.push(messages);
    const answer = this.script.shift();
    if (answer === undefined || answer.kind === 'done') {
      const text = answer?.text ?? 'the work is done';
      return { generations: [{ text, message: new AIMessage({ content: text }) }] };
    }
    const message = new AIMessage({
      content: '',
      tool_calls: [{ name: 'execute', args: { command: answer.command }, id: 'call-1' }],
    });
    return { generations: [{ text: '', message }] };
  }
}

/**
 * The sandbox of the scenarios — it publishes a scope and runs the command.
 *
 * The scope is published BEFORE the answer of the run is used, exactly as the
 * launcher of the account does it: the workflow writes the scope down, and
 * the answer of the handover is the proof that it is on the disk.
 */
function aSandbox(
  scopeId: string,
  commands: string[],
): (input: { onScope: (id: string) => void | Promise<void> }) => unknown {
  // The sandbox is the object of the turn: the factory receives the handoff
  // of the scope and publishes it when the command of the model runs.
  return (input) => ({
    id: 'scripted-sandbox',
    async execute(command: string) {
      commands.push(command);
      await input.onScope(scopeId);
      return { output: `the output of ${command}\n`, exitCode: 0, truncated: false };
    },
    async uploadFiles() {
      return [];
    },
    async downloadFiles() {
      return [];
    },
  });
}

/** Run a turn of a thread to its end and answer with its outcome. */
async function runTurn(
  session: CodingAgentSession,
  turn: CodingAgentTurn,
): Promise<CodingAgentOutcome> {
  const stream = session.run(turn);
  for (;;) {
    const step = await stream.next();
    if (step.done) return step.value;
  }
}

describe('the runtime of the coding agent (the real checkpointer, Node)', () => {
  it('keeps the thread of the workflow in the real SQLite checkpointer', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const commands: string[] = [];
    const model = new ScriptedModel([
      { kind: 'command', command: '/bin/echo hello' },
      { kind: 'done', text: 'the work is done' },
    ]);
    const agent = await createDeepAgentsCodingAgent({
      model,
      runner: aRunner,
      checkpointDir,
      createSandbox: aSandbox('scope-of-the-run', commands),
    });

    const session = await agent.start(aBinding(worktree), 'the task');
    // The scope of the run is written down before the answer of the run is
    // used: the file is the proof that the scope is durable.
    const scopeFile = path.join(checkpointDir, 'the-scope-of-the-run.json');
    const outcome = await runTurn(session, {
      invocationId: 'inv-1',
      prompt: 'the task',
      onScope: async (id) => {
        await writeFile(scopeFile, id, 'utf-8');
      },
    });

    expect(outcome.kind).toBe('completed');
    expect(outcome.scopes).toEqual(['scope-of-the-run']);
    // The command of the model really ran in the sandbox of the turn.
    expect(commands).toEqual(['/bin/echo hello']);
    // The scope is on the disk before the turn ends.
    expect(await readFile(scopeFile, 'utf-8')).toBe('scope-of-the-run');
    // The database of the thread is a real file of SQLite.
    const database = path.join(checkpointDir, `${session.threadId}.sqlite`);
    expect((await stat(database)).isFile()).toBe(true);
    await agent.close();

    // A new runtime opens the same thread: the history of the turn is there,
    // and the checkpointer that was released can be opened again.
    const second = new ScriptedModel([{ kind: 'done', text: 'the second turn is done' }]);
    const reopened = await createDeepAgentsCodingAgent({
      model: second,
      runner: aRunner,
      checkpointDir,
      createSandbox: aSandbox('scope-of-the-second-run', []),
    });
    const thread = await reopened.resume(session.threadId, aBinding(worktree));
    const secondOutcome = await runTurn(thread, {
      invocationId: 'inv-2',
      prompt: 'the second task',
    });

    expect(secondOutcome.kind).toBe('completed');
    // The model of the second turn saw the messages of the first one: the
    // thread of the workflow is really in the checkpointer.
    expect(second.seen[0]?.length ?? 0).toBeGreaterThan(1);
    await reopened.close();
  });

  it('does not go on with a scope that the workflow could not write down', async () => {
    // The durable write of the scope fails: the turn does not go on, and the
    // work of the agent is `unknown` — nobody can say whether the tree of the
    // agent is still there.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const commands: string[] = [];
    const model = new ScriptedModel([
      { kind: 'command', command: '/bin/echo hello' },
      { kind: 'command', command: '/bin/echo again' },
      { kind: 'done', text: 'the work is done' },
    ]);
    const agent = await createDeepAgentsCodingAgent({
      model,
      runner: aRunner,
      checkpointDir,
      createSandbox: aSandbox('scope-of-the-run', commands),
    });

    const session = await agent.start(aBinding(worktree), 'the task');
    const outcome = await runTurn(session, {
      invocationId: 'inv-3',
      prompt: 'the task',
      onScope: async () => {
        throw new Error('the disk of the workflow is full');
      },
    });

    expect(outcome.kind).toBe('unknown');
    expect(outcome.message).toMatch(/could not be written down/);
    // The turn did not go on: the command that follows the failed handover
    // never ran.
    expect(commands).toEqual(['/bin/echo hello']);
    await agent.close();
  });

  it('refuses a thread that is bound to another worktree', async () => {
    // The bindings of a thread are immutable: the refusal happens before the
    // graph is made, and the thread of the workflow is never moved.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const other = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: new ScriptedModel([]),
      runner: aRunner,
      checkpointDir,
      createSandbox: aSandbox('scope-of-the-run', []),
    });

    const session = await agent.start(aBinding(worktree), 'the task');
    await expect(agent.resume(session.threadId, aBinding(other))).rejects.toThrow(
      /bound to worktree/,
    );
    await agent.close();
  });

  it('refuses a thread whose binding was lost and whose real checkpoint is there', async () => {
    // The binding of a thread says which worktree it belongs to, and the
    // checkpoint of the thread is the history of the work of the agent. A
    // binding that is lost and a checkpoint that is there is a thread whose
    // worktree cannot be proven: it is not rebound, and the history of the
    // agent does not travel into another worktree.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const model = new ScriptedModel([{ kind: 'done', text: 'the work is done' }]);
    const agent = await createDeepAgentsCodingAgent({
      model,
      runner: aRunner,
      checkpointDir,
      createSandbox: aSandbox('scope-of-the-run', []),
    });

    const session = await agent.start(aBinding(worktree), 'the task');
    await runTurn(session, { invocationId: 'inv-4', prompt: 'the task' });
    // The real checkpoint of the thread is on the disk, and the binding of
    // it was lost.
    expect((await stat(path.join(checkpointDir, `${session.threadId}.sqlite`))).isFile()).toBe(
      true,
    );
    await rm(path.join(checkpointDir, `${session.threadId}.binding.json`));
    await agent.close();

    const reopened = await createDeepAgentsCodingAgent({
      model: new ScriptedModel([]),
      runner: aRunner,
      checkpointDir,
      createSandbox: aSandbox('scope-of-the-second-run', []),
    });

    await expect(reopened.resume(session.threadId, aBinding(worktree))).rejects.toThrow(
      /cannot be proven/,
    );
    await reopened.close();
  });
});
