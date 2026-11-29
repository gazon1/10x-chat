import type { Page } from 'playwright';
import type { GeneratedImage } from './backend/contract.js';

// ── Profile Types ───────────────────────────────────────────────

/**
 * Profile mode controls how browser profiles are managed:
 * - 'shared': Single profile for all providers (login once, shared cookies). Default.
 *   Multiple non-persistent sessions can run truly in parallel — no locks.
 * - 'isolated': Separate profile per provider (original behavior, login per provider).
 */
export type ProfileMode = 'shared' | 'isolated';

// ── Provider Types ──────────────────────────────────────────────

/**
 * The chat provider this build supports — ChatGPT, through its backend.
 *
 * The knowledge integrations (`knowledge`) are a separate boundary and are not
 * providers of chat.
 */
export type ProviderName = 'chatgpt';

export interface ProviderConfig {
  name: ProviderName;
  displayName: string;
  url: string;
  loginUrl: string;
  models?: string[];
  defaultModel?: string;
  defaultTimeoutMs: number;
  /**
   * The site protects itself with a bot challenge (Cloudflare). The challenge
   * is a state of its own — it is neither "not logged in" nor "the site is
   * down" — and it can only be solved by a human in a visible window.
   */
  botProtected?: boolean;
  /**
   * The provider only works in a visible browser: headless Chromium is
   * blocked (bot protection) or serves a different DOM. The mode is decided
   * per provider here, not by a list of provider names in the code.
   */
  requiresHeaded?: boolean;
}

// The image type belongs to the backend contract — it is re-exported here,
// so the public API of the package does not change.
export type { GeneratedImage };

export interface CapturedResponse {
  text: string;
  markdown: string;
  model?: string;
  thinkingTime?: number;
  truncated: boolean;
  /** Images generated in the response (e.g. DALL-E, Imagen). */
  images?: GeneratedImage[];
}

export interface ProviderActions {
  /** Check if the user is currently authenticated. */
  isLoggedIn(page: Page): Promise<boolean>;

  /** Select a specific model if the provider has a model picker UI. */
  selectModel?(page: Page, model: string): Promise<void>;

  /**
   * Start a new conversation. The landing page of some providers restores the
   * last chat instead of starting a new one; this action forces a fresh one.
   */
  newChat?(page: Page): Promise<void>;

  /**
   * Is the context window of the current conversation exhausted?
   *
   * The provider then refuses to answer in that conversation.
   */
  contextWindowFull?(page: Page): Promise<boolean>;

  /**
   * Continue the current conversation in a new chat.
   *
   * The new chat starts with a summary of the old one, so the work goes on
   * instead of dying at the context limit.
   */
  continueInNewChat?(page: Page): Promise<boolean>;

  /** Submit a prompt (type into composer, click send). */
  submitPrompt(page: Page, prompt: string): Promise<void>;

  /** Attach files (images, documents) to the composer before sending. */
  attachFiles?(page: Page, filePaths: string[]): Promise<void>;

  /** Wait for the assistant response and extract it. */
  captureResponse(
    page: Page,
    opts: {
      timeoutMs: number;
      onChunk?: (chunk: string) => void;
    },
  ): Promise<CapturedResponse>;
}

export interface Provider {
  config: ProviderConfig;
  actions: ProviderActions;
}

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

// ── Proxy Types ─────────────────────────────────────────────────

/**
 * The proxy of the config file.
 *
 * The credentials are not part of it: they live in the secrets store (the
 * system keyring or `~/.10x-chat/secrets.json`), so they never end up in a
 * config file that is copied around (see `docs/config-contract.md`).
 */
export interface ProxyConfig {
  /**
   * The explicit state of the proxy. `false` switches the proxy off and
   * suppresses the fallback to the proxy of the environment.
   */
  enabled: boolean;
  /**
   * The proxy URL without credentials, e.g. `http://proxy.example:3128`.
   * Required when `enabled` is `true`.
   */
  server?: string;
  /** The hosts that bypass the proxy. */
  bypass?: string[];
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
   * Timeout of a chat (`chat`, `delegate`), in milliseconds. Unset means "use
   * the default of the provider". The commands `image` and `research` have
   * their own defaults and are not changed by it (see
   * `docs/config-contract.md`).
   */
  defaultTimeoutMs?: number;
  headless: boolean;
  /** Profile mode: 'shared' (default, single profile) or 'isolated' (per-provider profiles). */
  profileMode: ProfileMode;
  /**
   * The proxy of the browser. Without this key the proxy of the environment is
   * used; with `enabled: false` there is no proxy at all.
   */
  proxy?: ProxyConfig;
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
   * lookup key. Other providers ignore it. When unset, the behaviour of each
   * command is unchanged (an unconfigured `review` still follows the CLI
   * default).
   */
  chatgptProject?: string;
}

export const DEFAULT_CONFIG: AppConfig = {
  defaultProvider: 'chatgpt',
  headless: true,
  profileMode: 'shared',
};

// ── CLI Option Types ────────────────────────────────────────────

export interface ChatOptions {
  prompt: string;
  provider?: ProviderName;
  model?: string;
  file?: string[];
  attach?: string[];
  copy?: boolean;
  dryRun?: boolean;
  headed?: boolean;
  headless?: boolean;
  timeoutMs?: number;
  /** Directory to save generated images. Defaults to session dir. */
  saveImages?: string;
  /** Override to use isolated (per-provider) profiles regardless of config. */
  isolatedProfile?: boolean;
  /** Named browser profile under ~/.10x-chat/profiles/<name>. */
  profile?: string;
  /** Start a new conversation instead of reusing the stored one. */
  newChat?: boolean;
}

// ── Research Types ──────────────────────────────────────────────

export interface ResearchOptions {
  prompt: string;
  provider?: ProviderName;
  headed?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Optional model/mode to select before activating research. */
  model?: string;
  saveDir?: string;
  attach?: string[];
  isolatedProfile?: boolean;
  /** Named browser profile under ~/.10x-chat/profiles/<name>. */
  profile?: string;
}

export interface ResearchResult {
  sessionId: string;
  provider: ProviderName;
  report: string;
  truncated: boolean;
  durationMs: number;
  savedPath?: string;
}

// ── Image Generation Types ──────────────────────────────────────

export interface ImageGenOptions {
  prompt: string;
  provider?: ProviderName;
  headed?: boolean;
  timeoutMs?: number;
  saveDir?: string;
  isolatedProfile?: boolean;
}

export interface ImageGenResult {
  sessionId: string;
  provider: ProviderName;
  images: GeneratedImage[];
  text: string;
  truncated: boolean;
  durationMs: number;
}
