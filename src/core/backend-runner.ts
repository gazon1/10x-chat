import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import { CHATGPT_DEFAULT_MODEL, CHATGPT_DEFAULT_TIMEOUT_MS } from '../backend/chatgpt-use.js';
import {
  type AiBackend,
  BackendError,
  type BackendFailure,
  type BackendFailureKind,
  type BackendOutcome,
  type BackendRequest,
  type BackendResponse,
  type BackendSubmission,
  SUBMISSIONS_OF_FAILURE,
} from '../backend/contract.js';
import { plainChatBackend, providerOfBackend } from '../backend/registry.js';
import { loadConfig } from '../config.js';
import { getSessionDir } from '../paths.js';
import { createSession, saveBundle, saveResponse, updateSession } from '../session/index.js';
import type { ChatOptions, GeneratedImage, ProviderName } from '../types.js';
import { buildBundle } from './bundle.js';
import { resolveAttachPaths } from './files.js';
import { setInterruptHandler } from './interrupt.js';
import { chatModel } from './model.js';
import { chatTimeoutMs } from './timeout.js';

/** The answer of a chat run. */
export interface ChatResult {
  sessionId: string;
  provider: ProviderName;
  /** The backend that answered the run — a backend run is not a provider run. */
  backend?: string;
  response: string;
  truncated: boolean;
  durationMs: number;
  /** Images generated in the response (with local paths if saved). */
  images?: GeneratedImage[];
  /** The provider conversation id, when the provider exposes one. */
  conversationId?: string;
}

/**
 * The dependencies of a chat run.
 *
 * The backend is the seam: a run without one uses the backend of the provider
 * — there is no browser path any more.
 */
export interface ChatDeps {
  /** The backend of the run — the one of the provider by default. */
  backend?: AiBackend;
}

/**
 * Run a chat through the backend of its provider.
 *
 * ChatGPT is served by the `chatgpt-use` backend: the CLI owns the window of
 * ChatGPT and the session it runs in. There is no second implementation of the
 * plain chat — a run that asks for another backend gets that one.
 */
export async function runChat(options: ChatOptions, deps: ChatDeps = {}): Promise<ChatResult> {
  const config = await loadConfig();
  const provider = options.provider ?? config.defaultProvider;
  const backend = deps.backend ?? plainChatBackend(provider);
  if (!backend) {
    throw new Error(`There is no backend that serves the provider '${provider}'.`);
  }
  return runBackendChat(options, backend);
}

/**
 * Run a chat through the backend contract.
 *
 * This is the application side of the seam: no page, no selector, no session
 * of a browser — only the request and the answer of the backend.
 *
 * The conversation of a run is bound to the backend: a backend that cannot
 * continue one refuses the request (`rejected`) instead of quietly starting a
 * new chat, and a backend that never reuses makes `--new-chat` a statement of
 * what already happens rather than a refusal.
 */
export async function runBackendChat(
  options: ChatOptions,
  backend: AiBackend,
): Promise<ChatResult> {
  const config = await loadConfig();
  // The provider of the run: the one the backend drives, the one of the
  // command, the default of the config file — never another one.
  const backendProvider = providerOfBackend(backend.name);
  // A backend that drives a provider cannot answer for another one: the
  // session of the run must not claim a provider that did not answer.
  if (options.provider && backendProvider && options.provider !== backendProvider) {
    throw new Error(
      `The backend '${backend.name}' drives ${backendProvider} — it cannot use the provider '${options.provider}'.`,
    );
  }
  const provider = options.provider ?? backendProvider ?? config.defaultProvider;

  // A capability the backend does not have is rejected, never ignored.
  if (options.attach && options.attach.length > 0 && !backend.capabilities.attachments) {
    throw new Error(`The backend '${backend.name}' does not support attachments.`);
  }
  const attachments =
    options.attach && options.attach.length > 0 ? await resolveAttachPaths(options.attach) : [];

  if (options.model && !backend.capabilities.modelSelection) {
    throw new Error(`The backend '${backend.name}' does not support model selection.`);
  }
  // An inherited default model must not be forced onto a backend that has no
  // model selection — only an explicit --model is rejected above. The order is
  // flag → config → the default of the provider.
  const model = backend.capabilities.modelSelection
    ? chatModel(options.model, config.defaultModel, CHATGPT_DEFAULT_MODEL)
    : undefined;

  // The timeout of a chat: the flag of the command, then the config file, then
  // the default of the provider.
  const timeoutMs = chatTimeoutMs(
    options.timeoutMs,
    config.defaultTimeoutMs,
    CHATGPT_DEFAULT_TIMEOUT_MS,
  );
  // The ChatGPT Project destination is ChatGPT-only. Other providers ignore it.
  const chatgptProject = provider === 'chatgpt' ? config.chatgptProject : undefined;
  if (chatgptProject && backend.name !== 'chatgpt-use') {
    throw new Error(
      `The backend '${backend.name}' cannot file a new ChatGPT conversation into a project. ` +
        `Use the chatgpt-use backend, or unset chatgptProject in ${chalk.dim('~/.10x-chat/config.json')}.`,
    );
  }

  const bundle = await buildBundle({ prompt: options.prompt, files: options.file });
  // The backend answers the run — the session records it, so the history
  // does not claim that a provider answered.
  const session = await createSession(provider, options.prompt, model, backend.name);
  try {
    await saveBundle(session.id, bundle);
  } catch (error) {
    // The run never started — the session must not stay 'pending'.
    await updateSession(session.id, { status: 'failed' });
    throw error;
  }

  // The images of the answer are saved by the backend itself: the downloader
  // of the browser path needed a page with the cookies.
  const saveDir = path.join(getSessionDir(session.id), 'images');
  try {
    await mkdir(saveDir, { recursive: true });
  } catch (error) {
    // The run never started — the session must not stay 'running'.
    await updateSession(session.id, { status: 'failed' });
    throw error;
  }
  await updateSession(session.id, { status: 'running' });

  console.log(chalk.dim(`Session: ${session.id}`));
  console.log(chalk.blue(`Backend: ${backend.name}`));

  // The output a streaming backend produces is kept: an answer that arrives
  // before the backend breaks belongs to the session.
  let streamed = '';
  const request: BackendRequest = {
    requestId: session.id,
    prompt: bundle,
    ...(model ? { model } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(chatgptProject ? { chatgptProject } : {}),
    saveDir,
    // The project context of the run: the directory of the developer is
    // the project of a plain chat. A backend that runs a program runs it
    // there — and the policy of the project of the run is what bounds it.
    cwd: process.cwd(),
    // The timeout of a chat: the flag of the command, then the config file.
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    // A streaming backend writes its answer while it is generated — the
    // same convention the browser providers use.
    onChunk: (chunk: string) => {
      streamed += chunk;
      process.stdout.write(chalk.dim(chunk));
    },
  };

  const startTime = Date.now();
  let outcome: BackendOutcome<BackendResponse>;
  // An interrupt must reach the backend, or the advertised `cancellation`
  // would only stop the local wait while the request keeps running. The
  // handler is removed when the run ends for any reason.
  const cancel = async (): Promise<void> => {
    // The run is over anyway: a cancel that cannot reach the backend must not
    // turn an interrupt into a crash.
    await backend.cancel(request.requestId, request).catch(() => undefined);
  };
  // A backend that cannot cancel has nothing to hand the interrupt to: the
  // command line leaves the process at once.
  const disposeInterrupt = backend.capabilities.cancellation
    ? setInterruptHandler(cancel)
    : () => {};
  try {
    outcome = await backend.ask(request);
  } catch (error) {
    // The output that arrived before the crash is saved — the same handling
    // as the partial output of a failure.
    if (streamed) {
      try {
        await saveResponse(session.id, streamed);
      } catch {
        // The output cannot be stored — the failure of the run is reported
        // anyway.
      }
    }
    // A backend that throws is a backend that failed: the session must not
    // stay 'running' forever.
    await updateSession(session.id, { status: 'failed', durationMs: Date.now() - startTime });
    throw error;
  } finally {
    // The request is over: an interrupt now has nothing to cancel.
    disposeInterrupt();
  }
  const durationMs = Date.now() - startTime;

  if (!outcome || typeof outcome !== 'object') {
    await updateSession(session.id, { status: 'failed', durationMs });
    throw new BackendError({
      kind: 'invalid_output',
      message: 'The backend answered without an outcome.',
      submission: 'unknown',
    });
  }

  if (!outcome.ok) {
    // A backend is an implementation of another program: its failure is
    // checked, not trusted. A malformed failure is a failure too.
    const failure = validFailure(outcome.failure);
    // The session leaves 'running' before anything else can fail: a stored
    // output that cannot be written must not keep the session alive.
    await updateSession(session.id, {
      status: failure.kind === 'timeout' ? 'timeout' : 'failed',
      durationMs,
    });
    // The answer that arrived before the failure belongs to the session —
    // otherwise the partial output of a timeout is lost. A backend that
    // streams its answer reports it in the chunks it wrote.
    const partial = failure.partialText ?? (streamed || undefined);
    if (partial) {
      try {
        await saveResponse(session.id, partial);
      } catch {
        // The output cannot be stored — the failure of the run is reported
        // anyway.
      }
    }
    throw new BackendError(failure);
  }

  const response = outcome.value;
  // A success without an answer is not an answer: the contract says a
  // failure is never an empty value — and an empty value is not a success.
  const invalid = invalidOutput(response, request.requestId, backend.capabilities.imageOutput);
  if (invalid) {
    await updateSession(session.id, { status: 'failed', durationMs });
    throw new BackendError(invalid);
  }
  try {
    await saveResponse(session.id, response.text);
  } catch (error) {
    // The answer cannot be stored — the session must not stay 'running'.
    await updateSession(session.id, { status: 'failed', durationMs });
    throw error;
  }
  await updateSession(session.id, {
    status: response.truncated ? 'timeout' : 'completed',
    durationMs,
  });

  return {
    sessionId: session.id,
    provider,
    backend: backend.name,
    response: response.text,
    truncated: response.truncated,
    durationMs,
    ...(response.conversationId ? { conversationId: response.conversationId } : {}),
    ...(response.images && response.images.length > 0 ? { images: response.images } : {}),
  };
}

/**
 * The failure of a successful response that cannot be used.
 *
 * An empty answer is an answer that did not arrive, and an answer of another
 * request belongs to another request — both are `invalid_output`.
 *
 * A backend is an implementation of another program: its answer is checked,
 * not trusted. The check never throws — a malformed answer is a failure, not
 * a crash of the run.
 */
function invalidOutput(
  response: BackendResponse,
  requestId: string,
  imageOutput: boolean,
): BackendFailure | undefined {
  if (!response || typeof response !== 'object') {
    return {
      kind: 'invalid_output',
      message: 'The backend answered without a response.',
      submission: 'unknown',
    };
  }
  const submission = submissionOf(response.submission);
  if (typeof response.text !== 'string') {
    return {
      kind: 'invalid_output',
      message: 'The backend answered without text.',
      submission,
    };
  }
  if (typeof response.truncated !== 'boolean') {
    return {
      kind: 'invalid_output',
      message: 'The backend answered without the state of the answer.',
      submission,
    };
  }
  // An answer means the request reached the model — a backend that claims
  // otherwise contradicts itself.
  if (submission !== 'submitted') {
    return {
      kind: 'invalid_output',
      message: `The backend answered with the submission state '${submission}'.`,
      submission,
    };
  }
  if (response.requestId !== requestId) {
    return {
      kind: 'invalid_output',
      message: `The backend answered the request '${response.requestId}' instead of '${requestId}'.`,
      submission,
    };
  }
  // The images of an answer are used by the caller: a malformed one is a
  // malformed answer.
  if (response.images !== undefined) {
    const malformed =
      !Array.isArray(response.images) ||
      response.images.some(
        (image) => !image || typeof image.url !== 'string' || image.url.trim() === '',
      );
    if (malformed) {
      return {
        kind: 'invalid_output',
        message: 'The backend answered with malformed images.',
        submission,
      };
    }
    // A backend that cannot produce images must not produce images: the
    // answer contradicts the capability the backend announced.
    if (!imageOutput && response.images.length > 0) {
      return {
        kind: 'invalid_output',
        message: 'The backend answered with images, but it does not support them.',
        submission,
      };
    }
  }
  const hasImages = Array.isArray(response.images) && response.images.length > 0;
  if (response.text.trim() === '' && !hasImages) {
    return {
      kind: 'invalid_output',
      message: 'The backend answered with an empty response.',
      submission,
    };
  }
  return undefined;
}

/**
 * The failure of a backend that could not be trusted.
 *
 * A malformed failure is not a reason to crash the run: it is a failure the
 * application cannot use — `invalid_output` — with the state the backend did
 * answer.
 */
function validFailure(failure: unknown): BackendFailure {
  if (!failure || typeof failure !== 'object') {
    return {
      kind: 'invalid_output',
      message: 'The backend failed without a failure.',
      submission: 'unknown',
    };
  }
  const value = failure as Partial<BackendFailure>;
  const kind = FAILURE_KINDS.includes(value.kind as BackendFailureKind)
    ? (value.kind as BackendFailureKind)
    : 'invalid_output';
  const message =
    typeof value.message === 'string' && value.message !== ''
      ? value.message
      : 'The backend failed without a message.';
  const partialText =
    typeof value.partialText === 'string' && value.partialText !== ''
      ? { partialText: value.partialText }
      : {};
  // The conversation of the answer belongs to the failure: a request that
  // reached the model and came back with an answer the backend could not use
  // names the conversation it answered in. The runner checks a failure of a
  // backend it does not trust, but it must not drop what the backend reported.
  const conversationId =
    typeof value.conversationId === 'string' && value.conversationId !== ''
      ? { conversationId: value.conversationId }
      : {};
  const upstreamKind =
    typeof value.upstreamKind === 'string' && value.upstreamKind !== ''
      ? { upstreamKind: value.upstreamKind }
      : {};
  const submission = submissionOf(value.submission);
  if (!SUBMISSIONS_OF_FAILURE[kind].includes(submission)) {
    // The failure contradicts itself: neither the kind nor the state can be
    // trusted, so the request is treated like one that may have run.
    return {
      kind: 'invalid_output',
      message: `The backend failed with the kind '${kind}' and the state '${submission}', which contradict each other. ${message}`,
      submission: 'unknown',
      ...partialText,
      ...conversationId,
      ...upstreamKind,
    };
  }
  return { kind, message, submission, ...partialText, ...conversationId, ...upstreamKind };
}

/**
 * The kinds of a failure the contract defines.
 *
 * Taken from the contract itself: a list copied by hand drifts the moment a
 * kind is added, and the drift turns a real failure into `invalid_output`.
 */
const FAILURE_KINDS = Object.keys(SUBMISSIONS_OF_FAILURE) as readonly BackendFailureKind[];

/** The submission state of a response — the state it claims, when it is one. */
function submissionOf(submission: unknown): BackendSubmission {
  return submission === 'not_submitted' || submission === 'submitted' || submission === 'unknown'
    ? submission
    : 'unknown';
}
