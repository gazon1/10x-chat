import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
import { getSharedRequestQueue, type RequestQueue } from './queue.js';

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
  // The CLI validates the answer against the schema of the request and
  // returns the validated value.
  structuredOutput: true,
  // The CLI drives the session the request names.
  sessionSelection: true,
  // One ChatGPT session/window at a time per configured account/session.
  maxConcurrentRequests: 1,
});

/** The resolved ChatGPT Project destination. */
export interface ResolvedChatgptProject {
  /** The project name as the CLI accepts it. */
  name: string;
  /** The project id (`g-p-…`) — the real identity under the name. */
  id: string;
}

/** Verifies that a newly created conversation landed in the configured project. */
export type ProjectMembershipVerifier = (
  conversationId: string,
  project: ResolvedChatgptProject,
) => Promise<BackendFailure | undefined>;

/** The options of the backend. */
export interface ChatgptUseBackendOptions {
  /** The command of the CLI — the one on the PATH by default. */
  command?: string;
  /** The runner of the processes — the real one by default. */
  runner?: ProcessRunner;
  /**
   * Verifies that a newly created conversation is in the configured project.
   *
   * The default reads the project page through a browser and checks the
   * project's Chats list — the primary membership signal from
   * `docs/chatgpt-projects.md`. Tests inject a fake.
   */
  verifyProjectMembership?: ProjectMembershipVerifier;
  /** The `projects.json` of `chatgpt-use` — the name → id map. */
  projectsPath?: string;
  /**
   * Serialization boundary for this backend.
   *
   * By default, backends created in the same process with the same `accountKey`
   * share a queue. That models one ChatGPT account: the account runs one turn
   * at a time, whatever command the CLI is called by and whatever runner
   * drives it. Pass an explicit queue to isolate tests or to model a separate
   * session boundary intentionally.
   */
  queue?: RequestQueue;
  /**
   * The identity of the ChatGPT account the requests of this backend use.
   *
   * The account is the boundary of the concurrency, not the spelling of the
   * command: two spellings of one CLI (`chatgpt-use`, an absolute path, an
   * alias) drive one account, and two backends of one account must never open
   * a second slot. Two accounts are two keys.
   */
  accountKey?: string;
}

/** The name of the backend in the registry. */
export const CHATGPT_USE_BACKEND_NAME = 'chatgpt-use';

/**
 * The account of the default `chatgpt-use` installation.
 *
 * The CLI drives the ChatGPT account of its own browser; there is no second
 * account to configure, so every backend of the CLI shares one queue.
 */
export const CHATGPT_USE_ACCOUNT_KEY = 'chatgpt-use:account';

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
  // The reply was cut off before it was complete.
  incomplete: 'timeout',
  // Schema-related: the model answered, but the structured output contract
  // was not satisfied. Never retried blindly — the request reached ChatGPT.
  schema_violation: 'invalid_output',
  schema_error: 'invalid_output',
  unparseable: 'invalid_output',
  duplicate_request: 'invalid_output',
  submit_unknown: 'unknown_submission',
  failed: 'invalid_output',
  error: 'invalid_output',
};

/** Upstream kinds that mean the schema contract was not satisfied. */
const SCHEMA_FAILURE_KINDS = new Set(['schema_violation', 'schema_error', 'unparseable']);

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

/**
 * The keys of the envelope that carry a validated value.
 *
 * The CLI of 0.1.0 puts the validated value into `result` itself — the record
 * of the envelope *is* the value. The wrapper keys are accepted defensively,
 * because the older shape of the envelope (`result.text`) is what the help of
 * of the CLI describes for the plain `--json` mode.
 */
const VALUE_KEYS = ['structured', 'value', 'text'] as const;

/** The image types the CLI can upload. */
const IMAGE_TYPES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

/** The levels of the composer of ChatGPT that the CLI knows. */
const MODEL_LEVELS = new Set(['instant', 'medium', 'high', 'extra high', 'pro', 'current']);

/**
 * Whether the value carries a control character.
 *
 * The whole C0 range (the tab, the line break and the escape are in it), the
 * delete and the C1 range: none of them belongs to a session id or to a path.
 * The characters are counted instead of matched — a pattern of control
 * characters is a pattern that no reader can see.
 */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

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
  const verifyMembership = options.verifyProjectMembership ?? verifyChatgptProjectMembership;
  const capacity = CHATGPT_USE_CAPABILITIES.maxConcurrentRequests ?? 1;
  // Session boundary: the ChatGPT account, not the command. The account runs
  // one turn at a time, so two backend instances in one process that drive one
  // account must not open parallel slots — whatever the command is called and
  // whatever runner drives it. An explicit queue models a separate boundary.
  const queue =
    options.queue ?? getSharedRequestQueue(options.accountKey ?? CHATGPT_USE_ACCOUNT_KEY, capacity);

  const queued = (
    request: BackendRequest,
    task: () => Promise<BackendOutcome<BackendResponse>>,
  ): Promise<BackendOutcome<BackendResponse>> =>
    queue.enqueue(request, task, {
      onActiveAbort: () => {
        // Best-effort: chatgpt-use supports cancellation; the running CLI may
        // also observe it. We never blindly retry unknown submissions.
        const session =
          request.chatgptSession !== undefined
            ? (() => {
                try {
                  return safeCliValue('chatgptSession', request.chatgptSession);
                } catch {
                  return undefined;
                }
              })()
            : undefined;
        void run([
          'cancel',
          effectiveId(request.requestId),
          ...(session ? ['--session', session] : []),
        ]).catch(() => undefined);
      },
    });

  /**
   * Run the CLI.
   *
   * `started` is false when the CLI could not be started at all — it is not
   * installed, or it cannot be executed.
   */
  const run = async (
    args: string[],
    timeoutMs?: number,
    input?: string,
    signal?: AbortSignal,
  ): Promise<{
    stdout: string;
    stderr: string;
    timedOut: boolean;
    started: boolean;
    exitCode: number | null;
    cancelled?: boolean;
  }> => {
    try {
      const result = await runner.run(command, args, {
        // The CLI has its own timeout for the turn; this one is the backstop
        // for the parts around it (opening the browser).
        ...(timeoutMs ? { timeoutMs: timeoutMs + 60_000 } : {}),
        ...(input !== undefined ? { input } : {}),
        ...(signal ? { signal } : {}),
      });
      return {
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: result.timedOut,
        exitCode: result.code,
        started: true,
        ...(result.cancelled ? { cancelled: true } : {}),
      };
    } catch (error) {
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
        exitCode: null,
        started: false,
      };
    }
  };

  /**
   * Whether an inspection of the CLI produced a trustworthy result.
   *
   * The output of a probe that failed, that timed out or that was cancelled
   * is not the output of the CLI — it is the output of a program that did not
   * answer. A probe is read only when the process started, exited with the
   * code 0, did not time out and was not cancelled.
   */
  const inspected = (result: {
    started: boolean;
    exitCode: number | null;
    timedOut: boolean;
    cancelled?: boolean;
  }): boolean => result.started && result.exitCode === 0 && !result.timedOut && !result.cancelled;

  const versionCache: { promise?: Promise<string | null> } = {};
  const versionText = async (): Promise<string | null> => {
    if (versionCache.promise) return versionCache.promise;
    const pending = (async () => {
      const result = await run(['--version'], 15_000);
      if (!inspected(result)) return null;
      const text = `${result.stdout}\n${result.stderr}`.trim();
      return text === '' ? null : text;
    })();
    versionCache.promise = pending;
    const version = await pending;
    // Only a successful inspection is remembered: a probe that failed is
    // probed again, so a CLI that was fixed in the meantime is seen.
    if (version === null) versionCache.promise = undefined;
    return version;
  };

  // Issue #125: verify installed chatgpt-use is a supported/pinned CLI version.
  // 0.1.x is the supported line for this adapter contract (flag syntax + JSON
  // envelope including schema statuses and validated structured result).
  const SUPPORTED_VERSION = /^chatgpt-use\s+0\.1\.\d+(?:[+-].*)?$/i;
  const ensureSupportedVersion = async (
    subcommand: 'ask' | 'resume' | 'cancel',
  ): Promise<BackendFailure | undefined> => {
    const version = await versionText();
    const firstLine = version?.split('\n')[0]?.trim() ?? '';
    // The version is established, never assumed: a CLI that does not report
    // one is a CLI whose envelope was not verified, and a request that needs a
    // flag of it is refused instead of being sent to an unknown program.
    if (firstLine === '') {
      return {
        kind: 'rejected',
        submission: 'not_submitted',
        message:
          `Could not read the version of the installed chatgpt-use CLI, so the compatibility ` +
          `of \`${subcommand}\` could not be established. ` +
          'Run `chatgpt-use --version` and install a supported chatgpt-use 0.1.x release.',
      };
    }
    if (SUPPORTED_VERSION.test(firstLine)) return undefined;
    return {
      kind: 'rejected',
      submission: 'not_submitted',
      message:
        `The installed chatgpt-use CLI version is not supported for ${subcommand}. ` +
        `Detected \`${firstLine}\`. ` +
        'Install a supported chatgpt-use 0.1.x release and re-run `chatgpt-use --version`.',
    };
  };

  const helpCache = new Map<string, Promise<string | null>>();
  const helpText = async (subcommand: 'ask' | 'resume' | 'cancel'): Promise<string | null> => {
    const cached = helpCache.get(subcommand);
    if (cached) return cached;
    const pending = (async () => {
      const result = await run([subcommand, '--help'], 15_000);
      if (!inspected(result)) return null;
      const text = `${result.stdout}\n${result.stderr}`;
      return text.trim() === '' ? null : text;
    })();
    helpCache.set(subcommand, pending);
    const help = await pending;
    // Only a successful inspection is remembered: a probe that failed or that
    // timed out is probed again by the next request.
    if (help === null) helpCache.delete(subcommand);
    return help;
  };

  const compatibilityFailure = (
    subcommand: 'ask' | 'resume' | 'cancel',
    flags: string[],
    help: string | null,
  ): BackendFailure => {
    const versionHint =
      'Run `chatgpt-use --version` and upgrade to a supported chatgpt-use 0.1.x CLI.';
    const missing = flags.join(', ');
    const detail = help
      ? ` Installed CLI help for \`${command} ${subcommand} --help\` did not advertise ${missing}.`
      : ` Could not read \`${command} ${subcommand} --help\` to verify ${missing}.`;
    return {
      kind: 'rejected',
      submission: 'not_submitted',
      message:
        `The installed chatgpt-use CLI does not support required flag(s) for ${subcommand}: ${missing}.` +
        detail +
        ` ${versionHint}`,
    };
  };

  /**
   * Whether the help of the CLI advertises a flag.
   *
   * The flag is a whole option, not a prefix of one: a help that offers
   * `--session-id` does not offer `--session`, and a substring check would
   * accept it and let the request fail inside the CLI instead of with an
   * actionable compatibility diagnostic.
   */
  const advertisesFlag = (help: string, flag: string): boolean => {
    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(^|[\\s"'\`(])${escaped}(?![\\w-])`).test(help);
  };

  const ensureFlagsSupported = async (
    subcommand: 'ask' | 'resume' | 'cancel',
    flags: string[],
  ): Promise<BackendFailure | undefined> => {
    if (flags.length === 0) return undefined;
    const help = await helpText(subcommand);
    if (help) {
      const missing = flags.filter((flag) => !advertisesFlag(help, flag));
      if (missing.length > 0) {
        return compatibilityFailure(subcommand, missing, help);
      }
    }
    // Help unavailable or flags advertised: verify CLI version is a supported
    // 0.1.x line so we don't silently accept an incompatible JSON/schema
    // envelope. When version is undetermined and help was unavailable, report
    // the actionable "could not read help" diagnostic.
    const versionFailure = await ensureSupportedVersion(subcommand);
    if (versionFailure) return versionFailure;
    if (!help) return compatibilityFailure(subcommand, flags, null);
    return undefined;
  };

  /** The state of a request the CLI reported. */
  const submissionOf = (value: unknown): BackendSubmission => {
    if (value === 'yes') return 'submitted';
    if (value === 'no') return 'not_submitted';
    return 'unknown';
  };

  /**
   * The conversation of an envelope of the CLI.
   *
   * The conversation is the unit of the history of the model: an answer that
   * the backend could not use still came from a conversation, and a caller
   * that audits the isolation of the stages must see it.
   */
  const conversationIdOf = (envelope: Envelope): string | undefined =>
    typeof envelope.conversation_id === 'string' && envelope.conversation_id !== ''
      ? envelope.conversation_id
      : undefined;

  /** The failure of an envelope of the CLI. */
  const failureOf = (envelope: Envelope, fallback: string): BackendFailure => {
    const error = isRecord(envelope.error) ? envelope.error : undefined;
    const conversationId = conversationIdOf(envelope);
    // An envelope without an error says nothing: the answer is unusable.
    if (!error) {
      return {
        kind: 'invalid_output',
        message: fallback,
        submission: 'unknown',
        ...(conversationId ? { conversationId } : {}),
      };
    }
    const kind = typeof error.kind === 'string' ? error.kind : '';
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
        ...(kind ? { upstreamKind: kind } : {}),
        ...(conversationId ? { conversationId } : {}),
      };
    }
    // The state of a failure follows its kind: a busy backend is the only one
    // that may still be busy with the request. A cancellation and an invalid
    // output keep the state the CLI reported: a request that was cancelled
    // before it was submitted must not be treated as one that reached the
    // model.
    const submission =
      mapped === 'unknown_submission'
        ? 'unknown'
        : mapped === 'busy' || mapped === 'invalid_output' || mapped === 'cancelled'
          ? reported
          : SUBMISSION_OF_KIND[mapped];
    return {
      kind: mapped,
      message,
      submission,
      ...(kind ? { upstreamKind: kind } : {}),
      // The conversation of a failure is the conversation of its answer: it
      // means something only when the request reached the model. A request
      // that was never submitted has no answer and no conversation.
      ...(submission !== 'not_submitted' && conversationId ? { conversationId } : {}),
    };
  };

  /** The answer of a completed envelope. */
  const responseOf = async (
    envelope: Envelope,
    request: BackendRequest,
  ): Promise<BackendOutcome<BackendResponse>> => {
    const result = isRecord(envelope.result) ? envelope.result : undefined;
    const hasResultRecord = result !== undefined;
    const conversationId = conversationIdOf(envelope);

    // The upstream CLI (0.1.0) reports the validated output-schema value in
    // `result` itself — the record of the envelope is the value. The wrapper
    // keys are accepted defensively for forward compatibility. When the
    // upstream-validated value arrives as a JSON string, decode it as
    // structured data; do not scrape/repair free-form markdown or prose.
    if (request.outputSchema) {
      const contract = await schemaContractOf(request.outputSchema);
      const raw = validatedValueOf(envelope.result, contract);
      if (raw === undefined) {
        return {
          ok: false,
          failure: {
            kind: 'invalid_output',
            message:
              'chatgpt-use completed with --output-schema but the envelope has no structured result.',
            submission: 'submitted',
            ...(conversationId ? { conversationId } : {}),
          },
        };
      }
      let structuredValue: unknown = raw;
      // A string that holds a JSON document is the document — unless the
      // schema declares the value to be a string, and then the string is the
      // validated answer and is never rewritten.
      if (typeof raw === 'string' && !declaresString(contract)) {
        const trimmed = raw.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try {
            structuredValue = JSON.parse(trimmed) as unknown;
          } catch {
            return {
              ok: false,
              failure: {
                kind: 'invalid_output',
                upstreamKind: 'unparseable',
                message:
                  'chatgpt-use completed with --output-schema but the structured result is not valid JSON.',
                submission: 'submitted',
                ...(conversationId ? { conversationId } : {}),
              },
            };
          }
        }
      }
      const rendered =
        typeof structuredValue === 'string'
          ? structuredValue
          : JSON.stringify(structuredValue, null, 2);
      return {
        ok: true,
        value: {
          requestId: request.requestId,
          ...(conversationId ? { conversationId } : {}),
          text: rendered,
          markdown: rendered,
          ...(request.model ? { model: request.model } : {}),
          truncated: false,
          submission: 'submitted',
          structured: structuredValue,
        },
      };
    }

    const text = result?.text;
    const hasText = typeof text === 'string' && text.trim() !== '';
    const structured = hasResultRecord ? (result as Record<string, unknown>).structured : undefined;
    const hasStructured = structured !== undefined;
    if (!hasText) {
      // Upstream may return structured output even when no schema was asked
      // for (future-proofing). Keep it usable as text, but do not invent text.
      if (hasStructured) {
        const rendered =
          typeof structured === 'string' ? structured : JSON.stringify(structured, null, 2);
        return {
          ok: true,
          value: {
            requestId: request.requestId,
            ...(conversationId ? { conversationId } : {}),
            text: rendered,
            markdown: rendered,
            ...(request.model ? { model: request.model } : {}),
            truncated: false,
            submission: 'submitted',
          },
        };
      }
      return {
        ok: false,
        failure: {
          kind: 'invalid_output',
          message: 'chatgpt-use answered without a text.',
          submission: 'submitted',
          ...(conversationId ? { conversationId } : {}),
        },
      };
    }
    return {
      ok: true,
      value: {
        requestId: request.requestId,
        ...(conversationId ? { conversationId } : {}),
        text: text as string,
        markdown: text as string,
        ...(request.model ? { model: request.model } : {}),
        truncated: false,
        submission: 'submitted',
      },
    };
  };

  /** The outcome of an envelope of the CLI. */
  const outcomeOf = async (
    envelope: Envelope,
    request: BackendRequest,
    effectiveId: string,
  ): Promise<BackendOutcome<BackendResponse>> => {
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
      return await responseOf(envelope, request);
    }
    // Schema-related upstream failures are explicit and never retried
    // blindly. Incomplete/unparseable output means the request reached the
    // model but the structured contract was not satisfied.
    const error = isRecord(envelope.error) ? envelope.error : undefined;
    const kind = typeof error?.kind === 'string' ? error.kind : '';
    if (SCHEMA_FAILURE_KINDS.has(kind)) {
      const failure = failureOf(envelope, 'chatgpt-use did not answer.');
      // schema_error before submission is not_submitted; violation/unparseable
      // after model output is submitted.
      if (failure.submission === 'not_submitted' && kind !== 'schema_error') {
        return { ok: false, failure: { ...failure, submission: 'submitted' } };
      }
      return { ok: false, failure };
    }
    if (kind === 'incomplete') {
      const failure = failureOf(envelope, 'chatgpt-use did not answer.');
      return { ok: false, failure };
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

  /**
   * Validate CLI flag values before they become argv.
   *
   * Values are passed as argv (no shell), but a leading dash would be parsed
   * as a flag by the CLI, and a control character is not a valid session id
   * nor a valid file path. Rejected before process start.
   *
   * The value is passed on as it was given: a value that is not empty and not
   * broken is not silently changed here — a path with a trailing space is a
   * different file than the path without it.
   */
  const safeCliValue = (name: string, value: string): string => {
    if (value.trim() === '') {
      throw Object.assign(new Error(`The ${name} must not be empty.`), {
        backendKind: 'rejected' as BackendFailureKind,
      });
    }
    // Every C0 control character (including the tab, the line break and the
    // escape), the delete and the C1 range: none of them belongs to a session
    // id or to a path.
    if (hasControlCharacter(value)) {
      throw Object.assign(new Error(`The ${name} contains control characters.`), {
        backendKind: 'rejected' as BackendFailureKind,
      });
    }
    if (value.trimStart().startsWith('-')) {
      throw Object.assign(new Error(`The ${name} must not start with '-': ${value}`), {
        backendKind: 'rejected' as BackendFailureKind,
      });
    }
    return value;
  };

  const rejected = (message: string): BackendOutcome<never> => ({
    ok: false,
    failure: { kind: 'rejected', message, submission: 'not_submitted' },
  });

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
    let project: ResolvedChatgptProject | undefined;
    if (request.chatgptProject) {
      const resolved = await resolveChatgptProject(request.chatgptProject, projectsPath);
      if (!resolved.ok) return { ok: false, failure: resolved.failure };
      project = resolved.value;
    }
    let session: string | undefined;
    if (request.chatgptSession !== undefined) {
      try {
        session = safeCliValue('chatgptSession', request.chatgptSession);
      } catch (error) {
        return rejected(error instanceof Error ? error.message : String(error));
      }
    }
    let outputSchema: string | undefined;
    if (request.outputSchema !== undefined) {
      try {
        outputSchema = safeCliValue('outputSchema', request.outputSchema);
      } catch (error) {
        return rejected(error instanceof Error ? error.message : String(error));
      }
    }
    const id = effectiveId(request.requestId);
    const requiredFlags = [
      ...(session ? ['--session'] : []),
      ...(outputSchema ? ['--output-schema'] : []),
    ];
    const compat = await ensureFlagsSupported('ask', requiredFlags);
    if (compat) return { ok: false, failure: compat };
    // A prompt that does not fit into one argument of a process travels
    // through the stdin of the CLI: the kernel refuses a bigger argument
    // with `E2BIG` before the CLI sees it.
    const throughStdin = Buffer.byteLength(request.prompt) > MAX_ARGUMENT_BYTES;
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
      ...(request.model ? ['--model', modelArg(request.model)] : []),
      ...(project ? ['--project', project.name] : []),
      ...(session ? ['--session', session] : []),
      ...(outputSchema ? ['--output-schema', outputSchema] : []),
      ...(request.timeoutMs ? ['--timeout', String(Math.ceil(request.timeoutMs / 1000))] : []),
      ...attachmentArgs(request.attachments ?? []),
      // The prompt is a positional argument: `--` keeps a prompt that starts
      // with a dash out of the options.
      '--',
      throughStdin ? CONTEXT_PROMPT : request.prompt,
    ];
    const result = await run(
      args,
      request.timeoutMs,
      throughStdin ? request.prompt : undefined,
      request.signal,
    );
    if (!result.started) {
      return { ok: false, failure: { ...UNAVAILABLE, message: result.stderr } };
    }
    if (result.cancelled || request.signal?.aborted) {
      return {
        ok: false,
        failure: {
          kind: 'cancelled',
          message: `The request '${request.requestId}' was cancelled.`,
          submission: 'submitted',
        },
      };
    }
    if (result.timedOut) {
      return {
        ok: false,
        failure: {
          kind: 'unknown_submission',
          message: 'chatgpt-use did not finish in time — the request may have reached ChatGPT.',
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
    const outcome = await outcomeOf(envelope, request, id);
    if (project) return verifyProjectMembership(outcome, project, verifyMembership);
    return outcome;
  };

  const resume = async (request: BackendRequest): Promise<BackendOutcome<BackendResponse>> => {
    const id = effectiveId(request.requestId);
    let session: string | undefined;
    if (request.chatgptSession !== undefined) {
      try {
        session = safeCliValue('chatgptSession', request.chatgptSession);
      } catch (error) {
        return rejected(error instanceof Error ? error.message : String(error));
      }
    }
    let outputSchema: string | undefined;
    if (request.outputSchema !== undefined) {
      try {
        outputSchema = safeCliValue('outputSchema', request.outputSchema);
      } catch (error) {
        return rejected(error instanceof Error ? error.message : String(error));
      }
    }
    const resumeFlags = [
      ...(session ? ['--session'] : []),
      ...(outputSchema ? ['--output-schema'] : []),
    ];
    const compat = await ensureFlagsSupported('resume', resumeFlags);
    if (compat) return { ok: false, failure: compat };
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
        ...(outputSchema ? ['--output-schema', outputSchema] : []),
        ...(request.model ? ['--model', modelArg(request.model)] : []),
        ...(request.timeoutMs ? ['--timeout', String(Math.ceil(request.timeoutMs / 1000))] : []),
      ],
      request.timeoutMs,
      undefined,
      request.signal,
    );
    if (!result.started) {
      return { ok: false, failure: { ...UNAVAILABLE, message: result.stderr } };
    }
    if (result.cancelled || request.signal?.aborted) {
      return {
        ok: false,
        failure: {
          kind: 'cancelled',
          message: `The request '${request.requestId}' was cancelled.`,
          submission: 'submitted',
        },
      };
    }
    if (result.timedOut) {
      return {
        ok: false,
        failure: {
          kind: 'unknown_submission',
          message: 'chatgpt-use did not finish in time — the request may have reached ChatGPT.',
          submission: 'unknown',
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
    return await outcomeOf(envelope, request, id);
  };

  return {
    name: CHATGPT_USE_BACKEND_NAME,
    capabilities: CHATGPT_USE_CAPABILITIES,

    ask: (request) => queued(request, () => ask(request)),

    resume: (request) => queued(request, () => resume(request)),

    status: async (requestId: string): Promise<BackendStatus> => {
      const id = effectiveId(requestId);
      const result = await run(['status', id]);
      if (!result.started) return { requestId, submission: 'unknown' };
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
      options?: { chatgptSession?: string },
    ): Promise<BackendOutcome<{ cancelled: boolean }>> => {
      const id = effectiveId(requestId);
      let session: string | undefined;
      if (options?.chatgptSession !== undefined) {
        try {
          session = safeCliValue('chatgptSession', options.chatgptSession);
        } catch (error) {
          return rejected(error instanceof Error ? error.message : String(error));
        }
      }
      if (session) {
        const compat = await ensureFlagsSupported('cancel', ['--session']);
        if (compat) return { ok: false, failure: compat };
      }
      const result = await run(['cancel', id, ...(session ? ['--session', session] : [])]);
      if (!result.started) {
        return { ok: false, failure: { ...UNAVAILABLE, message: result.stderr } };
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
 * The primary membership signal: the conversation is in the project's own Chats
 * list after a reload. A bare `/c/<id>` redirect is corroboration only and is
 * not enough on its own (docs/chatgpt-projects.md).
 *
 * This verifier opens the project page in a 10x-chat browser session. The
 * chatgpt-use CLI that created the conversation runs in its own browser, so
 * both profiles must be logged into the same ChatGPT account for this check to
 * observe the project list.
 */
export async function verifyChatgptProjectMembership(
  conversationId: string,
  project: ResolvedChatgptProject,
): Promise<BackendFailure | undefined> {
  const { launchBrowser } = await import('../browser/index.js');
  const { getProvider } = await import('../providers/index.js');
  const projectUrl = `https://chatgpt.com/g/${project.id}/project`;
  let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
  try {
    browser = await launchBrowser({
      provider: 'chatgpt',
      url: projectUrl,
      operation: 'chat',
    });
    await browser.page
      .goto(projectUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      .catch(() => {});

    const provider = getProvider('chatgpt');
    let loggedIn = false;
    try {
      loggedIn = await provider.actions.isLoggedIn(browser.page);
    } catch (error) {
      return {
        kind: 'unavailable',
        message:
          `Could not verify ChatGPT Project "${project.name}" (${project.id}) membership for conversation ${conversationId}: ` +
          `${error instanceof Error ? error.message : String(error)}. ` +
          'Membership verification reads the project page through the 10x-chat browser profile; run `10x-chat login chatgpt` for that profile and ensure it uses the same ChatGPT account as chatgpt-use.',
        submission: 'submitted',
      };
    }
    if (!loggedIn) {
      return {
        kind: 'unavailable',
        message:
          `Cannot verify ChatGPT Project "${project.name}" (${project.id}) membership: the 10x-chat browser profile is not logged into ChatGPT. ` +
          'Run `10x-chat login chatgpt` and ensure it uses the same ChatGPT account as chatgpt-use, then retry.',
        submission: 'submitted',
      };
    }

    // The project page paints a generic shell before the Chats list settles.
    await browser.page.waitForTimeout(2_000);

    // One reload: the primary membership signal is the project Chats list after
    // reload (docs/chatgpt-projects.md). The initial check alone is not enough.
    await browser.page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    await browser.page.waitForTimeout(2_000);
    const inListAfterReload = await projectChatsListContains(browser.page, conversationId);
    if (inListAfterReload) return undefined;

    return {
      kind: 'invalid_output',
      message:
        `The conversation ${conversationId} was not found in the Chats list of ChatGPT Project "${project.name}" ` +
        `(${project.id}) after reload. The project destination could not be verified; the conversation may be outside the project. ` +
        'Membership verification reads the project page through the 10x-chat browser profile, so that profile must be logged into the same ChatGPT account as chatgpt-use.',
      submission: 'submitted',
    };
  } catch (error) {
    return {
      kind: 'unavailable',
      message:
        `Could not verify that conversation ${conversationId} landed in ChatGPT Project "${project.name}" (${project.id}): ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        'Membership verification reads the project page through the 10x-chat browser profile, so that profile must be logged into the same ChatGPT account as chatgpt-use.',
      submission: 'submitted',
    };
  } finally {
    await browser?.close().catch(() => {});
  }
}

/**
 * True when `href` is a conversation URL for `conversationId`.
 *
 * The project page carries `/c/<id>` anchors in its Chats list and in global
 * navigation. This helper is the shared href matcher used by the DOM predicate.
 */
export function conversationHrefMatches(
  href: string,
  conversationId: string,
  origin: string,
): boolean {
  const needle = `/c/${conversationId}`;
  const hasBoundary = (path: string, index: number): boolean => {
    const next = path[index + needle.length];
    return next === undefined || next === '/' || next === '?' || next === '#';
  };
  try {
    const url = new URL(href, origin);
    const index = url.pathname.indexOf(needle);
    return index >= 0 && hasBoundary(url.pathname, index);
  } catch {
    const index = href.indexOf(needle);
    return index >= 0 && hasBoundary(href, index);
  }
}

/**
 * DOM predicate for project Chats list membership.
 *
 * The project's own Chats list is the primary signal. Global navigation anchors
 * (sidebar/nav/aside) can also link to conversations and must be ignored
 * (docs/chatgpt-projects.md: 61 anchors in document, 50 in the project list).
 *
 * Kept as a pure function so it can be unit-tested without a browser. The real
 * verifier calls it inside `page.evaluate`.
 */
export function isProjectChatsListAnchor(
  anchor: { href: string; insideGlobalNav: boolean },
  conversationId: string,
  origin: string,
): boolean {
  if (anchor.insideGlobalNav) return false;
  return conversationHrefMatches(anchor.href, conversationId, origin);
}

/**
 * The in-browser predicate used by the default verifier.
 *
 * The project's own Chats list is the primary signal
 * (docs/chatgpt-projects.md). Global navigation/sidebar anchors are not evidence.
 * We scope to main content and exclude nav/sidebar/aside/header so a conversation
 * link elsewhere on the page cannot satisfy membership by accident.
 *
 * Self-contained: `page.evaluate` serializes this function, so it must not
 * reference module-scope helpers.
 */
export function projectChatsListDomPredicate(conversationId: string): boolean {
  const needle = `/c/${conversationId}`;
  const hrefMatches = (href: string): boolean => {
    const hasBoundary = (path: string, index: number): boolean => {
      const next = path[index + needle.length];
      return next === undefined || next === '/' || next === '?' || next === '#';
    };
    try {
      const url = new URL(href, window.location.origin);
      const index = url.pathname.indexOf(needle);
      return index >= 0 && hasBoundary(url.pathname, index);
    } catch {
      const index = href.indexOf(needle);
      return index >= 0 && hasBoundary(href, index);
    }
  };
  const roots = Array.from(document.querySelectorAll('main, [role="main"]')) as HTMLElement[];
  const anchors =
    roots.length > 0
      ? roots.flatMap(
          (root) => Array.from(root.querySelectorAll('a[href*="/c/"]')) as HTMLAnchorElement[],
        )
      : (Array.from(document.querySelectorAll('a[href*="/c/"]')) as HTMLAnchorElement[]);
  return anchors.some((a) => {
    if (a.closest('nav, [data-testid*="sidebar"], aside, header, [role="navigation"]'))
      return false;
    return hrefMatches(a.href);
  });
}

/**
 * Whether the project's Chats list contains the conversation.
 *
 * The project page's own list is the primary membership signal. Sidebar/global
 * `/c/<id>` links are not evidence (docs/chatgpt-projects.md), so anchors inside
 * nav/sidebar containers are ignored.
 */
async function projectChatsListContains(
  page: Awaited<ReturnType<typeof import('../browser/index.js').launchBrowser>>['page'],
  conversationId: string,
): Promise<boolean> {
  return page.evaluate(projectChatsListDomPredicate, conversationId);
}

async function verifyProjectMembership(
  outcome: BackendOutcome<BackendResponse>,
  project: ResolvedChatgptProject,
  verify: ProjectMembershipVerifier = verifyChatgptProjectMembership,
): Promise<BackendOutcome<BackendResponse>> {
  if (!outcome.ok) return outcome;
  const conversationId = outcome.value.conversationId;
  if (!conversationId) {
    return {
      ok: false,
      failure: {
        kind: 'invalid_output',
        message: `chatgpt-use answered without a conversation id, so membership in ChatGPT Project "${project.name}" (${project.id}) cannot be verified.`,
        submission: 'submitted',
      },
    };
  }
  const failure = await verify(conversationId, project);
  if (!failure) return outcome;
  return { ok: false, failure };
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

/** A JSON value of a string — anything but a JSON document is no value. */
function parseJsonValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The contract of a schema — the keys the value must carry and the types it
 * declares for them.
 *
 * The schema is the file the request itself carries: it is read to tell the
 * two shapes of the envelope apart — a record that holds the validated value
 * itself, and a record that wraps it. An unreadable schema leaves the
 * question open; the shape is then decided by the wrapper keys alone.
 */
interface SchemaVariant {
  /** The keys the value must carry — the keys the schema requires. */
  required: string[];
  /** The keys the schema declares — the required keys and the optional ones. */
  properties: string[];
  /** The declared type of every declared key — a list, because a schema may allow several. */
  types: Record<string, string[]>;
}

/**
 * The schema of the request, as the shapes a value may have.
 *
 * A schema may describe the value with one shape or with several — `oneOf`
 * and `anyOf` offer alternatives — so the contract holds the alternatives and
 * a value carries the schema when it carries one of them.
 *
 * The contract holds the types the schema declares for the value itself as
 * well: a schema may describe a primitive (`"ok"`, `42`, `true`) or an empty
 * object, and a value of that kind is as valid as a record with keys.
 *
 * The kinds the alternatives declare are kept apart from the kinds the root
 * declares: both constraints hold at the same time, so the kinds of a value
 * are in the root *and* in one of the alternatives — the union of the two
 * would accept a kind that the schema refuses.
 */
interface SchemaContract {
  /** The alternatives of the schema. */
  variants: SchemaVariant[];
  /** The types the root of the schema declares for the value itself — empty means it declares none. */
  types: string[];
  /** The types every alternative declares — one list per alternative. */
  alternatives: string[][];
}

/**
 * The shape of one alternative of a schema.
 *
 * The keys the value must carry are the required keys of the schema: a
 * property that the schema does not require is optional, and a value that
 * leaves it out still carries the schema. The properties are kept apart from
 * the required keys, because a schema that requires nothing still describes
 * the value with its properties — the value carries at least one of them.
 * A schema that names neither describes nothing — it has no shape.
 */
function schemaVariantOf(schema: Record<string, unknown>): SchemaVariant | undefined {
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const keys = Object.keys(properties);
  if (keys.length === 0 && required.length === 0) return undefined;
  const types: Record<string, string[]> = {};
  for (const key of keys) {
    const property = isRecord(properties[key]) ? properties[key] : undefined;
    const type = property?.type;
    if (typeof type === 'string') types[key] = [type];
    else if (Array.isArray(type)) {
      types[key] = type.filter((entry): entry is string => typeof entry === 'string');
    }
  }
  return { required, properties: keys, types };
}

/**
 * The types a schema declares for the value itself.
 *
 * A schema names one type (`"type": "string"`) or several (`"type": ["string",
 * "null"]`), and an alternative of `oneOf`/`anyOf` may name its own. A schema
 * that names none declares nothing about the kind of the value.
 */
function declaredTypesOf(schema: Record<string, unknown>): string[] {
  const type = schema.type;
  if (typeof type === 'string') return [type];
  if (Array.isArray(type)) {
    return type.filter((entry): entry is string => typeof entry === 'string');
  }
  return [];
}

async function schemaContractOf(schemaPath: string): Promise<SchemaContract | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(schemaPath, 'utf8'));
    if (!isRecord(parsed)) return undefined;
    const variants: SchemaVariant[] = [];
    const types = declaredTypesOf(parsed);
    const alternatives: string[][] = [];
    const shape = schemaVariantOf(parsed);
    if (shape) variants.push(shape);
    // A schema that offers alternatives describes the value with any of them.
    // The kinds of an alternative are kept apart from the kinds of the root:
    // both constraints hold at the same time.
    for (const key of ['oneOf', 'anyOf'] as const) {
      const branches = parsed[key];
      if (!Array.isArray(branches)) continue;
      for (const branch of branches) {
        if (!isRecord(branch)) continue;
        const variant = schemaVariantOf(branch);
        if (variant) variants.push(variant);
        alternatives.push(declaredTypesOf(branch));
      }
    }
    // A schema that describes a primitive or an empty object has no shape of
    // keys — the contract still holds, because it holds the types.
    return { variants, types: [...new Set(types)], alternatives };
  } catch {
    return undefined;
  }
}

/** Whether a value fits the type the schema declares for it. */
function fitsType(value: unknown, types: string[] | undefined): boolean {
  if (types === undefined || types.length === 0) return true;
  return types.some((type) => {
    switch (type) {
      case 'string':
        return typeof value === 'string';
      case 'number':
        return typeof value === 'number';
      case 'integer':
        return typeof value === 'number' && Number.isInteger(value);
      case 'boolean':
        return typeof value === 'boolean';
      case 'array':
        return Array.isArray(value);
      case 'object':
        return isRecord(value);
      case 'null':
        return value === null;
      default:
        return true;
    }
  });
}

/**
 * Whether a record carries the value of a schema.
 *
 * A record carries it when it carries one of the alternatives of the schema:
 * every required key of the alternative is there, with the type the schema
 * declares. A property that the schema does not require is optional — a
 * record that leaves it out still carries the schema.
 *
 * A schema that requires nothing describes the value with its properties: the
 * record has to carry at least one of them, or it is not the value of that
 * schema — it is something else that wraps a value.
 */
function carriesSchema(record: Record<string, unknown>, contract: SchemaContract): boolean {
  return contract.variants.some((variant) => {
    const carriesRequired = variant.required.every(
      (key) => key in record && fitsType(record[key], variant.types[key]),
    );
    if (!carriesRequired) return false;
    if (variant.required.length > 0) return true;
    return variant.properties.some(
      (key) => key in record && fitsType(record[key], variant.types[key]),
    );
  });
}

/**
 * The validated value of an envelope of a request with a schema.
 *
 * The CLI of 0.1.0 inlines the validated value into `result`: the record of
 * the envelope *is* the value the model produced. The wrapper keys
 * (`structured`/`value`/`text`) are accepted as well, because the plain
 * `--json` mode of the CLI answers with `result.text`.
 *
 * The two shapes are told apart by the schema of the request:
 *
 * - a record that carries the value of the schema, with the type the schema
 *   declares for it, *is* the value — the validated answer is never
 *   rewritten, not even when one of its properties holds a JSON document. The
 *   schema decides this: a schema that requires nothing describes the value
 *   with its properties, and a schema that offers alternatives describes it
 *   with any of them. A property that the schema does not require is
 *   optional: a record that leaves it out still carries the schema;
 * - a record that does not carry the value of the schema is the wrapper of it:
 *   the value is read out of the wrapper key, and a JSON document under that
 *   key is the value it holds. A key the schema declares as a property of the
 *   value is not a wrapper key — the schema said what the value holds;
 * - a record without any wrapper key is the value.
 *
 * A schema that cannot be read leaves the question open: the wrapper keys
 * alone decide, and a JSON document under one of them is the value.
 *
 * A value that is not a record is the answer of the model too: a schema may
 * describe a primitive, an array or an empty object, and the CLI validates the
 * value against the schema before 10x-chat sees it. Only a value that is not
 * there at all — `undefined`, the key is absent — is no value.
 *
 * A value that is not a record answers only when the schema allows its kind:
 * an array is the answer of a schema that describes an array, and it is no
 * answer at all for a schema that describes an object.
 */
function validatedValueOf(value: unknown, contract: SchemaContract | undefined): unknown {
  // A value that is not there is the only "no value": JSON has no `undefined`.
  if (value === undefined) return undefined;
  // A schema may describe a primitive or an array — the value is then itself,
  // but only when the schema allows that kind of value.
  if (!isRecord(value)) {
    return allowsKind(contract, jsonTypeOf(value)) ? value : undefined;
  }
  const result = value;
  const keys = Object.keys(result);
  const carriesValue = contract !== undefined && carriesSchema(result, contract);
  if (carriesValue) return result;
  // An empty record is the value of a schema that asks for an object without
  // required keys.
  if (keys.length === 0) {
    return allowsKind(contract, 'object') ? result : undefined;
  }
  // The record does not carry the value of the schema: it is the wrapper.
  const wrapperKey = keys.find((key) => (VALUE_KEYS as readonly string[]).includes(key));
  if (wrapperKey === undefined) {
    // A record without a wrapper key is the value itself — when the schema
    // allows an object. A schema that describes another kind of value does
    // not accept a record, and the answer is not usable.
    return allowsKind(contract, 'object') ? result : undefined;
  }
  const candidate = result[wrapperKey];
  if (typeof candidate === 'string') {
    // A string the schema declares is the value itself: a JSON document under
    // a string schema is a string, not a document to parse.
    if (declaresString(contract)) return candidate;
    const parsed = parseJsonValue(candidate);
    if (parsed !== undefined && (isRecord(parsed) || Array.isArray(parsed))) {
      // The document under the wrapper key answers only when the schema
      // allows its kind.
      return allowsKind(contract, jsonTypeOf(parsed)) ? parsed : undefined;
    }
  }
  return allowsKind(contract, jsonTypeOf(candidate)) ? candidate : undefined;
}

/** The kind of a JSON value — the type a schema declares for a value. */
function jsonTypeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (isRecord(value)) return 'object';
  // JSON Schema knows an integer apart from a number: a number without a
  // fraction is an integer of its own kind.
  if (typeof value === 'number' && Number.isInteger(value)) return 'integer';
  return typeof value;
}

/**
 * Whether a schema allows a value of a kind.
 *
 * A schema that declares no type allows every kind; a schema that cannot be
 * read says nothing about the value either, and the value of the CLI is taken
 * as it is.
 *
 * An integer is a number: a schema that declares a number accepts it, and a
 * schema that declares an integer refuses a number that is not an integer.
 *
 * The kinds the alternatives of the schema declare hold at the same time as
 * the kinds of the root: a value has to be allowed by the root *and* by one
 * of the alternatives. The union of the two would accept a kind that the
 * schema refuses.
 */
function allowsKind(contract: SchemaContract | undefined, kind: string): boolean {
  if (contract === undefined) return true;
  if (!acceptsDeclared(contract.types, kind)) return false;
  if (contract.alternatives.length === 0) return true;
  return contract.alternatives.some((declared) => acceptsDeclared(declared, kind));
}

/** Whether a list of declared types allows a kind of a value. */
function acceptsDeclared(declared: string[], kind: string): boolean {
  // A list that names no type says nothing about the kind of the value.
  if (declared.length === 0) return true;
  return declared.some((type) => type === kind || (type === 'number' && kind === 'integer'));
}

/**
 * Whether a schema declares the value to be a string.
 *
 * A string that the schema declares is the value itself and is never rewritten
 * — a string that holds a JSON document is the value of a schema that asks for
 * a string, not a document to parse.
 */
function declaresString(contract: SchemaContract | undefined): boolean {
  if (contract === undefined) return false;
  if (contract.types.includes('string')) return true;
  return contract.alternatives.some((declared) => declared.includes('string'));
}

/** The last line of the stderr of the CLI — the diagnostic of a failure. */
function lastLine(stderr: string): string {
  const lines = stderr
    .trim()
    .split('\n')
    .filter((line) => line.trim() !== '');
  return lines.length > 0 ? (lines[lines.length - 1] as string).trim() : 'no output';
}
