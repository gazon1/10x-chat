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

  it('confirms the stop of a turn that was never consumed', async () => {
    // The stop is asked for before the first `next()`: the turn is over,
    // and the stop is confirmed — the fake does not wait for a consumer
    // that may never come.
    const agent = createFakeCodingAgent({ turns: [{ waits: true }] });
    const session = await agent.start(binding, 'the task');
    const generator = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    expect(await session.cancel('inv-1')).toBe('stopped');
    const last = await generator.next();
    if (last.done !== true) throw new Error('the turn did not end');
    expect(last.value.kind).toBe('cancelled');
  });

  it('confirms the stop of a turn that is suspended at an event', async () => {
    // The consumer took the first event and stopped: the turn is driven to
    // its end by the stop itself, and the outcome is the one of the stop.
    const agent = createFakeCodingAgent({
      turns: [
        {
          events: [
            { kind: 'text', text: 'one' },
            { kind: 'text', text: 'two' },
          ],
        },
      ],
    });
    const session = await agent.start(binding, 'the task');
    const generator = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    const first = await generator.next();
    expect(first.done).toBe(false);
    expect(await session.cancel('inv-1')).toBe('stopped');
    const last = await generator.next();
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

  it('removes the listener of the abort when the turn ends', async () => {
    // A signal that lives long must not collect the listeners of the turns
    // that ended.
    const agent = createFakeCodingAgent({ turns: [{ waits: true }] });
    const session = await agent.start(binding, 'the task');
    const controller = new AbortController();
    const signal = controller.signal;
    const added: string[] = [];
    const removed: string[] = [];
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => {
      added.push(String(args[0]));
      return add(...args);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      removed.push(String(args[0]));
      return remove(...args);
    }) as typeof signal.removeEventListener;
    const generator = session.run({
      invocationId: 'inv-1',
      prompt: 'the task',
      signal,
    });
    const running = generator.next();
    await Promise.resolve();
    expect(added).toContain('abort');
    controller.abort();
    await running;
    expect(removed).toContain('abort');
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

  it('stops the turns that run when the runtime is closed', async () => {
    // A runtime that is closed while a turn of it runs is a runtime that
    // leaked it: the close stops the turns and waits for their end.
    const agent = createFakeCodingAgent({
      turns: [{ waits: true }, { waits: true, ambiguous: true }],
    });
    const session = await agent.start(binding, 'the task');
    const first = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    const second = session.run({ invocationId: 'inv-2', prompt: 'the task' });
    const runningFirst = first.next();
    const runningSecond = second.next();
    await Promise.resolve();
    await agent.close();
    expect(agent.closed).toBe(true);
    const lastFirst = await runningFirst;
    if (lastFirst.done !== true) throw new Error('the turn did not end');
    expect(lastFirst.value.kind).toBe('cancelled');
    // A turn that may have reached the model cannot be confirmed stopped.
    const lastSecond = await runningSecond;
    if (lastSecond.done !== true) throw new Error('the turn did not end');
    expect(lastSecond.value.kind).toBe('unknown');
    // A close that comes twice is safe.
    await agent.close();
    expect(agent.closed).toBe(true);
  });

  it('keeps the bindings of a thread when the caller changes its own object', async () => {
    // `readonly` is a promise of the types; the runtime keeps its promise
    // with a snapshot.
    const agent = createFakeCodingAgent({ turns: [{ outcome: 'completed' }] });
    const mutable: CodingAgentBinding = { ...binding };
    const session = await agent.start(mutable, 'the task');
    mutable.worktree = '/srv/agent-work/other';
    expect(session.binding.worktree).toBe(binding.worktree);
    expect(agent.threads[0]?.binding.worktree).toBe(binding.worktree);
    // A resume with the changed bindings is refused: the thread is bound.
    await expect(agent.resume(session.threadId, mutable)).rejects.toThrow(/do not change/);
  });

  it('reports the commit the work ended at in the outcome of the turn', async () => {
    // The commit the work ended at is NOT a binding: a binding is the start
    // of the run, and the end of the work is only known when it is over.
    const agent = createFakeCodingAgent({
      turns: [{ outcome: 'completed', headCommit: 'ccc' }],
    });
    const session = await agent.start(binding, 'the task');
    const { outcome } = await collect(session.run({ invocationId: 'inv-1', prompt: 'the task' }));
    expect(outcome.headCommit).toBe('ccc');
    expect(session.outcome('inv-1')?.headCommit).toBe('ccc');
  });
});

describe('the stream of a turn that the consumer stops reading', () => {
  it('stops the turn when the consumer breaks out of the loop', async () => {
    // The consumer may stop reading the stream at any moment: the turn must
    // not stay in the running map, and its outcome must be recorded.
    const agent = createFakeCodingAgent({
      turns: [
        {
          events: [
            { kind: 'text', text: 'one' },
            { kind: 'text', text: 'two' },
          ],
        },
      ],
    });
    const session = await agent.start(binding, 'the task');
    const generator = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    for await (const event of generator) {
      expect(event.kind).toBe('text');
      break;
    }
    // The turn ended: the outcome is recorded, and the invocation left the
    // running map — the stop of a turn that ended is a confirmed one.
    expect(session.outcome('inv-1')?.kind).toBe('cancelled');
    expect(await session.cancel('inv-1')).toBe('stopped');
  });

  it('stops the turn when the consumer returns out of the stream', async () => {
    const agent = createFakeCodingAgent({
      turns: [{ events: [{ kind: 'text', text: 'one' }] }],
    });
    const session = await agent.start(binding, 'the task');
    const generator = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    const first = await generator.next();
    expect(first.done).toBe(false);
    // The consumer ends the read of the stream itself.
    await generator.return({
      kind: 'cancelled',
      invocationId: 'inv-1',
      threadId: session.threadId,
      submission: 'submitted',
    });
    expect(session.outcome('inv-1')?.kind).toBe('cancelled');
    expect(await session.cancel('inv-1')).toBe('stopped');
  });

  it('leaves the turn of a consumer that stops asking to the consumer', async () => {
    // A consumer that simply stops asking for the next event leaves the
    // generator suspended at the event it took: nothing of the runtime can
    // see that, and nothing of it may guess it — a turn that is quiet is a
    // turn that works. The turn stays running, and the ways out that the
    // runtime CAN confirm are the ones of the consumer: a `return()`, a
    // `cancel()` or a `close()` of the runtime.
    const agent = createFakeCodingAgent({
      turns: [{ events: [{ kind: 'text', text: 'one' }] }],
    });
    const session = await agent.start(binding, 'the task');
    const generator = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    await generator.next();
    // The consumer stopped asking: the turn did not end.
    expect(session.outcome('inv-1')).toBeUndefined();
    // The stop of the invocation is the way out the runtime confirms.
    expect(await session.cancel('inv-1')).toBe('stopped');
    expect(session.outcome('inv-1')?.kind).toBe('cancelled');
  });

  it('does not confirm the stop of a turn that may have reached the model', async () => {
    // The turn may have reached the model: nobody can confirm that the stop
    // got there, and the outcome of the turn is an unknown one.
    const agent = createFakeCodingAgent({
      turns: [{ events: [{ kind: 'text', text: 'one' }], ambiguous: true }],
    });
    const session = await agent.start(binding, 'the task');
    const generator = session.run({ invocationId: 'inv-1', prompt: 'the task' });
    for await (const event of generator) {
      expect(event.kind).toBe('text');
      break;
    }
    expect(session.outcome('inv-1')?.kind).toBe('unknown');
    expect(session.outcome('inv-1')?.submission).toBe('submitted');
  });

  it('releases a turn that nobody read when the runtime is closed', async () => {
    // A consumer that never reads is a consumer that may never come: the
    // close of the runtime stops the turn and waits for its end.
    const agent = createFakeCodingAgent({
      turns: [{ events: [{ kind: 'text', text: 'one' }] }],
    });
    const session = await agent.start(binding, 'the task');
    session.run({ invocationId: 'inv-1', prompt: 'the task' });
    await agent.close();
    expect(agent.closed).toBe(true);
    // The turn ended and its outcome is recorded: nothing is left behind.
    expect(session.outcome('inv-1')?.kind).toBe('cancelled');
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
