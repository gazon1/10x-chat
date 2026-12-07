import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  CodingAgentBinding,
  CodingAgentEvent,
  CodingAgentOutcome,
} from '../src/coding-agent/contract.js';
import { createFakeCodingAgent } from '../src/coding-agent/fake.js';

/** The bindings of a run — they never change while the run lasts. */
const binding: CodingAgentBinding = {
  workflowId: 'wf-1',
  repository: 'gazon1/10x-chat',
  worktree: '/srv/agent-work/wt1',
  baseCommit: 'aaa',
  headCommit: 'bbb',
  runtimeVersion: 'deepagents-1.17.1',
};

/** The events of a turn, read from the generator. */
async function collect(
  generator: AsyncGenerator<CodingAgentEvent, CodingAgentOutcome>,
): Promise<{ events: string[]; outcome: CodingAgentOutcome }> {
  const events: string[] = [];
  let last = await generator.next();
  while (!last.done) {
    events.push(last.value.kind === 'text' ? last.value.text : last.value.kind);
    last = await generator.next();
  }
  if (last.done !== true) throw new Error('the generator did not end');
  return { events, outcome: last.value };
}

describe('the fake of a coding agent', () => {
  it('streams the events of a turn and ends it', async () => {
    const agent = createFakeCodingAgent({
      turns: [
        {
          events: [
            { kind: 'text', text: 'I read the file.' },
            { kind: 'tool', name: 'read_file' },
          ],
        },
      ],
    });
    const session = await agent.start(binding, 'implement the feature');
    const { events, outcome } = await collect(
      session.run({ invocationId: 'inv-1', prompt: 'implement the feature' }),
    );
    expect(events).toEqual(['I read the file.', 'tool']);
    expect(outcome.kind).toBe('completed');
    expect(outcome.submission).toBe('submitted');
    expect(outcome.invocationId).toBe('inv-1');
    expect(outcome.threadId).toBe('thread-1');
    // The outcome of a turn is inspectable after it ended.
    expect(session.outcome('inv-1')?.kind).toBe('completed');
  });

  it('fails a turn that is not scripted', async () => {
    const agent = createFakeCodingAgent();
    const session = await agent.start(binding, 'the task');
    const { outcome } = await collect(session.run({ invocationId: 'inv-1', prompt: 'the task' }));
    expect(outcome.kind).toBe('failed');
    expect(outcome.submission).toBe('not_submitted');
  });

  it('reports a failure of the runtime', async () => {
    const agent = createFakeCodingAgent({
      turns: [{ outcome: 'failed', message: 'the model refused the prompt' }],
    });
    const session = await agent.start(binding, 'the task');
    const { outcome } = await collect(session.run({ invocationId: 'inv-1', prompt: 'the task' }));
    expect(outcome.kind).toBe('failed');
    expect(outcome.message).toBe('the model refused the prompt');
  });

  it('confirms the stop of a turn that waits for it', async () => {
    const agent = createFakeCodingAgent({ turns: [{ waits: true }] });
    const session = await agent.start(binding, 'the task');
    const generator = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    const running = generator.next();
    await Promise.resolve();
    // The stop is asked for while the turn runs.
    expect(await session.cancel('inv-1')).toBe('stopped');
    const last = await running;
    if (last.done !== true) throw new Error('the turn did not end');
    expect(last.value.kind).toBe('cancelled');
  });

  it('does not confirm a stop of a turn that may have reached the model', async () => {
    const agent = createFakeCodingAgent({ turns: [{ waits: true, ambiguous: true }] });
    const session = await agent.start(binding, 'the task');
    const generator = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    const running = generator.next();
    await Promise.resolve();
    expect(await session.cancel('inv-1')).toBe('unknown');
    const last = await running;
    if (last.done !== true) throw new Error('the turn did not end');
    expect(last.value.kind).toBe('unknown');
    expect(last.value.submission).toBe('submitted');
  });

  it('refuses an invocation id that is already known', async () => {
    // The identity of an invocation is unique: a turn that reuses the id of
    // a turn that ended would overwrite its outcome, and the fake would
    // lose the record of the first turn.
    const agent = createFakeCodingAgent({ turns: [{ outcome: 'completed' }] });
    const session = await agent.start(binding, 'the task');
    const { outcome } = await collect(session.run({ invocationId: 'inv-1', prompt: 'the task' }));
    expect(outcome.kind).toBe('completed');
    expect(() => session.run({ invocationId: 'inv-1', prompt: 'the task again' })).toThrow(
      /already known/,
    );
  });

  it('does not know a turn that was never asked for', async () => {
    const agent = createFakeCodingAgent();
    const session = await agent.start(binding, 'the task');
    expect(await session.cancel('inv-unknown')).toBe('unknown');
  });

  it('ends a turn that was aborted', async () => {
    const agent = createFakeCodingAgent({ turns: [{ waits: true }] });
    const session = await agent.start(binding, 'the task');
    const controller = new AbortController();
    const generator = session.run({
      invocationId: 'inv-1',
      prompt: 'the task',
      signal: controller.signal,
    });
    const running = generator.next();
    controller.abort();
    const last = await running;
    if (last.done !== true) throw new Error('the turn did not end');
    expect(last.value.kind).toBe('cancelled');
  });

  it('reports an interrupted turn', async () => {
    const agent = createFakeCodingAgent({ turns: [{ outcome: 'interrupted' }] });
    const session = await agent.start(binding, 'the task');
    const { outcome } = await collect(session.run({ invocationId: 'inv-1', prompt: 'the task' }));
    expect(outcome.kind).toBe('interrupted');
  });

  it('resumes a thread with the same bindings', async () => {
    const agent = createFakeCodingAgent({ turns: [{ outcome: 'completed' }] });
    const session = await agent.start(binding, 'the task');
    const resumed = await agent.resume(session.threadId, binding);
    expect(resumed.threadId).toBe(session.threadId);
    expect(resumed.binding).toEqual(binding);
    // A resume of a thread that is bound to another worktree is refused.
    await expect(
      agent.resume(session.threadId, { ...binding, worktree: '/srv/agent-work/other' }),
    ).rejects.toThrow(/do not change/);
  });

  it('refuses a resume of a thread it does not have', async () => {
    const agent = createFakeCodingAgent();
    await expect(agent.resume('thread-404', binding)).rejects.toThrow(/no thread/);
  });

  it('records the threads and the prompts it was asked for', async () => {
    const agent = createFakeCodingAgent({ turns: [{ outcome: 'completed' }] });
    const session = await agent.start(binding, 'the task');
    await collect(session.run({ invocationId: 'inv-1', prompt: 'the prompt' }));
    expect(agent.threads).toHaveLength(1);
    expect(agent.threads[0]?.threadId).toBe('thread-1');
    expect(agent.threads[0]?.task).toBe('the task');
    expect(agent.prompts).toEqual(['the prompt']);
  });

  it('closes the runtime', async () => {
    const agent = createFakeCodingAgent();
    await agent.close();
    expect(agent.closed).toBe(true);
    await expect(agent.start(binding, 'the task')).rejects.toThrow(/closed/);
  });
});

describe('the contract of a coding agent', () => {
  it('knows no runtime', async () => {
    // The workflow-facing contract names the operations of the workflow and
    // nothing else: no DeepAgents, no LangGraph, no Orca, no ACP.
    const source = await readFile(
      path.join(import.meta.dirname, '..', 'src', 'coding-agent', 'contract.ts'),
      'utf8',
    );
    for (const forbidden of ['deepagents', 'langgraph', 'langchain', 'orca', 'acp']) {
      expect(source.toLowerCase()).not.toContain(`from '${forbidden}`);
      expect(source.toLowerCase()).not.toContain(`from "${forbidden}`);
    }
  });
});
