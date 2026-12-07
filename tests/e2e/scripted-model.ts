import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { AIMessage } from '@langchain/core/messages';

/**
 * The model of the scenarios of the lifecycle — deterministic, and no LLM.
 *
 * The model is the ONLY part of a run that is a fake: the runtime, the
 * checkpointer, the sandbox, the launcher and the git are the real ones. The
 * calls are counted: a second agent that starts beside the first one shows
 * here.
 */
export class ScriptedModel extends BaseChatModel {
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
