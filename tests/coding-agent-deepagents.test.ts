import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AgentAccountRunner } from '../src/backend/agent-account-runner.js';
import type { CodingAgentBinding, CodingAgentOutcome } from '../src/coding-agent/contract.js';
import {
  createDeepAgentsCodingAgent,
  type DeepAgentGraph,
  releaseSaver,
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

  it('refuses a thread that was bound to another worktree', async () => {
    // The bindings of a thread are immutable: a resume that opens a thread
    // of another worktree is a mistake, not a new thread.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
    });
    const binding = aBinding(worktree);
    await agent.start(binding, 'the task');

    // The same bindings are fine.
    await expect(agent.resume(binding.workflowId, binding)).resolves.toBeDefined();

    // Every other binding is refused.
    const other = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    await expect(agent.resume(binding.workflowId, { ...binding, worktree: other })).rejects.toThrow(
      /bound to worktree/,
    );
    await expect(
      agent.resume(binding.workflowId, { ...binding, repository: 'another/one' }),
    ).rejects.toThrow(/bound to repository/);
    await expect(
      agent.resume(binding.workflowId, { ...binding, baseCommit: 'another-commit' }),
    ).rejects.toThrow(/bound to baseCommit/);
    await expect(
      agent.resume(binding.workflowId, { ...binding, runtimeVersion: 'another-runtime' }),
    ).rejects.toThrow(/bound to runtimeVersion/);
    await agent.close();
  });

  it('keeps the binding of the thread on the disk', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const binding = aBinding(worktree);
    {
      const agent = await createDeepAgentsCodingAgent({
        model: {} as never,
        runner: aRunner,
        checkpointDir,
        createSaver: () => ({}),
        createGraph: () => aGraph(),
      });
      await agent.start(binding, 'the task');
      await agent.close();
    }

    // The thread is opened again — the process died and came back.
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
    });
    await expect(agent.resume(binding.workflowId, binding)).resolves.toBeDefined();
    await expect(
      agent.resume(binding.workflowId, { ...binding, worktree: '/another/worktree' }),
    ).rejects.toThrow(/bound to worktree/);
    await agent.close();
  });

  it('closes the checkpointer through the database of the saver', async () => {
    // The official `SqliteSaver` keeps its connection in `db`: a saver that
    // is closed through another name leaves the file of the thread open.
    let closed = 0;
    releaseSaver({
      db: {
        close: () => {
          closed += 1;
        },
      },
    });
    expect(closed).toBe(1);
  });

  it('stops the turns that run when the runtime is closed', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => ({
        async stream(_input, config) {
          return (async function* () {
            // The turn runs until it is stopped.
            await new Promise<void>((resolve) => {
              config.signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            yield { messages: [{ role: 'user', content: 'the task' }] };
          })();
        },
      }),
    });
    const session = await agent.start(aBinding(worktree), 'the task');
    // The graph waits for a stop: the turn really runs.
    const stream = session.run({ invocationId: 'inv-3', prompt: 'the task' });
    const pending = stream.next();

    await agent.close();

    // The turn was stopped and the close waited for it.
    const step = await pending;
    expect(step.value?.kind).toBe('cancelled');
    // A closed runtime takes no new turn.
    const after = session.run({ invocationId: 'inv-4', prompt: 'the task' });
    const closed = await after.next();
    expect(closed.done).toBe(true);
    expect(closed.value?.kind).toBe('failed');
    // A close that comes twice is safe.
    await agent.close();
  });

  it('does not call the model when the signal of the turn is already aborted', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    let asked = 0;
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => ({
        async stream() {
          asked += 1;
          return (async function* () {
            yield { messages: [{ role: 'user', content: 'the task' }] };
          })();
        },
      }),
    });
    const session = await agent.start(aBinding(worktree), 'the task');
    const controller = new AbortController();
    controller.abort();

    const stream = session.run({
      invocationId: 'inv-5',
      prompt: 'the task',
      signal: controller.signal,
    });
    const step = await stream.next();

    expect(asked).toBe(0);
    expect(step.done).toBe(true);
    expect(step.value?.kind).toBe('cancelled');
    expect(step.value?.submission).toBe('not_submitted');
    await agent.close();
  });

  it('says that the work of the agent is unknown when its cleanup is not confirmed', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
      createSandbox: async (input) => {
        // The run of the agent left a process behind: the cleanup of it could
        // not be confirmed, and the work of the agent is not over.
        input.onUnconfirmed('the cleanup of the run of the agent was not confirmed');
        return {};
      },
    });
    const session = await agent.start(aBinding(worktree), 'the task');
    const stream = session.run({ invocationId: 'inv-6', prompt: 'the task' });
    let outcome: CodingAgentOutcome | undefined;
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        outcome = step.value;
        break;
      }
    }

    expect(outcome?.kind).toBe('unknown');
    expect(outcome?.message).toMatch(/not confirmed/);
    await agent.close();
  });

  it('reports the scope of a run of the agent', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
      createSandbox: async (input) => {
        input.onScope('scope-of-the-agent');
        return {};
      },
    });
    const session = await agent.start(aBinding(worktree), 'the task');
    const stream = session.run({ invocationId: 'inv-7', prompt: 'the task' });
    const kinds: string[] = [];
    let outcome: CodingAgentOutcome | undefined;
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        outcome = step.value;
        break;
      }
      kinds.push(step.value.kind);
    }

    expect(kinds).toContain('scope');
    expect(outcome?.scopes).toEqual(['scope-of-the-agent']);
    await agent.close();
  });
});
