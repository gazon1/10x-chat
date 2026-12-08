import { createAgentAccountRunner } from '../backend/agent-account-runner.js';
import { getAgentsDir } from '../paths.js';
import { getSecretStore } from '../secrets.js';
import type { CodingAgent } from './contract.js';

/**
 * The production runtime of the coding agent.
 *
 * This file is the composition root of the agent: it names the model, the
 * boundary of the commands and the place of the checkpoints. The objects it
 * builds — the chat model, the runner, the checkpointer — live here and in
 * the runtime; they are never a part of the record of a workflow, which is
 * a file that can be read, written and compared.
 *
 * The model is a tool-calling chat model of LangChain: the official
 * provider package of Anthropic, which speaks to an Anthropic-compatible
 * endpoint. `chatgpt-use` is not a chat model — it answers a chat, it does
 * not call tools — and it stays the reviewer of the change.
 */

/** The environment variable that names the model of the agent. */
export const AGENT_MODEL_ENV = 'TEN_X_CHAT_AGENT_MODEL';

/** The environment variable that carries the key of the model. */
export const AGENT_API_KEY_ENV = 'TEN_X_CHAT_AGENT_API_KEY';

/** The environment variable that names the endpoint of the model. */
export const AGENT_BASE_URL_ENV = 'TEN_X_CHAT_AGENT_BASE_URL';

/** The name of the secret that holds the key of the model. */
export const AGENT_API_KEY_SECRET = 'agent.apiKey';

/** The configuration of the model of the agent. */
export interface AgentModelConfig {
  /** The name of the model — `provider/model` of the endpoint. */
  readonly model: string;
  /** The key of the model — it never reaches a log or a record. */
  readonly apiKey: string;
  /** The endpoint of the model — the default of the provider when it is absent. */
  readonly baseUrl?: string;
}

/**
 * The configuration of the model of the agent.
 *
 * The environment wins over the secrets store: a run of the workflow is a
 * run of a shell, and the shell is where the key of the model usually is.
 * The secrets store is the fallback — a key that outlives the shell is a key
 * of the store.
 */
export async function resolveAgentModel(
  options: { model?: string; apiKey?: string; baseUrl?: string } = {},
): Promise<AgentModelConfig> {
  const model = options.model ?? process.env[AGENT_MODEL_ENV]?.trim();
  if (!model) {
    throw new Error(
      `The model of the coding agent is not named — set ${AGENT_MODEL_ENV} to the model that the agent uses.`,
    );
  }
  // The environment wins over the secrets store — but an environment that
  // holds NOTHING does not win: an empty value and a value of spaces are the
  // absence of a key, and the key that is in the store is taken then.
  const fromEnv = process.env[AGENT_API_KEY_ENV]?.trim() || undefined;
  const apiKey = options.apiKey ?? fromEnv ?? (await getSecretStore().get(AGENT_API_KEY_SECRET));
  if (!apiKey) {
    throw new Error(
      `The key of the model of the coding agent is not there — set ${AGENT_API_KEY_ENV} or store the secret '${AGENT_API_KEY_SECRET}'.`,
    );
  }
  const baseUrl = options.baseUrl ?? process.env[AGENT_BASE_URL_ENV]?.trim();
  return { model, apiKey, ...(baseUrl ? { baseUrl } : {}) };
}

/** The chat model of the agent — the official provider package of LangChain. */
export async function createAgentChatModel(config: AgentModelConfig): Promise<unknown> {
  let ChatAnthropic: new (options: Record<string, unknown>) => unknown;
  try {
    ({ ChatAnthropic } = (await import('@langchain/anthropic')) as never);
  } catch (error) {
    throw new Error(
      'The model provider of the coding agent is not installed — the workflow runs the official ' +
        '`@langchain/anthropic` package, and it is never reimplemented. ' +
        `The import failed: ${(error as Error).message}`,
    );
  }
  return new ChatAnthropic({
    model: config.model,
    apiKey: config.apiKey,
    ...(config.baseUrl ? { anthropicApiUrl: config.baseUrl } : {}),
    maxTokens: 4096,
  });
}

/** The options of the production runtime of the coding agent. */
export interface ProductionCodingAgentOptions {
  /** The model of the agent — the environment when it is absent. */
  readonly model?: string;
  /** The key of the model — the environment or the store when it is absent. */
  readonly apiKey?: string;
  /** The endpoint of the model — the environment when it is absent. */
  readonly baseUrl?: string;
  /** The directory of the checkpoints — the directory of the agents by default. */
  readonly checkpointDir?: string;
}

/**
 * The production runtime of the coding agent — DeepAgents over the account of
 * the agent.
 *
 * The runtime is loaded on demand: the chat and the review of the CLI do not
 * need it, and the stack of the agent is heavy. The model is resolved when
 * the agent is asked for a turn and not before: a command that does not ask
 * the agent for anything — a stop, a status — must not need a model, and a
 * workflow whose checkout is not a repository must say so before it complains
 * about the model.
 */
export async function createProductionCodingAgent(
  options: ProductionCodingAgentOptions = {},
): Promise<CodingAgent> {
  let inner: CodingAgent | undefined;
  const agent = async (): Promise<CodingAgent> => {
    if (inner) return inner;
    const config = await resolveAgentModel(options);
    const model = await createAgentChatModel(config);
    const { createDeepAgentsCodingAgent } = await import('./deepagents.js');
    inner = await createDeepAgentsCodingAgent({
      model: model as never,
      // The commands of the model run under the account of the agent, and the
      // policy of the project of the run is in force: the agent works in the
      // tree of the worktree and nowhere else.
      runner: createAgentAccountRunner(),
      checkpointDir: options.checkpointDir ?? getAgentsDir(),
    });
    return inner;
  };
  return {
    start: async (binding, task) => (await agent()).start(binding, task),
    resume: async (threadId, binding) => (await agent()).resume(threadId, binding),
    close: async () => {
      await inner?.close();
    },
  };
}
