import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AiBackend,
  BackendCapabilities,
  BackendFailure,
  BackendFailureKind,
  BackendOutcome,
  BackendRequest,
  BackendResponse,
  BackendStatus,
  BackendSubmission,
} from './contract.js';
import { nodeProcessRunner, type ProcessResult, type ProcessRunner } from './process-runner.js';
import { createRequestQueue, getSharedRequestQueue, type RequestQueue } from './queue.js';

export type { ProcessResult, ProcessRunner };
export { nodeProcessRunner };

/**
 * The ChatGPT backend, driven by the `chatgpt-use` CLI.
 *
 * `chatgpt-use` owns the browser: it opens ChatGPT, sends the prompt and
 * reads the answer. This adapter only speaks the JSON envelope of the CLI and
 * maps it onto the backend contract — no DOM, no selector, no browser type.
 *
 * The rules that matter:
 *
 * - a request that may have reached ChatGPT is never sent again: the id of
 *   the request is the receipt of the CLI
 * - an unknown submission state is a failure of its own, never a retry
 * - the stdout of the CLI stays machine-readable, the diagnostics come from
 *   stderr
 */

/**
 * The size of one argument of a process.
 *
 * The kernel of Linux limits one argument of a process to 128 KiB
 * (`MAX_ARG_STRLEN`): a prompt that is bigger is refused with `E2BIG`
 * before the CLI ever sees it. The command line of Windows is smaller still
 * (32 767 characters), and the limit of the process is the smaller one of
 * the two. A prompt that does not fit travels through the stdin of the CLI
 * instead — the bundle of a review of a big change is bigger than the limit.
 */
const MAX_ARGUMENT_BYTES = 30_000;

/** The prompt that carries a request that travels through the stdin. */
const CONTEXT_PROMPT =
  'The request is in the context of this message. Follow it exactly: answer in the format it asks for, and nothing else.';

/**
 * The biggest prompt the CLI of ChatGPT reads from its stdin.
 *
 * The README of `chatgpt-use` 0.1.0 says it plainly: "Over 512 KiB also
 * fails before anything is sent." A prompt that is bigger is refused here,
 * with the reason in the message — the CLI would refuse it too, but as a
 * broken answer instead of as an input that never fits.
 */
const MAX_STDIN_BYTES = 512 * 1024;

/**
 * The name of a ChatGPT session.
 *
 * The name reaches the command line of the CLI, so it is checked here: an
 * empty name, a name that starts with a dash and a name with a space are read
 * as an option by the CLI, not as a session.
 */
const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The name of a session, when the CLI can take it. */
export function chatgptSessionName(session: string): string | undefined {
  return SESSION_NAME.test(session) ? session : undefined;
}

/**
 * The session of a request.
 *
 * `undefined` when the request asks for no session (the CLI uses its shared
 * one), `null` when the name is not one the CLI can take.
 */
function sessionOf(request: BackendRequest): string | null | undefined {
  const session = request.chatgptSession;
  if (session === undefined) return undefined;
  return chatgptSessionName(session) ?? null;
}

/** Whether a file can be read — the schema of a request is checked before the turn. */
async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** What the ChatGPT backend of `chatgpt-use` supports. */
export const CHATGPT_USE_CAPABILITIES: BackendCapabilities = Object.freeze({
  attachments: true,
  // The CLI answers in one piece: it has no stream of the answer.
  streaming: false,
  cancellation: true,
  // The CLI has no "continue this conversation" for `ask`.
  conversationReuse: false,
  modelSelection: true,
  imageOutput: false,
  // One ChatGPT session/window at a time per configured account/session.
  maxConcurrentRequests: 1,
});

/** The model a ChatGPT chat uses when nothing else is asked for. */
export const CHATGPT_DEFAULT_MODEL = 'Pro';

/**
 * The timeout of a ChatGPT turn when nothing else is asked for.
 *
 * Pro and Thinking need minutes, not seconds: a full PR review takes
 * ~11 min, and a shorter budget cuts the answer off mid-stream.
 */
export const CHATGPT_DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * The timeout of the cancel of a request.
 *
 * The cancel is a request of its own, and it is bounded: the queue waits for
 * it before it reports the outcome of the aborted request, so a cancel that
 * never answers would keep the process alive forever.
 */
export const CHATGPT_CANCEL_TIMEOUT_MS = 30 * 1000;

/**
 * The timeout of the receipt of a request.
 *
 * `status` reads a file of the CLI: it is a short call, and a call that never
 * answers would keep the process alive for nothing.
 */
export const CHATGPT_STATUS_TIMEOUT_MS = 30 * 1000;

/**
 * The whole bound of a turn of ChatGPT.
 *
 * The CLI has its own timeout for the turn; the bound of the process is that
 * timeout plus a minute for the parts around it (opening the browser).
 */
function turnTimeout(timeoutMs: number | undefined): number | undefined {
  return timeoutMs ? timeoutMs + 60_000 : undefined;
}

/** The resolved ChatGPT Project destination. */
export interface ResolvedChatgptProject {
  /** The project name as the CLI accepts it. */
  name: string;
  /** The project id (`g-p-…`) — the real identity under the name. */
  id: string;
}

/** The options of the backend. */
export interface ChatgptUseBackendOptions {
  /** The command of the CLI — the one on the PATH by default. */
  command?: string;
  /** The runner of the processes — the real one by default. */
  runner?: ProcessRunner;
  /** The `projects.json` of `chatgpt-use` — the name → id map. */
  projectsPath?: string;
  /**
   * Serialization boundary for this backend.
   *
   * By default, backends created in the same process with the same `command`
   * share a queue. That models one configured local `chatgpt-use` session per
   * CLI command. Pass an explicit queue to isolate tests or to model a separate
   * session boundary intentionally.
   */
  queue?: RequestQueue;
}

/** The name of the backend in the registry. */
export const CHATGPT_USE_BACKEND_NAME = 'chatgpt-use';

/** The CLI is not installed or cannot be started. */
const UNAVAILABLE: BackendFailure = {
  kind: 'unavailable',
  message: 'chatgpt-use could not be started.',
  submission: 'not_submitted',
};

/**
 * The kinds of a failure of the CLI and the kind of the contract they are.
 *
 * A kind that is not listed here is an unusable answer (`invalid_output`) —
 * the CLI is another program: its failure is mapped, never trusted.
 */
const FAILURE_KIND_OF: Record<string, BackendFailureKind> = {
  busy: 'busy',
  unavailable: 'unavailable',
  login_required: 'unavailable',
  session_unavailable: 'unavailable',
  page_blocked: 'unavailable',
  rate_limited: 'unavailable',
  not_submitted: 'unavailable',
  cancelled: 'cancelled',
  incomplete: 'timeout',
  duplicate_request: 'invalid_output',
  submit_unknown: 'unknown_submission',
  failed: 'invalid_output',
  error: 'invalid_output',
  // The statuses of `--output-schema`: the answer did not satisfy the schema
  // or was not JSON at all (the model answered, the value is unusable), and
  // the schema itself could not be used (the request never ran).
  schema_violation: 'invalid_output',
  unparseable: 'invalid_output',
  schema_error: 'rejected',
};

/** The state a failure of a kind claims. */
const SUBMISSION_OF_KIND: Record<BackendFailureKind, BackendSubmission> = {
  busy: 'not_submitted',
  unavailable: 'not_submitted',
  timeout: 'submitted',
  invalid_output: 'unknown',
  cancelled: 'submitted',
  unknown_submission: 'unknown',
  rejected: 'not_submitted',
};

/** The image types the CLI can upload. */
const IMAGE_TYPES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/** The levels of the composer of ChatGPT that the CLI knows. */
const MODEL_LEVELS = new Set(['instant', 'medium', 'high', 'extra high', 'pro', 'current']);

/**
 * The envelope of the CLI and the receipt of `status` — every field is
 * checked before it is used.
 */
interface Envelope {
  status?: unknown;
  request_id?: unknown;
  conversation_id?: unknown;
  result?: unknown;
  error?: unknown;
  /** The receipt of a request. */
  state?: unknown;
  outcome?: unknown;
  submitted?: unknown;
}

/**
 * Create the ChatGPT backend.
 *
 * The backend drives one ChatGPT session: the asks of one process run one
 * after the other. Another process that uses the same window is rejected by
 * the CLI itself (`--busy fail`) and becomes a `busy` failure.
 */
export function createChatgptUseBackend(options: ChatgptUseBackendOptions = {}): AiBackend {
  const command = options.command ?? CHATGPT_USE_BACKEND_NAME;
  const runner = options.runner ?? nodeProcessRunner;
  const projectsPath = options.projectsPath ?? chatgptUseProjectsPath();
  const capacity = CHATGPT_USE_CAPABILITIES.maxConcurrentRequests ?? 1;
  // Session boundary: same configured CLI command/session => same queue by
  // default. Two independent backend instances in one process targeting the
  // same configured chatgpt-use session must not open parallel slots. A custom
  // runner means a test/injected process boundary; it gets an isolated queue
  // unless an explicit queue is passed.
  const queue =
    options.queue ??
    (options.runner && options.runner !== nodeProcessRunner
      ? createRequestQueue(capacity)
      : getSharedRequestQueue(`chatgpt-use:${command}`, capacity));

  const queued = (
    request: BackendRequest,
    task: () => Promise<BackendOutcome<BackendResponse>>,
  ): Promise<BackendOutcome<BackendResponse>> =>
    queue.enqueue(request, task, {
      onActiveAbort: () => {
        // Best-effort: chatgpt-use supports cancellation; the running CLI may
        // also observe it. We never blindly retry unknown submissions. The
        // session of the request is kept — the conversation lives there.
        // The promise is returned: the queue waits for the cancel before it
        // reports the outcome, so the process may not leave while the cancel
        // of the external CLI is still running.
        const session = sessionOf(request);
        return run(
          [
            'cancel',
            effectiveId(request.requestId),
            // The cancel waits for the window instead of refusing it: the
            // abort kills the process of the request first, and the cancel
            // needs that window to stop the generation behind it.
            '--busy',
            'wait',
            ...(session ? ['--session', session] : []),
          ],
          { timeoutMs: CHATGPT_CANCEL_TIMEOUT_MS },
        )
          .then(() => undefined)
          .catch(() => undefined);
      },
    });

  /**
   * Run the CLI.
   *
   * `started` is false when the CLI could not be started at all — it is not
   * installed, or it cannot be executed.
   *
   * `timeoutMs` is the whole bound of the process: the runner kills the
   * process when it is over.
   */
  const run = async (
    args: string[],
    options: {
      /** The whole bound of the process. */
      timeoutMs?: number;
      input?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<{
    stdout: string;
    stderr: string;
    timedOut: boolean;
    started: boolean;
    cancelled?: boolean;
    /** The output of the CLI was cut off — it is not a whole answer. */
    truncated?: boolean;
    /** The group of the CLI was still alive when the run ended. */
    orphaned?: boolean;
  }> => {
    try {
      const result = await runner.run(command, args, {
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        started: true,
        ...(result.cancelled ? { cancelled: true } : {}),
        ...(result.truncated ? { truncated: true } : {}),
        ...(result.orphaned ? { orphaned: true } : {}),
      };
    } catch (error) {
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
        started: false,
      };
    }
  };

  /**
   * The note of a run whose cleanup is not confirmed.
   *
   * The group of the CLI outlived the SIGKILL: a subprocess of it may still be
   * running, and the user has to know it.
   */
  const orphanNote = (orphaned: boolean | undefined): string =>
    orphaned ? ' A subprocess of chatgpt-use may still be running.' : '';

  /** The state of a request the CLI reported. */
  const submissionOf = (value: unknown): BackendSubmission => {
    if (value === 'yes') return 'submitted';
    if (value === 'no') return 'not_submitted';
    return 'unknown';
  };

  /** The failure of an envelope of the CLI. */
  const failureOf = (envelope: Envelope, fallback: string): BackendFailure => {
    const error = isRecord(envelope.error) ? envelope.error : undefined;
    // An envelope without an error says nothing: the answer is unusable.
    if (!error) {
      return { kind: 'invalid_output', message: fallback, submission: 'unknown' };
    }
    const named = typeof error.kind === 'string' ? error.kind : '';
    // The status of the envelope is the fallback of the kind: a failure of
    // `--output-schema` arrives as a status (`schema_violation`,
    // `unparseable`, `schema_error`).
    const kind = named !== '' ? named : typeof envelope.status === 'string' ? envelope.status : '';
    const mapped = FAILURE_KIND_OF[kind] ?? 'invalid_output';
    const reported = submissionOf(error.submitted);
    const message =
      typeof error.message === 'string' && error.message.trim() !== '' ? error.message : fallback;
    // An unknown state is a failure of its own: the request may have run, so
    // it must not be sent again.
    if (reported === 'unknown') {
      return {
        kind: 'unknown_submission',
        message: `The submission state of the request is unknown: ${message}`,
        submission: 'unknown',
      };
    }
    // The state of a failure follows its kind: a busy backend is the only one
    // that may still be busy with the request.
    const submission =
      mapped === 'unknown_submission'
        ? 'unknown'
        : mapped === 'busy' || mapped === 'invalid_output'
          ? reported
          : SUBMISSION_OF_KIND[mapped];
    return { kind: mapped, message, submission };
  };

  /**
   * The text of an answer.
   *
   * Without a schema the CLI answers with the text of the reply. With a
   * schema it answers with the validated value itself — the text of the run
   * is the JSON of that value. A value is never scraped out of free text.
   */
  const textOf = (result: unknown, structured: boolean): string | undefined => {
    if (structured) {
      // A value of the schema may be `null` — it is a value, not an empty
      // answer. Only a missing result is no result.
      if (result === undefined) return undefined;
      return JSON.stringify(result);
    }
    if (isRecord(result) && typeof result.text === 'string') return result.text;
    return undefined;
  };

  /** The answer of a completed envelope. */
  const responseOf = (
    envelope: Envelope,
    request: BackendRequest,
  ): BackendOutcome<BackendResponse> => {
    const result = envelope.result;
    const text = textOf(result, request.outputSchemaPath !== undefined);
    if (typeof text !== 'string' || text.trim() === '') {
      return {
        ok: false,
        failure: {
          kind: 'invalid_output',
          message: 'chatgpt-use answered without a text.',
          submission: 'submitted',
        },
      };
    }
    const conversationId =
      typeof envelope.conversation_id === 'string' && envelope.conversation_id !== ''
        ? envelope.conversation_id
        : undefined;
    return {
      ok: true,
      value: {
        requestId: request.requestId,
        ...(conversationId ? { conversationId } : {}),
        text,
        markdown: text,
        ...(request.model ? { model: request.model } : {}),
        truncated: false,
        submission: 'submitted',
      },
    };
  };

  /** The outcome of an envelope of the CLI. */
  const outcomeOf = (
    envelope: Envelope,
    request: BackendRequest,
    effectiveId: string,
  ): BackendOutcome<BackendResponse> => {
    // The answer of another request is not the answer of this one.
    if (typeof envelope.request_id === 'string' && envelope.request_id !== effectiveId) {
      return {
        ok: false,
        failure: {
          kind: 'invalid_output',
          message: `chatgpt-use answered the request '${envelope.request_id}' instead of '${effectiveId}'.`,
          submission: 'unknown',
        },
      };
    }
    if (envelope.status === 'completed') {
      // An answer without the id of the request is an answer whose origin is
      // unknown: it is not the answer of this request.
      if (envelope.request_id !== effectiveId) {
        return {
          ok: false,
          failure: {
            kind: 'invalid_output',
            message: `chatgpt-use answered without the id of the request '${effectiveId}'.`,
            submission: 'unknown',
          },
        };
      }
      return responseOf(envelope, request);
    }
    return { ok: false, failure: failureOf(envelope, 'chatgpt-use did not answer.') };
  };

  /** The receipt id of the CLI for a request — the charset is checked below. */
  const effectiveId = (requestId: string): string => encodeId(requestId);

  /** The model of the request as the level of the composer of ChatGPT. */
  const modelArg = (model: string): string => {
    const normalized = model.trim().toLowerCase().replace(/\s+/g, ' ');
    if (MODEL_LEVELS.has(normalized)) return normalized;
    // A raw menu label of the picker ("GPT-5.5") is accepted as it is.
    return model.trim();
  };

  /** The attachments of the request: the images are uploaded, the rest is context. */
  const attachmentArgs = (attachments: string[]): string[] => {
    const args: string[] = [];
    for (const file of attachments) {
      const extension = file.slice(file.lastIndexOf('.')).toLowerCase();
      args.push(IMAGE_TYPES.has(extension) ? '--image' : '--file', file);
    }
    return args;
  };

  const ask = async (request: BackendRequest): Promise<BackendOutcome<BackendResponse>> => {
    // A conversation the CLI cannot continue is refused: `ask` always opens a
    // new chat, so answering here would silently drop the conversation the
    // caller asked for.
    if (request.conversationId && !CHATGPT_USE_CAPABILITIES.conversationReuse) {
      return {
        ok: false,
        failure: {
          kind: 'rejected',
          message: `chatgpt-use cannot continue the conversation '${request.conversationId}' — every ask starts a new chat.`,
          submission: 'not_submitted',
        },
      };
    }
    // The session and the schema are checked before the CLI is started: a
    // mistake of the caller must not cost a turn of the model.
    const session = sessionOf(request);
    if (session === null) {
      return {
        ok: false,
        failure: {
          kind: 'rejected',
          message: `The ChatGPT session '${request.chatgptSession}' is not a usable session name — it must start with a letter or a digit and hold only letters, digits, dots, dashes and underscores.`,
          submission: 'not_submitted',
        },
      };
    }
    const schema = request.outputSchemaPath;
    if (schema !== undefined && !(await isReadableFile(schema))) {
      return {
        ok: false,
        failure: {
          kind: 'rejected',
          message: `The JSON Schema '${schema}' cannot be read — the CLI would refuse the request anyway.`,
          submission: 'not_submitted',
        },
      };
    }
    let project: ResolvedChatgptProject | undefined;
    if (request.chatgptProject) {
      const resolved = await resolveChatgptProject(request.chatgptProject, projectsPath);
      if (!resolved.ok) return { ok: false, failure: resolved.failure };
      project = resolved.value;
    }
    const id = effectiveId(request.requestId);
    // A prompt that does not fit into one argument of a process travels
    // through the stdin of the CLI: the kernel refuses a bigger argument
    // with `E2BIG` before the CLI sees it.
    const throughStdin = Buffer.byteLength(request.prompt) > MAX_ARGUMENT_BYTES;
    if (throughStdin && Buffer.byteLength(request.prompt) > MAX_STDIN_BYTES) {
      // The CLI reads at most 512 KiB from its stdin and refuses anything
      // bigger before it sends it: the request is refused here, with the
      // reason, instead of being sent to fail as a broken answer.
      return {
        ok: false,
        failure: {
          kind: 'rejected',
          message: `The prompt is ${Buffer.byteLength(request.prompt)} bytes — chatgpt-use reads at most 512 KiB (${MAX_STDIN_BYTES} bytes) from its stdin, and a bigger prompt is refused before anything is sent.`,
          submission: 'not_submitted',
        },
      };
    }
    const args = [
      'ask',
      '--json',
      // The id is the receipt of the request: it is looked up by `status`,
      // `resume` and `cancel` — and it is never sent twice.
      '--request-id',
      id,
      // Another run uses the ChatGPT window: it fails at once instead of
      // waiting for the window — the busy policy of this backend.
      '--busy',
      'fail',
      // The prompt is an argument: the stdin is never read as a context. A
      // prompt that is too big for an argument is read from the stdin.
      ...(throughStdin ? ['--stdin'] : ['--no-stdin']),
      ...(session ? ['--session', session] : []),
      ...(schema ? ['--output-schema', schema] : []),
      ...(request.model ? ['--model', modelArg(request.model)] : []),
      ...(project ? ['--project', project.name] : []),
      ...(request.timeoutMs ? ['--timeout', String(Math.ceil(request.timeoutMs / 1000))] : []),
      ...attachmentArgs(request.attachments ?? []),
      // The prompt is a positional argument: `--` keeps a prompt that starts
      // with a dash out of the options.
      '--',
      throughStdin ? CONTEXT_PROMPT : request.prompt,
    ];
    const result = await run(args, {
      timeoutMs: turnTimeout(request.timeoutMs),
      ...(throughStdin ? { input: request.prompt } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    });
    if (!result.started) {
      return { ok: false, failure: { ...UNAVAILABLE, message: result.stderr } };
    }
    if (result.cancelled || request.signal?.aborted) {
      return {
        ok: false,
        failure: {
          kind: 'cancelled',
          message: `The request '${request.requestId}' was cancelled.${orphanNote(result.orphaned)}`,
          submission: 'submitted',
        },
      };
    }
    if (result.timedOut) {
      return {
        ok: false,
        failure: {
          kind: 'unknown_submission',
          message: `chatgpt-use did not finish in time — the request may have reached ChatGPT.${orphanNote(result.orphaned)}`,
          submission: 'unknown',
        },
      };
    }
    // A cut output is not a whole envelope: the answer that was cut off may
    // be half of one, and a half of an envelope is no answer.
    if (result.truncated) {
      return {
        ok: false,
        failure: {
          kind: 'invalid_output',
          message: 'The answer of chatgpt-use was cut off — it is not a whole envelope.',
          submission: 'submitted',
        },
      };
    }
    const envelope = parseJson(result.stdout);
    if (!envelope) {
      return {
        ok: false,
        failure: {
          kind: 'invalid_output',
          message: `chatgpt-use did not answer with an envelope: ${lastLine(result.stderr)}`,
          submission: 'unknown',
        },
      };
    }
    const outcome = outcomeOf(envelope, request, id);
    return outcome;
  };

  const resume = async (request: BackendRequest): Promise<BackendOutcome<BackendResponse>> => {
    const id = effectiveId(request.requestId);
    // A resume waits for the reply of the request in the session it was sent
    // in: the session and the schema of the request are kept.
    const session = sessionOf(request);
    if (session === null) {
      return {
        ok: false,
        failure: {
          kind: 'rejected',
          message: `The ChatGPT session '${request.chatgptSession}' is not a usable session name — it must start with a letter or a digit and hold only letters, digits, dots, dashes and underscores.`,
          submission: 'not_submitted',
        },
      };
    }
    const schema = request.outputSchemaPath;
    // `resume` waits for the reply of the request on the server — the prompt
    // is not sent again.
    const result = await run(
      [
        'resume',
        id,
        // The busy policy of the backend: the window is not waited for.
        '--busy',
        'fail',
        ...(session ? ['--session', session] : []),
        ...(schema ? ['--output-schema', schema] : []),
        ...(request.model ? ['--model', modelArg(request.model)] : []),
        ...(request.timeoutMs ? ['--timeout', String(Math.ceil(request.timeoutMs / 1000))] : []),
      ],
      {
        timeoutMs: turnTimeout(request.timeoutMs),
        ...(request.signal ? { signal: request.signal } : {}),
      },
    );
    if (!result.started) {
      return { ok: false, failure: { ...UNAVAILABLE, message: result.stderr } };
    }
    if (result.cancelled || request.signal?.aborted) {
      return {
        ok: false,
        failure: {
          kind: 'cancelled',
          message: `The request '${request.requestId}' was cancelled.${orphanNote(result.orphaned)}`,
          submission: 'submitted',
        },
      };
    }
    if (result.timedOut) {
      return {
        ok: false,
        failure: {
          kind: 'unknown_submission',
          message: `chatgpt-use did not finish in time — the request may have reached ChatGPT.${orphanNote(result.orphaned)}`,
          submission: 'unknown',
        },
      };
    }
    // A cut output is not a whole envelope: the answer that was cut off may
    // be half of one, and a half of an envelope is no answer.
    if (result.truncated) {
      return {
        ok: false,
        failure: {
          kind: 'invalid_output',
          message: 'The answer of chatgpt-use was cut off — it is not a whole envelope.',
          submission: 'submitted',
        },
      };
    }
    const envelope = parseJson(result.stdout);
    if (!envelope) {
      // The CLI does not know the request: it was never submitted by it — the
      // same state `status` reports for a request without a receipt.
      if (/no receipt|unknown request/i.test(result.stderr)) {
        return {
          ok: false,
          failure: {
            kind: 'invalid_output',
            message: `chatgpt-use does not know the request '${request.requestId}' — it was never submitted.`,
            submission: 'not_submitted',
          },
        };
      }
      return {
        ok: false,
        failure: {
          kind: 'invalid_output',
          message: `chatgpt-use did not answer with an envelope: ${lastLine(result.stderr)}`,
          submission: 'unknown',
        },
      };
    }
    return outcomeOf(envelope, request, id);
  };

  return {
    name: CHATGPT_USE_BACKEND_NAME,
    capabilities: CHATGPT_USE_CAPABILITIES,

    ask: (request) => queued(request, () => ask(request)),

    resume: (request) => queued(request, () => resume(request)),

    status: async (requestId: string): Promise<BackendStatus> => {
      const id = effectiveId(requestId);
      const result = await run(['status', id], { timeoutMs: CHATGPT_STATUS_TIMEOUT_MS });
      if (!result.started) return { requestId, submission: 'unknown' };
      // A cut receipt is not a whole receipt: what it says is unknown.
      if (result.truncated) return { requestId, submission: 'unknown' };
      const receipt = parseJson(result.stdout);
      if (!receipt) {
        // No receipt: the request was never submitted by this backend.
        if (/no receipt/i.test(result.stderr)) return { requestId, submission: 'not_submitted' };
        return { requestId, submission: 'unknown' };
      }
      // The receipt of another request is not the receipt of this one.
      if (receipt.request_id !== id) {
        return { requestId, submission: 'unknown' };
      }
      const state = typeof receipt.state === 'string' ? receipt.state : '';
      const outcome = typeof receipt.outcome === 'string' ? receipt.outcome : '';
      const error = isRecord(receipt.error) ? receipt.error : undefined;
      const errorKind = typeof error?.kind === 'string' ? error.kind : '';
      const cancelled =
        state === 'cancelled' || outcome === 'cancelled' || errorKind === 'cancelled';
      const conversationId =
        typeof receipt.conversation_id === 'string' && receipt.conversation_id !== ''
          ? receipt.conversation_id
          : undefined;
      return {
        requestId,
        submission: submissionOf(receipt.submitted),
        ...(cancelled ? { cancelled: true } : {}),
        ...(conversationId ? { conversationId } : {}),
      };
    },

    cancel: async (
      requestId: string,
      request?: BackendRequest,
    ): Promise<BackendOutcome<{ cancelled: boolean }>> => {
      const id = effectiveId(requestId);
      // The cancel looks for the conversation of the request: it needs the
      // session the request was sent in.
      const session = request ? sessionOf(request) : undefined;
      const result = await run(
        [
          'cancel',
          id,
          // The cancel waits for the window instead of refusing it: it needs
          // that window to stop the generation behind the request.
          '--busy',
          'wait',
          ...(session ? ['--session', session] : []),
        ],
        { timeoutMs: CHATGPT_CANCEL_TIMEOUT_MS },
      );
      if (!result.started) {
        return { ok: false, failure: { ...UNAVAILABLE, message: result.stderr } };
      }
      // A cancel that hangs is a cancel that did not happen: the answer of the
      // CLI is unknown, and the request may still be alive.
      if (result.timedOut) {
        return {
          ok: false,
          failure: {
            kind: 'timeout',
            message: `chatgpt-use did not cancel the request '${id}' within ${CHATGPT_CANCEL_TIMEOUT_MS} ms.`,
            submission: 'submitted',
          },
        };
      }
      // A cut output is not a whole envelope: the cancel that was cut off
      // says nothing about the request.
      if (result.truncated) {
        return {
          ok: false,
          failure: {
            kind: 'invalid_output',
            message: 'The answer of chatgpt-use was cut off — it is not a whole envelope.',
            submission: 'unknown',
          },
        };
      }
      const envelope = parseJson(result.stdout);
      if (!envelope) {
        return {
          ok: false,
          failure: {
            kind: 'invalid_output',
            message: `chatgpt-use did not answer with an envelope: ${lastLine(result.stderr)}`,
            submission: 'unknown',
          },
        };
      }
      // The answer of another request is not the answer of this one.
      if (envelope.request_id !== id) {
        return {
          ok: false,
          failure: {
            kind: 'invalid_output',
            message: `chatgpt-use answered the request '${envelope.request_id}' instead of '${id}'.`,
            submission: 'unknown',
          },
        };
      }
      if (envelope.status === 'cancelled') return { ok: true, value: { cancelled: true } };
      if (envelope.status === 'already_finished') return { ok: true, value: { cancelled: false } };
      return { ok: false, failure: failureOf(envelope, 'chatgpt-use did not cancel the request.') };
    },
  };
}

/** The `~/.chatgpt-use/projects.json` path — the name → id map the CLI uses. */
export function chatgptUseProjectsPath(): string {
  return path.join(os.homedir(), '.chatgpt-use', 'projects.json');
}

/** Read the name → id map of `chatgpt-use`. */
export async function readChatgptUseProjects(
  filePath = chatgptUseProjectsPath(),
): Promise<Record<string, string>> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return {};
    throw new Error(
      `Cannot read ChatGPT Projects map ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Cannot read ChatGPT Projects map ${filePath}: not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Cannot read ChatGPT Projects map ${filePath}: expected an object`);
  }
  const out: Record<string, string> = Object.create(null);
  for (const [name, id] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof id === 'string' && id.trim()) out[name] = id;
  }
  return out;
}

/** Resolve a configured project name to its id through `projects.json`. */
export async function resolveChatgptProject(
  name: string,
  filePath = chatgptUseProjectsPath(),
): Promise<BackendOutcome<ResolvedChatgptProject>> {
  const trimmed = name.trim();
  if (!trimmed) {
    return {
      ok: false,
      failure: {
        kind: 'rejected',
        message: 'The ChatGPT Project name is empty.',
        submission: 'not_submitted',
      },
    };
  }
  let projects: Record<string, string>;
  try {
    projects = await readChatgptUseProjects(filePath);
  } catch (error) {
    return {
      ok: false,
      failure: {
        kind: 'unavailable',
        message: error instanceof Error ? error.message : String(error),
        submission: 'not_submitted',
      },
    };
  }
  const id = Object.hasOwn(projects, trimmed) ? projects[trimmed] : undefined;
  if (!id) {
    const known = Object.keys(projects)
      .filter((key) => /^g-p-/.test(projects[key] ?? ''))
      .slice(0, 8);
    const hint = known.length > 0 ? ` Known project names: ${known.join(', ')}.` : '';
    return {
      ok: false,
      failure: {
        kind: 'rejected',
        message:
          `ChatGPT Project "${trimmed}" is not in ${filePath}. ` +
          `The configured value must be the project name as it appears in that file; ` +
          `an unknown name would make chatgpt-use create a project instead of using the one you meant.` +
          hint,
        submission: 'not_submitted',
      },
    };
  }
  return { ok: true, value: { name: trimmed, id } };
}

/**
 * The receipt id of a request for the CLI.
 *
 * The CLI accepts letters, digits, `.`, `_` and `-`. Every other byte is escaped
 * as `_` and its hex code, so two different request ids never share a
 * receipt: the escape is reversible, so `a/b` and `a_2Fb` stay apart.
 *
 * An id that is empty or too long for the CLI becomes a hash of it — the
 * receipt of a request is unique, not readable. The hash carries a trailing
 * `_`, which the escape above never produces: the two names cannot collide.
 */
function encodeId(requestId: string): string {
  let encoded = '';
  for (const byte of Buffer.from(requestId, 'utf8')) {
    const char = String.fromCharCode(byte);
    encoded += /[A-Za-z0-9.-]/.test(char) ? char : `_${byte.toString(16).padStart(2, '0')}`;
  }
  if (encoded !== '' && encoded.length <= MAX_ID_LENGTH) return encoded;
  // The escape never ends with `_` — the hash is in a namespace of its own.
  return `${createHash('sha256').update(requestId).digest('hex')}_`;
}

/** The longest id the CLI accepts. */
const MAX_ID_LENGTH = 128;

/** The JSON of the stdout of the CLI — undefined when it is not JSON. */
function parseJson(stdout: string): Envelope | undefined {
  try {
    const parsed: unknown = JSON.parse(stdout);
    return isRecord(parsed) ? (parsed as Envelope) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a value is an object with fields. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The last line of the stderr of the CLI — the diagnostic of a failure. */
function lastLine(stderr: string): string {
  const lines = stderr
    .trim()
    .split('\n')
    .filter((line) => line.trim() !== '');
  return lines.length > 0 ? (lines[lines.length - 1] as string).trim() : 'no output';
}
