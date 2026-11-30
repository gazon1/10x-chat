import type { GeneratedImage } from './backend/contract.js';

// ── Provider Types ──────────────────────────────────────────────

/**
 * The chat provider this build supports — ChatGPT, through its backend.
 *
 * The knowledge integrations (`knowledge`) are a separate boundary and are not
 * providers of chat.
 */
export type ProviderName = 'chatgpt';

// The image type belongs to the backend contract — it is re-exported here,
// so the public API of the package does not change.
export type { GeneratedImage };

// ── Session Types ───────────────────────────────────────────────

export type SessionStatus = 'pending' | 'running' | 'completed' | 'failed' | 'timeout';

export interface SessionMeta {
  id: string;
  provider: ProviderName;
  /** The backend that answered the run — a backend run is not a provider run. */
  backend?: string;
  model?: string;
  promptPreview: string;
  createdAt: string;
  updatedAt: string;
  status: SessionStatus;
  durationMs?: number;
}

export interface SessionResult {
  meta: SessionMeta;
  bundlePath: string;
  responsePath?: string;
}

// ── Config Types ────────────────────────────────────────────────

/**
 * Where the secrets of the store are kept.
 *
 * - `auto` (default): the system keyring when it is reachable, the file
 *   otherwise.
 * - `keyring`: the system keyring only — a run without it fails instead of
 *   falling back to a plaintext file.
 * - `file`: the file store only.
 */
export type CredentialStorage = 'auto' | 'keyring' | 'file';

export interface AppConfig {
  defaultProvider: ProviderName;
  defaultModel?: string;
  /**
   * Timeout of a chat (`chat`), in milliseconds. Unset means "use the default
   * of the backend".
   */
  defaultTimeoutMs?: number;
  /**
   * Where the secrets live: the system keyring, the file, or the first that
   * works (`auto`, the default).
   */
  credentialStorage?: CredentialStorage;
  /**
   * The ChatGPT Project that receives newly created ChatGPT conversations.
   *
   * The value is the project **name** as it appears in
   * `~/.chatgpt-use/projects.json` — that is what `chatgpt-use --project`
   * accepts. The id underneath the name is the real identity; the name is a
   * lookup key. When unset, the behaviour of each command is unchanged (an
   * unconfigured `review` still follows the CLI default).
   */
  chatgptProject?: string;
}

export const DEFAULT_CONFIG: AppConfig = {
  defaultProvider: 'chatgpt',
};

// ── CLI Option Types ────────────────────────────────────────────

export interface ChatOptions {
  prompt: string;
  provider?: ProviderName;
  model?: string;
  file?: string[];
  attach?: string[];
  timeoutMs?: number;
  /** Start a new conversation instead of reusing the stored one. */
  newChat?: boolean;
}
