import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentAccountRunner } from '../src/backend/agent-account-runner.js';
import type { CodingAgentBinding, CodingAgentOutcome } from '../src/coding-agent/contract.js';
import {
  createDeepAgentsCodingAgent,
  type DeepAgentGraph,
} from '../src/coding-agent/deepagents.js';

/**
 * The tests of the DeepAgents runtime of the coding agent.
 *
 * The runtime is the production one — the official `deepagents` package
 * drives the loop and the official checkpointer keeps the thread — but the
 * model and the graph are seams: the tests of the adapter need no model and
 * no network.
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

/** A graph that answers with the messages of the turn. */
function aGraph(): DeepAgentGraph {
  return {
    async stream() {
      return (async function* () {
        yield { messages: [{ role: 'user', content: 'the task' }] };
        yield {
          messages: [
            { role: 'user', content: 'the task' },
            { role: 'assistant', content: 'the work is done' },
          ],
        };
      })();
    },
  };
}

describe('the DeepAgents runtime of the coding agent', () => {
  it('runs the turn of the thread and answers with its outcome', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
    });

    const session = await agent.start(aBinding(worktree), 'the task');
    // The thread of the workflow is the workflow: the checkpointer of the
    // threads keeps them apart.
    expect(session.threadId).toBe('issue-59-20260101000000-abcd1234');

    const events: string[] = [];
    const stream = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    let outcome: CodingAgentOutcome | undefined;
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        outcome = step.value;
        break;
      }
      events.push(step.value.kind === 'text' ? step.value.text : step.value.kind);
    }

    expect(events).toContain('the work is done');
    expect(outcome.kind).toBe('completed');
    expect(outcome.submission).toBe('submitted');
    expect(session.outcome('inv-1')?.kind).toBe('completed');
    await agent.close();
  });

  it('answers with a failure instead of throwing when the graph fails', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => ({
        async stream() {
          throw new Error('the model is not there');
        },
      }),
    });

    const session = await agent.start(aBinding(worktree), 'the task');
    const stream = session.run({ invocationId: 'inv-2', prompt: 'the task' });
    const outcome = await stream.next();

    // The failure of a turn is its outcome: it did not throw at the model.
    expect(outcome.done).toBe(true);
    expect(outcome.value?.kind).toBe('failed');
    expect(outcome.value?.message).toContain('the model is not there');
    await agent.close();
  });

  it('refuses a thread that is not the thread of the workflow', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
    });

    await expect(agent.resume('another-thread', aBinding(worktree))).rejects.toThrow(
      /is not the thread of the workflow/,
    );
    await agent.close();
  });
});
