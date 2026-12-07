import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { CreateDeepAgentParams } from 'deepagents';
import type { AgentAccountRunner } from '../backend/agent-account-runner.js';
import type {
  CodingAgent,
  CodingAgentBinding,
  CodingAgentCancellation,
  CodingAgentEvent,
  CodingAgentOutcome,
  CodingAgentSession,
  CodingAgentTurn,
  CodingInvocationId,
  CodingThreadId,
} from './contract.js';
import { createAgentAccountSandbox } from './sandbox.js';

/**
 * The DeepAgents runtime of the coding agent.
 *
 * It is the production runtime behind the `CodingAgent` port: the official
 * `deepagents` package drives the loop of the agent, the sandbox of #161
 * carries every filesystem and shell operation, and the official checkpointer
 * of LangGraph keeps the thread of the workflow between the turns.
 *
 * The runtime knows nothing of the workflow: it is given a worktree and a
 * thread, and it answers with the events of a turn. The objects of the
 * runtime — the graph, the checkpointer, the sandbox — live in the
 * composition, and never in the record of a workflow.
 */

/** The version of the runtime — it is a part of the bindings of a thread. */
export const DEEPAGENTS_RUNTIME = 'deepagents';

/**
 * The graph of the runtime.
 *
 * It is the narrow shape of the official `deepagents` graph that the adapter
 * uses: the stream of the values of the state and nothing else. The seam is
 * what the tests replace — the tests of the adapter need no model.
 */
export interface DeepAgentGraph {
  stream(
    input: { messages: { role: 'user'; content: string }[] },
    config: {
      configurable: { thread_id: string };
      streamMode: 'values';
      signal?: AbortSignal;
    },
  ): Promise<AsyncIterable<{ messages?: unknown[] }>>;
}

/** The options of the DeepAgents runtime. */
export interface DeepAgentsOptions {
  /** The model of the agent — a tool-calling chat model of LangChain. */
  model: NonNullable<CreateDeepAgentParams['model']>;
  /**
   * The runner of the agent-controlled programs.
   *
   * It is the runner of the account of the agent: every command of the model
   * runs behind the boundary of the account, and the sandbox refuses a runner
   * that does not declare the isolation of a project.
   */
  runner: AgentAccountRunner;
  /** The directory of the checkpointer — one database per thread. */
  checkpointDir: string;
  /** The system prompt of the agent. */
  systemPrompt?: string;
  /**
   * The factory of the checkpointer of a thread — the seam of the tests.
   *
   * The official checkpointer is over SQLite, and SQLite is a native module:
   * a runtime that cannot load it cannot keep a thread, and a test that
   * needs no thread says so here.
   */
  createSaver?: (threadId: CodingThreadId) => unknown;
  /** The factory of the graph — the seam of the tests. */
  createGraph?: (input: {
    model: NonNullable<CreateDeepAgentParams['model']>;
    backend: unknown;
    checkpointer: unknown;
    systemPrompt?: string;
  }) => DeepAgentGraph;
}

/** The runtime of DeepAgents — it is loaded on demand. */
async function loadDeepAgents(): Promise<typeof import('deepagents')> {
  try {
    return await import('deepagents');
  } catch (error) {
    throw new Error(
      'The runtime of the coding agent is not installed — the workflow runs the official ' +
        '`deepagents` package, and it is never reimplemented. ' +
        `The import failed: ${(error as Error).message}`,
    );
  }
}

/** The official checkpointer of LangGraph — it is loaded on demand. */
async function loadSaver(): Promise<{
  SqliteSaver: {
    fromConnString(connection: string): { conn: { close: () => Promise<void> } };
  };
}> {
  try {
    // The module is named by a variable: the checkpointer is an optional
    // peer of the package, and the CLI that does not use it must not need it.
    const specifier = '@langchain/langgraph-checkpoint-sqlite';
    return (await import(specifier)) as never;
  } catch (error) {
    throw new Error(
      'The checkpointer of the coding agent is not installed — the threads of the workflows ' +
        'are kept by the official `@langchain/langgraph-checkpoint-sqlite`, and it is never ' +
        `reimplemented. The import failed: ${(error as Error).message}`,
    );
  }
}

/** The text of a message of the model. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && 'text' in part) {
        return String((part as { text: unknown }).text ?? '');
      }
      return '';
    })
    .filter((part) => part !== '')
    .join('\n');
}

/** The kind of a message of the model — the empty string when it names none. */
function kindOfMessage(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const candidate = message as { getType?: () => string; _getType?: () => string };
  if (typeof candidate.getType === 'function') return candidate.getType();
  if (typeof candidate._getType === 'function') return candidate._getType();
  return '';
}

/** The events of the messages that the model and its tools produced. */
function eventsOf(messages: unknown[]): CodingAgentEvent[] {
  const events: CodingAgentEvent[] = [];
  for (const message of messages) {
    const calls =
      message && typeof message === 'object'
        ? ((message as { tool_calls?: { name?: string }[] }).tool_calls ?? [])
        : [];
    for (const call of calls) {
      events.push({ kind: 'tool', name: call.name ?? 'tool' });
    }
    // The answer of the model is the text of its own messages: the text of a
    // tool result is the work of the tool, not the report of the agent.
    const kind = kindOfMessage(message);
    if (kind === 'tool' || kind === 'human') continue;
    const text = textOf(
      message && typeof message === 'object'
        ? (message as { content?: unknown }).content
        : undefined,
    );
    if (text !== '' && calls.length === 0) events.push({ kind: 'text', text });
  }
  return events;
}

/** One running turn of a thread. */
interface Running {
  /** The abort of the turn — it takes the graph and the command down with it. */
  readonly controller: AbortController;
  /** The end of the turn — it is resolved when the turn is really over. */ readonly done: Promise<void>;
  /** The resolver of the end of the turn. */
  readonly finish: () => void;
  /** The outcome of the turn. */
  outcome?: CodingAgentOutcome;
}

/**
 * The DeepAgents runtime of the coding agent.
 *
 * The thread of a workflow is the workflow: the id of the thread is the id of
 * the workflow, and the worktree of the thread is the worktree of the
 * workflow. A thread that is bound to another worktree is refused — the agent
 * may not move its own project root.
 */
export async function createDeepAgentsCodingAgent(
  options: DeepAgentsOptions,
): Promise<CodingAgent> {
  const { createDeepAgent } = await loadDeepAgents();
  await mkdir(options.checkpointDir, { recursive: true, mode: 0o700 });
  const createGraph =
    options.createGraph ??
    ((input: {
      model: NonNullable<CreateDeepAgentParams['model']>;
      backend: unknown;
      checkpointer: unknown;
      systemPrompt?: string;
    }): DeepAgentGraph =>
      createDeepAgent({
        model: input.model,
        backend: input.backend as never,
        checkpointer: input.checkpointer as never,
        ...(input.systemPrompt ? { systemPrompt: input.systemPrompt } : {}),
      }) as unknown as DeepAgentGraph);

  /** The savers of the threads — one database per thread, closed with the runtime. */
  const savers = new Map<CodingThreadId, { saver: unknown; close: () => Promise<void> }>();

  /** The checkpointer of a thread — the official one, over SQLite. */
  const saverOf = async (threadId: CodingThreadId) => {
    const existing = savers.get(threadId);
    if (existing) return existing;
    if (options.createSaver) {
      const entry = { saver: options.createSaver(threadId), close: async (): Promise<void> => {} };
      savers.set(threadId, entry);
      return entry;
    }
    const { SqliteSaver } = await loadSaver();
    const file = path.join(options.checkpointDir, `${threadId}.sqlite`);
    const saver = SqliteSaver.fromConnString(file);
    const entry = { saver, close: async (): Promise<void> => saver.conn.close() };
    savers.set(threadId, entry);
    return entry;
  };

  const sessionOf = (threadId: CodingThreadId, binding: CodingAgentBinding): CodingAgentSession => {
    const running = new Map<CodingInvocationId, Running>();
    const outcomes = new Map<CodingInvocationId, CodingAgentOutcome>();
    return {
      threadId,
      binding,

      async *run(turn: CodingAgentTurn): AsyncGenerator<CodingAgentEvent, CodingAgentOutcome> {
        let finish: () => void = () => {};
        const done = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const controller = new AbortController();
        const state: Running = { controller, done, finish };
        running.set(turn.invocationId, state);
        // The abort of the turn stops the graph and the command of the model.
        const onAbort = (): void => controller.abort();
        turn.signal?.addEventListener('abort', onAbort, { once: true });
        let reached = false;
        let outcome: CodingAgentOutcome = {
          kind: 'unknown',
          invocationId: turn.invocationId,
          threadId,
          submission: 'unknown',
        };
        try {
          const backend = await createAgentAccountSandbox({
            runner: options.runner,
            worktree: binding.worktree,
            signal: controller.signal,
          });
          const saver = await saverOf(threadId);
          const graph = createGraph({
            model: options.model,
            backend,
            checkpointer: saver.saver,
            ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
          });
          const stream = await graph.stream(
            { messages: [{ role: 'user', content: turn.prompt }] },
            {
              configurable: { thread_id: threadId },
              streamMode: 'values',
              signal: controller.signal,
            },
          );
          let seen = 0;
          for await (const state_ of stream) {
            const messages = state_?.messages ?? [];
            const fresh = messages.slice(seen);
            seen = messages.length;
            if (fresh.length > 0) reached = true;
            for (const event of eventsOf(fresh)) yield event;
          }
          outcome = {
            kind: controller.signal.aborted ? 'cancelled' : 'completed',
            invocationId: turn.invocationId,
            threadId,
            submission: reached ? 'submitted' : 'not_submitted',
          };
        } catch (error) {
          // A turn that failed did not throw at the model: the failure is the
          // outcome of the turn, and the work may have reached the model.
          outcome = {
            kind: controller.signal.aborted ? 'cancelled' : 'failed',
            invocationId: turn.invocationId,
            threadId,
            submission: reached ? 'submitted' : 'unknown',
            message: error instanceof Error ? error.message : String(error),
          };
        } finally {
          turn.signal?.removeEventListener('abort', onAbort);
          state.outcome = outcome;
          outcomes.set(turn.invocationId, outcome);
          running.delete(turn.invocationId);
          finish();
        }
        return outcome;
      },

      outcome(invocationId: CodingInvocationId): CodingAgentOutcome | undefined {
        return outcomes.get(invocationId);
      },

      async cancel(invocationId: CodingInvocationId): Promise<CodingAgentCancellation> {
        const state = running.get(invocationId);
        if (!state) {
          // The turn is gone — or it was never there. A turn that ended is
          // stopped; a turn nobody knows about is unknown.
          return outcomes.has(invocationId) ? 'stopped' : 'unknown';
        }
        state.controller.abort();
        await state.done;
        const outcome = state.outcome;
        if (!outcome) return 'unknown';
        if (outcome.kind === 'cancelled') return 'stopped';
        if (outcome.kind === 'failed') return 'unknown';
        return 'stopped';
      },
    };
  };

  return {
    async start(binding: CodingAgentBinding, task: string): Promise<CodingAgentSession> {
      // The thread of the workflow is the workflow: the id of the thread is
      // the id of the workflow, and the checkpointer of the threads keeps them
      // apart.
      const threadId = binding.workflowId;
      if (task.trim() === '') {
        throw new Error('The task of a coding agent is not empty — the thread has no brief.');
      }
      return sessionOf(threadId, binding);
    },

    async resume(
      threadId: CodingThreadId,
      binding: CodingAgentBinding,
    ): Promise<CodingAgentSession> {
      // The bindings of a thread do not change: a resume of a thread that is
      // bound to another worktree is a mistake, not a new thread.
      if (threadId !== binding.workflowId) {
        throw new Error(
          `The thread '${threadId}' is not the thread of the workflow '${binding.workflowId}'.`,
        );
      }
      return sessionOf(threadId, binding);
    },

    async close(): Promise<void> {
      for (const entry of savers.values()) {
        await entry.close().catch(() => undefined);
      }
      savers.clear();
    },
  };
}
