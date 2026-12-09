import { chmod, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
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

/** A graph that never answers — it ignores the abort of the turn. */
function aHangingGraph(): DeepAgentGraph {
  return {
    async stream() {
      return (async function* () {
        // The stream never gives a value and never ends: the turn hangs in
        // it, and the abort of the turn changes nothing.
        await new Promise(() => {});
        yield { messages: [] };
      })();
    },
  };
}

/** A graph that answers after a while — it outlives the close of the runtime. */
function aLateGraph(delayMs: number): DeepAgentGraph {
  return {
    async stream() {
      return (async function* () {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        yield { messages: [{ role: 'user', content: 'the task' }] };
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

  it('brings the directory of the checkpoints back to private rights', async () => {
    // The mode of `mkdir` is the mode of a directory it CREATES: a directory
    // that is already there keeps the rights it had, and the checkpoints of
    // the threads hold the history of the work of the agent.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    await chmod(checkpointDir, 0o755);

    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
    });

    expect((await stat(checkpointDir)).mode & 0o777).toBe(0o700);
    await agent.close();
  });

  it('refuses a directory of the checkpoints that is a link', async () => {
    // The identity of a directory is the directory it really is: a link in
    // the place of the directory of the checkpoints is a refusal.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const link = path.join(dir, 'the-checkpoints');
    await symlink(dir, link);

    await expect(
      createDeepAgentsCodingAgent({
        model: {} as never,
        runner: aRunner,
        checkpointDir: link,
        createSaver: () => ({}),
        createGraph: () => aGraph(),
      }),
    ).rejects.toThrow(/not a directory of yours/);
  });

  it('refuses a binding of a thread that cannot be read', async () => {
    // A binding that is broken is not a binding that is missing: a thread
    // whose binding cannot be read is refused, and it is never replaced by a
    // new one — the thread would move to another worktree without a word.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const binding = aBinding(worktree);
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
    });
    await agent.start(binding, 'the task');
    await agent.close();
    await writeFile(path.join(checkpointDir, `${binding.workflowId}.binding.json`), '{ broken');

    const again = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
    });

    await expect(again.resume(binding.workflowId, binding)).rejects.toThrow(/cannot be read/);
    await again.close();
  });

  it('refuses a thread whose binding was lost and whose checkpoint is there', async () => {
    // The binding of a thread is what says which worktree it belongs to. A
    // binding that is not on the disk and a checkpoint that IS on the disk
    // is a thread whose worktree cannot be proven any more: the thread is
    // not rebound to another worktree, and the history of the agent does
    // not travel from one worktree into another.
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
    // The checkpoint of the thread is there — the history of the work of the
    // agent — and the binding of it was lost.
    await writeFile(path.join(checkpointDir, `${binding.workflowId}.sqlite`), 'the checkpoint');
    await rm(path.join(checkpointDir, `${binding.workflowId}.binding.json`));

    const again = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
    });

    await expect(again.resume(binding.workflowId, binding)).rejects.toThrow(/cannot be proven/);
    await again.close();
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

  it('records the refusal of a turn that a closed runtime does not take', async () => {
    // A closed runtime takes no new turn: the turn is refused, and the
    // refusal is the outcome of the turn — an unknown outcome would say
    // that nobody knows what happened to it.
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
    await agent.close();

    const stream = session.run({ invocationId: 'inv-closed', prompt: 'the task' });
    const step = await stream.next();

    expect(step.done).toBe(true);
    expect(step.value?.kind).toBe('failed');
    // The outcome that the workflow reads is the refusal too.
    const outcome = session.outcome('inv-closed');
    expect(outcome?.kind).toBe('failed');
    expect(outcome?.submission).toBe('not_submitted');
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

  it('hands the scope of a run over before it tells the workflow anything', async () => {
    // The scope of a run of the agent is known long before the graph gives
    // its next event: a command of the model may run for minutes. The
    // runtime waits for the proof that the scope is on the disk — the
    // workflow never hears about the turn while a scope of it is not held.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const order: string[] = [];
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createSandbox: async (input) => {
        // The launcher published the scope of the run.
        void input.onScope('scope-1');
        return {};
      },
      createGraph: () => ({
        async stream() {
          return (async function* () {
            yield { messages: [{ role: 'user', content: 'the task' }] };
          })();
        },
      }),
    });
    const session = await agent.start(aBinding(worktree), 'the task');

    const stream = session.run({
      invocationId: 'inv-7',
      prompt: 'the task',
      onScope: async (scopeId: string) => {
        order.push(`scope:${scopeId}`);
        // The write of the scope is slow: the runtime has to wait for it.
        await new Promise((resolve) => setTimeout(resolve, 20));
        order.push('written');
      },
    });
    const step = await stream.next();
    order.push('event');

    expect(order).toEqual(['scope:scope-1', 'written', 'event']);
    expect(step.done).toBe(false);
    await agent.close();
  });

  it('does not go on with a scope that could not be written down', async () => {
    // The scope of a run of the agent is on the disk or it is nowhere: a
    // write that fails stops the turn, and the turn is not a success — the
    // workflow has to know that nobody can stop the tree of the agent.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createSandbox: async (input) => {
        // The launcher published the scope of the run — and the write of it
        // fails.
        await input.onScope('scope-1').catch(() => undefined);
        return {};
      },
      createGraph: () => ({
        async stream() {
          return (async function* () {
            yield { messages: [{ role: 'user', content: 'the task' }] };
          })();
        },
      }),
    });
    const session = await agent.start(aBinding(worktree), 'the task');
    const stream = session.run({
      invocationId: 'inv-8',
      prompt: 'the task',
      onScope: async () => {
        throw new Error('the disk is full');
      },
    });
    let outcome: CodingAgentOutcome | undefined;
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        outcome = step.value;
        break;
      }
    }

    expect(outcome?.kind).toBe('unknown');
    expect(outcome?.message).toMatch(/could not be written down/);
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

  it('cancels a turn that nobody read', async () => {
    // A turn that nobody read never started: the body of it — and the
    // `finally` of it, where a turn ends — never run. The stop of such a
    // turn ends it HERE: a stop that waits for an end that never comes is a
    // stop that hangs for ever.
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
    const stream = session.run({ invocationId: 'inv-cancel', prompt: 'the task' });

    // The turn is never read: nobody calls `next()`.
    const answer = await Promise.race([
      session.cancel('inv-cancel'),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve('the stop of the turn hung'), 2_000),
      ),
    ]);

    expect(answer).toBe('stopped');
    // The invocation does not run any more, and its outcome is known.
    expect(session.outcome('inv-cancel')?.kind).toBe('cancelled');
    expect(await session.cancel('inv-cancel')).toBe('stopped');
    // The turn that was cancelled before it began never reached the model.
    const step = await stream.next();
    expect(step.done).toBe(true);
    expect(step.value?.kind).toBe('cancelled');
    expect(asked).toBe(0);
    await agent.close();
  });

  it('does not claim that the work of the agent is over when the turn is in doubt', async () => {
    // The answer of a stop is a PROOF that the work of the agent is over: a
    // turn that ended is over, and a turn that failed — or that nobody can
    // say anything about — is not. A caller that reads `stopped` as a proof
    // stops asking the launcher about the tree of the agent.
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
    const stream = session.run({ invocationId: 'inv-failed', prompt: 'the task' });
    const step = await stream.next();
    expect(step.value?.kind).toBe('failed');

    expect(await session.cancel('inv-failed')).toBe('unknown');
    await agent.close();
  });

  it('records the outcome of a turn that nobody read when the runtime closes', async () => {
    // The close of the runtime ends the turns that nobody read: the body of
    // such a turn — and the `finally` of it, where a turn ends — never run.
    // The outcome of it is recorded all the same: a turn that never started
    // sent nothing, and a caller that asks about it afterwards gets the
    // proof of that — the same proof a cancel of it gives.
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
    const stream = session.run({ invocationId: 'inv-close', prompt: 'the task' });

    // The runtime closes with the turn unread.
    await agent.close();

    // The outcome of the turn is known: it never started and it sent
    // nothing.
    expect(session.outcome('inv-close')).toEqual({
      kind: 'cancelled',
      invocationId: 'inv-close',
      threadId: session.threadId,
      submission: 'not_submitted',
      scopes: [],
    });
    // A later stop of it says the same thing — the turn is over, and the
    // work of the agent was never started.
    expect(await session.cancel('inv-close')).toBe('stopped');
    // The turn that was closed before it began never reached the model.
    const step = await stream.next();
    expect(step.done).toBe(true);
    expect(step.value?.kind).toBe('cancelled');
    expect(asked).toBe(0);
    // A second close of the runtime is safe.
    await agent.close();
  });

  it('does not claim that the work of the agent is over when its cleanup is in doubt', async () => {
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aGraph(),
      createSandbox: async (input) => {
        input.onUnconfirmed('the cleanup of the run of the agent was not confirmed');
        return {};
      },
    });
    const session = await agent.start(aBinding(worktree), 'the task');
    const stream = session.run({ invocationId: 'inv-unknown', prompt: 'the task' });
    let outcome: CodingAgentOutcome | undefined;
    for (;;) {
      const step = await stream.next();
      if (step.done) {
        outcome = step.value;
        break;
      }
    }
    expect(outcome?.kind).toBe('unknown');

    // The turn is over, but nobody can say that the tree of the agent is
    // gone: the answer of the stop is `unknown`.
    expect(await session.cancel('inv-unknown')).toBe('unknown');
    await agent.close();
  });
  it('does not hold the close of the runtime for a turn that does not end', async () => {
    // The graph of the turn ignores the abort: the turn never ends, and a
    // close that waits for it for ever holds the command of the user. The
    // close is bounded, and it says that the turn did not end — the
    // checkpointer of its thread is not released, because the generator may
    // still use it.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      createGraph: () => aHangingGraph(),
      closeTimeoutMs: 100,
    });
    const session = await agent.start(aBinding(worktree), 'the task');
    const stream = session.run({ invocationId: 'inv-hanging', prompt: 'the task' });
    // The turn starts and hangs in the stream of the graph.
    void stream.next();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const started = Date.now();
    let refusal: unknown;
    await agent.close().catch((error: unknown) => {
      refusal = error;
    });
    const elapsed = Date.now() - started;

    // The close ends in a bounded time.
    expect(elapsed).toBeLessThan(5_000);
    // And it says that the turn did not end.
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toMatch(/did not end/);
  });

  it('keeps the checkpointer of a turn that ends after the close gave up on it', async () => {
    // The graph of the turn outlives the close: the close gives up on it,
    // and the checkpointer of its thread is NOT released — the graph may
    // still use it. The checkpointer STAYS in the runtime: a close that
    // comes after the turn ended releases it. A checkpointer that is dropped
    // from the runtime is a checkpointer that nobody may close any more.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    let releases = 0;
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      releaseSaver: () => {
        releases += 1;
      },
      createGraph: () => aLateGraph(400),
      closeTimeoutMs: 100,
    });
    const session = await agent.start(aBinding(worktree), 'the task');
    const stream = session.run({ invocationId: 'inv-late', prompt: 'the task' });
    void stream.next();
    await new Promise((resolve) => setTimeout(resolve, 20));

    // The close gives up on the turn and says so.
    await expect(agent.close()).rejects.toThrow(/did not end/);
    // And the checkpointer of the thread is NOT released: the graph may
    // still use it.
    expect(releases).toBe(0);

    // The turn ends later — and a close that comes after it releases the
    // checkpointer that the first close kept.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await agent.close();
    expect(releases).toBe(1);
  });

  it('keeps the checkpointer whose release failed, so that the release may be tried again', async () => {
    // A release that failed is not a release: the checkpointer stays in the
    // runtime, and the next close tries again. A checkpointer that is
    // dropped from the runtime is a checkpointer that nobody may close any
    // more.
    const worktree = await mkdtemp(path.join(os.tmpdir(), '10x-chat-agent-'));
    const checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
    let attempts = 0;
    const agent = await createDeepAgentsCodingAgent({
      model: {} as never,
      runner: aRunner,
      checkpointDir,
      createSaver: () => ({}),
      releaseSaver: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('the connection of SQLite is busy');
      },
      createGraph: () => aGraph(),
    });
    const session = await agent.start(aBinding(worktree), 'the task');
    const stream = session.run({ invocationId: 'inv-release', prompt: 'the task' });
    for (;;) {
      const step = await stream.next();
      if (step.done) break;
    }

    await expect(agent.close()).rejects.toThrow(/was not released/);
    expect(attempts).toBe(1);

    // The close that comes after it releases the checkpointer.
    await agent.close();
    expect(attempts).toBe(2);
  });
});
