import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

/**
 * The model of the spike: a tool-calling chat model behind an OpenAI- or
 * Anthropic-compatible API. The environment wins; the fallback is the
 * provider of the local mcode profile (the same key the CLI uses).
 */
export function resolveModel() {
  const apiKey = process.env.SPIKE_MODEL_API_KEY;
  if (apiKey) {
    return {
      model: process.env.SPIKE_MODEL ?? 'MiniMax-M2.7',
      apiKey,
      baseURL: process.env.SPIKE_MODEL_BASE_URL ?? 'https://api.minimax.io/anthropic',
      source: 'environment',
    };
  }

  const file = path.join(os.homedir(), '.minimax', 'config.yaml');
  const config = parse(fs.readFileSync(file, 'utf8'));
  const provider = Object.values(config.custom_provider ?? {})[0];
  if (!provider?.options?.apiKey) {
    throw new Error(
      'no model: set SPIKE_MODEL_API_KEY or provide a provider in ~/.minimax/config.yaml',
    );
  }
  const model = String(config.defaultModel ?? '')
    .split('/')
    .pop();
  return {
    model: model || 'MiniMax-M2.7',
    apiKey: provider.options.apiKey,
    baseURL: provider.options.baseURL,
    source: file,
  };
}
