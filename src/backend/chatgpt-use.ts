import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, type FileHandle, open, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { defaultProcessRunner, maintenanceProcessRunner } from './agent-account-runner.js';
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
import { inspectTrustedProgram, type TrustedProgram } from './launcher-client.js';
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
  // The CLI validates the answer against the schema of the request and
  // returns the validated value.
  structuredOutput: true,
  // The CLI drives the session the request names.
  sessionSelection: true,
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

/**
 * The directories of the shared toolchain of the host.
 *
 * The program runs under the account of the agent, in the environment of
 * that account: the PATH of the developer is not the PATH of that run, and
 * the home of the developer is not even reachable by it. The executable is
 * therefore looked for where the account may run it — the shared
 * toolchain of the host — and never in the PATH of the developer.
 */
export const SHARED_TOOLCHAIN_DIRS: readonly string[] = ['/usr/local/bin', '/usr/bin', '/bin'];

/**
 * The environment variable that names the directories of the shared toolchain.
 *
 * The installation of the host names them — the default is the toolchain of
 * the host. The variable is a seam of the tests and of an installation that
 * keeps its CLIs elsewhere; the doctor names the directories it used, and
 * the trust of the program that is found there is a check of its own.
 */
export const TOOLCHAIN_DIRS_ENV = 'TEN_X_CHAT_TOOLCHAIN_DIRS';

/**
 * The directories of the shared toolchain — the ones of the environment.
 *
 * The directories of the environment **are** the toolchain: a named
 * toolchain replaces the default one, and the PATH of the developer is
 * never searched.
 */
export function toolchainDirsFromEnv(): readonly string[] {
  const named = (process.env[TOOLCHAIN_DIRS_ENV] ?? '')
    .split(':')
    .map((dir) => dir.trim())
    .filter((dir) => dir !== '');
  return named.length > 0 ? named : SHARED_TOOLCHAIN_DIRS;
}

/**
 * The absolute path of a program of the shared toolchain.
 *
 * The first directory of the toolchain that holds the program is the one
 * that answers: a program that is installed twice is the one of the
 * toolchain of the host, and the doctor checks the same file that the
 * backend runs.
 */
export async function resolveToolchainProgram(
  name: string,
  dirs: readonly string[] = toolchainDirsFromEnv(),
): Promise<string | undefined> {
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      const info = await stat(candidate);
      if (info.isFile()) return candidate;
    } catch {
      // The next directory of the toolchain may hold the program.
    }
  }
  return undefined;
}

/**
 * The program of the shared toolchain, with the verdict of its trust.
 *
 * The account of the agent is a third party: a file that another user may
 * replace is not a boundary, and the programs that run under that account
 * (the CLI of the backend, the setup of its token) must not be one. The
 * rule is the one of the launcher (`inspectTrustedProgram`) — the same check
 * the doctor applies, so the login and the doctor never disagree about the
 * file they run.
 *
 * `undefined` is the answer when the toolchain does not hold the program at
 * all; a program that is there but not trusted is returned with the
 * problems that say why.
 */
export async function resolveTrustedToolchainProgram(
  name: string,
  dirs: readonly string[] = toolchainDirsFromEnv(),
): Promise<TrustedProgram | undefined> {
  const program = await resolveToolchainProgram(name, dirs);
  if (program === undefined) return undefined;
  return inspectTrustedProgram(program);
}

/** The options of the backend. */
export interface ChatgptUseBackendOptions {
  /**
   * The command of the CLI — the one of the shared toolchain by default.
   *
   * The command names the program the backend runs, and that program must
   * be **trusted**: the file and every directory of its path must be ones
   * that neither the account of the agent nor anybody else may replace. The
   * backend checks that before it runs anything — a name is resolved in the
   * shared toolchain, a command that carries a path is that path, and a
   * program that fails the check is never run. The check is the one of the
   * launcher, so the doctor, the login and the backend never disagree about
   * the file they run.
   */
  command?: string;
  /**
   * The directories of the shared toolchain the CLI is looked for in.
   *
   * The PATH of the developer is not the PATH of the account of the agent,
   * so the program is looked for where that account may run it. A test
   * points the directories at a directory of its own.
   */
  toolchainDirs?: readonly string[];
  /** The runner of the processes — the real one by default. */
  runner?: ProcessRunner;
  /**
   * The runner of the fixed commands of the adapter.
   *
   * The version of the CLI, the help of a flag, the status of a request
   * and the cancel of a request of ours are not programs that a model
   * composes: they run under the account of the agent, without the policy
   * of a project. The ask and the resume are the programs of the model —
   * they keep the policy of the project of the request.
   *
   * A test that injects a runner gets that runner for both.
   */
  maintenanceRunner?: ProcessRunner;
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
  /**
   * How the contents of the program are checked around a run.
   *
   * The real implementation reads the file through its descriptor and hashes
   * it again. Tests inject this to make the check itself fail: the failure of
   * the check after a started run is the state this backend has to classify
   * without ever reporting the request as one that never ran.
   */
  checkProgram?: (program: OpenedProgram) => Promise<boolean>;
  /**
   * Whether a program may be started through the descriptor of its open file.
   *
   * The real answer is the platform's (`/proc/self/fd` on Linux). A test
   * injects `false` to reach the platform without descriptor execution, whose
   * guarantee is the weaker one and whose refusal of a missing program is the
   * same rule as everywhere else.
   */
  descriptorExecution?: boolean;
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
  unparseable: 'invalid_output',
  // A broken schema is refused before the request runs: nothing was
  // submitted, so the request is a refused one, not an unusable answer.
  schema_error: 'rejected',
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
 * The program the adapter runs — the file itself, not its name.
 *
 * The descriptor is what the child inherits and starts: the file that answers
 * is the file that was opened, and a program that is replaced at its path in
 * the meantime does not replace the program of the run.
 *
 * The handle is a union of the two states a program can be in, so a caller
 * cannot run a program that was never inspected: `opened` is the program the
 * operation may use, `refused` is the program whose inspection failed and whose
 * failure the operation has to report. There is no third state — a program
 * whose file could not be read is not run by its path.
 */
interface ProgramHandleBase {
  /** The path the program was resolved to. */
  path: string;
  /** The identity of the file — its device, inode, time, size and contents. */
  identity: string;
  /**
   * Whether the file still holds the contents it held when it was opened.
   *
   * A program that was changed in place is not the program that was checked,
   * and the run is refused before it starts.
   */
  unchanged: () => Promise<boolean>;
  /** Release the descriptor of the program. */
  close: () => Promise<void>;
}

interface OpenedProgram extends ProgramHandleBase {
  opened: true;
  /** The descriptor of the open file — absent when the program is run by its path. */
  fd?: number;
}

interface RefusedProgram extends ProgramHandleBase {
  opened: false;
  /** The program could not be inspected — the operation has to refuse itself. */
  failure: BackendFailure;
}

type ProgramHandle = OpenedProgram | RefusedProgram;

/**
 * The hash of the contents of an open file.
 *
 * The file is read by its descriptor and by its position, so the handle keeps
 * the place it was at — the hash of the file is the same before and after the
 * run.
 */
async function contentHashOf(file: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  const buffer = Buffer.alloc(1 << 20);
  let position = 0;
  for (;;) {
    const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

/**
 * The hash of the contents of a file, read through its path.
 *
 * The platform without `/proc` has no descriptor to hand to the child, so the
 * check reads the file where it lives. A file that cannot be read has no hash:
 * the caller falls back to the identity of the path.
 */
async function contentHashOfPath(filePath: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(filePath))
    .digest('hex');
}

/**
 * Whether a program can be started through a descriptor.
 *
 * On Linux the child inherits the descriptor and starts the file it holds
 * (`/proc/self/fd/3`), so the program that runs is the program that was
 * inspected. Without `/proc` the program is started by its path, and the
 * guarantee is the weaker one — the file at the path may be replaced between
 * the inspection and the start.
 */
const supportsFdExec = process.platform === 'linux' && existsSync('/proc/self/fd');

/**
 * Create the ChatGPT backend.
 *
 * The backend drives one ChatGPT session: the asks of one process run one
 * after the other. Another process that uses the same window is rejected by
 * the CLI itself (`--busy fail`) and becomes a `busy` failure.
 */
export function createChatgptUseBackend(options: ChatgptUseBackendOptions = {}): AiBackend {
  const command = options.command ?? CHATGPT_USE_BACKEND_NAME;
  const toolchainDirs = options.toolchainDirs ?? toolchainDirsFromEnv();
  // The CLI is an agent-controlled program: it runs under the account of the
  // agent, never as the developer.
  const runner = options.runner ?? defaultProcessRunner();
  // The fixed commands of the adapter — the version of the CLI, the help of
  // a flag, the status and the cancel of a request of ours — compose no
  // model: they run under the account of the agent, without the policy of
  // a project, so they need neither a directory nor an approved worktree.
  const maintenanceRunner =
    options.maintenanceRunner ?? options.runner ?? maintenanceProcessRunner();
  // The check of the contents of the program that runs. The real one reads the
  // file again; a test injects its own to make the check fail.
  const checkProgram =
    options.checkProgram ?? ((program: OpenedProgram): Promise<boolean> => program.unchanged());
  // A runner that hands the program over to another account cannot start
  // it through its descriptor: the descriptor does not survive the handover.
  const descriptorExecution =
    options.descriptorExecution ?? runner.descriptorExecution ?? supportsFdExec;
  const projectsPath = options.projectsPath ?? chatgptUseProjectsPath();
  const capacity = CHATGPT_USE_CAPABILITIES.maxConcurrentRequests ?? 1;
  // Session boundary: the ChatGPT account, not the command. The account runs
  // one turn at a time, so two backend instances in one process that drive one
  // account must not open parallel slots — whatever the command is called and
  // whatever runner drives it. An explicit queue models a separate boundary.
  const queue =
    options.queue ?? getSharedRequestQueue(options.accountKey ?? CHATGPT_USE_ACCOUNT_KEY, capacity);

  const queued = (
    request: BackendRequest,
    task: (program: ProgramHandle) => Promise<BackendOutcome<BackendResponse>>,
  ): Promise<BackendOutcome<BackendResponse>> =>
    queue.enqueue(request, () => withProgram(task), {
      onActiveAbort: async () => {
        // The version of the CLI is checked here as well: a cancel that is
        // sent to an unknown program cancels nothing, and the turn of the
        // model keeps the account of ChatGPT against every other run. The
        // check costs one probe of the version, and the version is
        // remembered per program.
        // The check and the cancel share one program: the file that cancels
        // the request is the file whose version was checked.
        const session = sessionOf(request);
        // The note of a cancel that was not established: the queue carries it
        // into the failure of the cancelled request, so a best-effort cancel
        // that did not happen is never reported as a cancel that did.
        let unverified: string | undefined;
        const unestablished = (why: string): void => {
          unverified ??= `The cancel of '${request.requestId}' was not established: ${why}. The turn of ChatGPT may still be running.`;
        };
        await withProgram(async (program) => {
          if (!program.opened) {
            unestablished(program.failure.message);
            return;
          }
          const compat = await ensureSupportedVersion(program, 'cancel');
          if (compat) {
            unestablished(compat.message);
            return;
          }
          // Best-effort: chatgpt-use supports cancellation; the running CLI may
          // also observe it. We never blindly retry unknown submissions. The
          // session of the request is kept — the conversation lives there.
          // The promise is returned: the queue waits for the cancel before it
          // reports the outcome, so the process may not leave while the cancel
          // of the external CLI is still running.
          const result = await run(
            program,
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
            {
              timeoutMs: CHATGPT_CANCEL_TIMEOUT_MS,
              ...(request.cwd ? { cwd: request.cwd } : {}),
            },
            // The cancel is a fixed command of ours: the id is ours, and
            // no model composes it. It has to work even when the request
            // carries no directory of its own.
            maintenanceRunner,
          ).catch(() => undefined);
          // The cancellation is best-effort, but it is not silent: a cancel
          // that did not run, or whose program was changed while it answered,
          // leaves the turn of the model behind the account of ChatGPT, and the
          // user has to know that the cancel was not established.
          if (!result) {
            unestablished('the cancel of the CLI could not be started');
            return;
          }
          if (result.mutated) {
            unestablished('the program of chatgpt-use was changed while it cancelled the request');
            return;
          }
          if (!result.started || result.timedOut) {
            unestablished(`the cancel of the CLI did not confirm it${orphanNote(result.orphaned)}`);
          }
        });
        return unverified;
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
    // Only an inspected program is run: the handle of a refused program has no
    // descriptor and no identity, and the type does not let it reach here.
    program: OpenedProgram,
    args: string[],
    options: {
      /** The whole bound of the process. */
      timeoutMs?: number;
      input?: string;
      signal?: AbortSignal;
      /** The directory the CLI runs in — the project context of the request. */
      cwd?: string;
    } = {},
    // The runner of the command: the programs of the model run under the
    // policy of the project, the fixed commands of the adapter do not.
    runWith: ProcessRunner = runner,
  ): Promise<{
    stdout: string;
    stderr: string;
    timedOut: boolean;
    started: boolean;
    exitCode: number | null;
    cancelled?: boolean;
    /** The output of the CLI was cut off — it is not a whole answer. */
    truncated?: boolean;
    /** The group of the CLI was still alive when the run ended. */
    orphaned?: boolean;
    /** The program was changed while it was inspected. */
    mutated?: boolean;
  }> => {
    // The file that was inspected must still hold the contents it held: a
    // program that was written in place is not the program that was checked,
    // and nothing is run against it. The check sits as close to the start of
    // the child as the adapter can put it — the window it leaves open is the
    // `execve` itself, and it is never widened to save a read.
    // A check that cannot be made is a check that did not pass: nothing runs
    // against a program nobody inspected, and the failure is the same as a
    // program that was changed — the request was never submitted.
    let intact: boolean;
    try {
      intact = await checkProgram(program);
    } catch {
      intact = false;
    }
    if (!intact) {
      return {
        stdout: '',
        stderr: 'the program of chatgpt-use was changed while it was inspected',
        timedOut: false,
        exitCode: null,
        started: false,
        mutated: true,
      };
    }
    // The two phases of a run are kept apart: the start of the child and the
    // check that follows it. A child that started is a request that may have
    // reached ChatGPT, and a failure of the check must never be reported as a
    // run that never started — that state is `not_submitted`, and a caller
    // would send the request a second time.
    let started: ProcessResult;
    try {
      // The program is the file the backend opened — the same file whose
      // version was checked. The name the caller gave is never handed to the
      // runner again: the program that answers and the program that was
      // inspected are one program. The descriptor of the file is passed to
      // the runner, so the child starts the file it holds and not the name
      // that points at it.
      started = await runWith.run(program.path, args, {
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.input !== undefined ? { input: options.input } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(program.fd !== undefined ? { execFd: program.fd } : {}),
        // The CLI owns the browser of its session: the processes it leaves
        // behind are the session it drives, and the run does not stop them.
        // This is the named exception - every other agent-controlled
        // program leaves nothing behind.
        keepGroup: true,
      });
    } catch (error) {
      return {
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
        exitCode: null,
        started: false,
      };
    }
    // The program is checked once more: a file that was changed while the run
    // was going answers a question nobody asked. A check that cannot be made
    // answers the same question: the answer of the program is not trusted, and
    // the run is still a run that started.
    let mutated = false;
    try {
      mutated = !(await checkProgram(program));
    } catch {
      mutated = true;
    }
    return {
      stdout: started.stdout,
      stderr: started.stderr,
      timedOut: started.timedOut,
      exitCode: started.code,
      started: true,
      ...(started.cancelled ? { cancelled: true } : {}),
      ...(started.truncated ? { truncated: true } : {}),
      ...(started.orphaned ? { orphaned: true } : {}),
      ...(mutated ? { mutated: true } : {}),
    };
  };

  /**
   * The note of a run whose cleanup is not confirmed.
   *
   * The group of the CLI outlived the SIGKILL: a subprocess of it may still be
   * running, and the user has to know it.
   */
  const orphanNote = (orphaned: boolean | undefined): string =>
    orphaned ? ' A subprocess of chatgpt-use may still be running.' : '';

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
    mutated?: boolean;
  }): boolean =>
    result.started &&
    result.exitCode === 0 &&
    !result.timedOut &&
    !result.cancelled &&
    !result.mutated;

  /**
   * The program the adapter runs.
   *
   * The command is usually a name: the file it names in `PATH` is the program
   * that answers. The file is looked up once per backend, and **that file** is
   * the program the runner is given — the name the caller gave is never
   * handed to the runner again. The program whose version was checked is
   * therefore the program that answers: a `PATH` that changes afterwards
   * changes nothing, because the backend keeps the program it resolved.
   *
   * A command that resolves to no file is not remembered: the runner reports
   * that the CLI could not be started, and a CLI that is installed later is
   * found then.
   *
   * The name is only the way to the program: the program that is resolved
   * is checked for trust before it runs (see `openProgram`), and a command
   * that carries a path is that path — the check follows the program, not
   * the way it was named.
   */
  let resolvedProgram: string | undefined;
  const resolveProgram = async (): Promise<string> => {
    if (resolvedProgram !== undefined) return resolvedProgram;
    if (command.includes(path.sep)) {
      resolvedProgram = path.resolve(command);
      return resolvedProgram;
    }
    // The program is looked for in the shared toolchain: the PATH of the
    // developer is the PATH of a program that runs as the developer, and
    // the program that runs under the account of the agent is the one of
    // the toolchain of the host.
    const inToolchain = await resolveToolchainProgram(command, toolchainDirs);
    if (inToolchain !== undefined) {
      resolvedProgram = inToolchain;
      return inToolchain;
    }
    return command;
  };

  /**
   * The identity of a program at a path — the file the path points at.
   *
   * The identity is the file itself: its path, the device and the inode it
   * lives on, its modification time and its size. The inode is what tells an
   * atomic replacement from the file that was there before — a program that
   * was replaced keeps neither its inode nor its modification time.
   */
  const identityOfPath = async (program: string): Promise<string | undefined> => {
    try {
      const info = await stat(program);
      return `${program}:${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}`;
    } catch {
      // The file the path names is not there: the caller decides whether that
      // is a refusal or a program that is resolved later, and a bare path is
      // never an identity of a file that was read.
      return undefined;
    }
  };

  /**
   * The program the adapter runs — opened.
   *
   * The file is **opened**, and the descriptor is what the child inherits and
   * starts: the file that answers is the file that was inspected, and a
   * program that is replaced at its path afterwards does not replace the
   * program of the run. The identity is read from the open file, so it
   * describes the file that runs and not the name that points at it.
   *
   * The program is opened per operation and released with it: the handle of
   * one operation is never the handle of another, and a descriptor is never
   * closed while an operation still needs it.
   *
   * A program that cannot be opened is run by its path, and its identity is
   * read from the path: the guarantee is then the weaker one, and the runner
   * starts the program by its name.
   */
  const openProgram = async (): Promise<ProgramHandle> => {
    const program = await resolveProgram();
    const refused = (message: string): RefusedProgram => ({
      opened: false,
      path: program,
      identity: program,
      unchanged: async () => true,
      close: async () => {},
      failure: { kind: 'unavailable', message, submission: 'not_submitted' },
    });
    // The CLI of the backend runs under the account of the agent, and the
    // home of that account holds the token of the ChatGPT account: a file
    // that another user may replace is not a program to run. The check is
    // the one of the launcher — the same rule the doctor and the login
    // apply — and it runs **before** the program is opened, so not one
    // call of the CLI follows a refusal.
    //
    // The check follows the program and not the way it was named: a name
    // is resolved in the shared toolchain, and a command that carries a
    // path is that path — and it is checked the same way.
    if (!path.isAbsolute(program)) {
      return refused(
        `The program of chatgpt-use ('${program}') is not a file of the shared toolchain — install a supported chatgpt-use 0.1.x release and re-run.`,
      );
    }
    const trust = await inspectTrustedProgram(program);
    if (!trust.present) {
      return refused(
        `The program of chatgpt-use ('${program}') is not there — install a supported chatgpt-use 0.1.x release and re-run.`,
      );
    }
    if (!trust.trusted) {
      return refused(
        `The program of chatgpt-use ('${program}') may be replaced — ${trust.problems.join('; ')}.`,
      );
    }
    // A platform without `/proc` starts the program by its path: there is no
    // descriptor to hold, and the guarantee is the weaker one — documented in
    // docs/chatgpt-use-backend.md, and the identity is read from the path.
    // What does not change with the platform is that a program has to be
    // **there** before an operation runs it: a file that appears at that path
    // afterwards would be started without ever being inspected, and the
    // refusal of a missing program is not a feature of `O_NOFOLLOW` — it is
    // the rule of the operation.
    if (!descriptorExecution) {
      const present = await identityOfPath(program);
      if (present === undefined) {
        return refused(
          `The program of chatgpt-use ('${program}') is not there — install a supported chatgpt-use 0.1.x release and re-run.`,
        );
      }
      // There is no descriptor to **start**, but the file can still be read:
      // the check of the contents is the same rule as on the platform with a
      // descriptor — the hash of the file, not its metadata. A write in place
      // that keeps the inode, the size and even the modification time is what
      // the hash catches and the metadata does not. What stays weaker is the
      // **start** of the program, which is the name and not the file.
      let contents: string;
      try {
        contents = await contentHashOfPath(program);
      } catch (error) {
        // The file is there and cannot be read, so its contents cannot be
        // hashed. A check that would fall back to the metadata would compare
        // the very fields a write in place keeps — the check would say
        // "unchanged" about a program nobody inspected. The operation is
        // refused instead, on this platform exactly as on the one with a
        // descriptor.
        const code = (error as NodeJS.ErrnoException).code;
        return refused(
          `The program of chatgpt-use ('${program}') cannot be read: ${code ?? 'unknown error'}.`,
        );
      }
      return {
        opened: true,
        path: program,
        identity: `${present}:${contents}`,
        unchanged: async () => {
          try {
            return (await contentHashOfPath(program)) === contents;
          } catch {
            return false;
          }
        },
        close: async () => {},
      };
    }
    let handle: FileHandle;
    try {
      handle = await open(program, 'r');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A program that is not there accepts nothing, and it is not run by its
      // path: a file that appears at that path afterwards would be started
      // without ever being inspected, and the guarantee of this round — the
      // file that answers is the file that was checked — would be lost for
      // exactly the program nobody checked. The diagnostic says how to fix it.
      if (code === 'ENOENT') {
        return refused(
          `The program of chatgpt-use ('${program}') is not there — install a supported chatgpt-use 0.1.x release and re-run.`,
        );
      }
      // The program is there and cannot be read: it would be started by its
      // path, and the file that answers is not the file that was inspected.
      // The operation is refused instead of being run against a program
      // nobody checked.
      return refused(
        `The program of chatgpt-use ('${program}') cannot be opened: ${code ?? 'unknown error'}.`,
      );
    }
    try {
      const info = await handle.stat();
      const contentHash = await contentHashOf(handle);
      // The closures hold the handle and the hash: they are the only ones that
      // need them, and a `FileHandle` that is dropped closes its descriptor
      // when the garbage collector comes — so the handle is held here, for as
      // long as the program lives.
      return {
        opened: true,
        path: program,
        // The identity carries the contents of the file as well: a program
        // that was written in place keeps its inode, its size and even its
        // modification time — the hash is what tells it from the file that was
        // inspected, and the program is probed again.
        identity: `${program}:${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}:${contentHash}`,
        fd: handle.fd,
        unchanged: async () => (await contentHashOf(handle)) === contentHash,
        close: async () => {
          await handle.close();
        },
      };
    } catch (error) {
      await handle.close().catch(() => undefined);
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return refused(
          `The program of chatgpt-use ('${program}') is not there — install a supported chatgpt-use 0.1.x release and re-run.`,
        );
      }
      return refused(
        `The program of chatgpt-use ('${program}') cannot be inspected: ${code ?? 'unknown error'}.`,
      );
    }
  };

  /**
   * Run a task with the program of the CLI open.
   *
   * The descriptor is held for the whole operation — every probe and every
   * run of the operation start the file it holds — and released with it.
   */
  const withProgram = async <T>(task: (program: ProgramHandle) => Promise<T>): Promise<T> => {
    const program = await openProgram();
    try {
      return await task(program);
    } finally {
      await program.close();
    }
  };

  const versionCache = new Map<string, Promise<string | null>>();
  const versionText = async (program: OpenedProgram): Promise<string | null> => {
    const identity = program.identity;
    const cached = versionCache.get(identity);
    if (cached) return cached;
    const pending = (async () => {
      // The version of the CLI is a fixed command of the adapter: it
      // composes no model, so it needs neither a directory nor the policy
      // of a project.
      const result = await run(program, ['--version'], { timeoutMs: 15_000 }, maintenanceRunner);
      if (!inspected(result)) return null;
      const text = `${result.stdout}\n${result.stderr}`.trim();
      return text === '' ? null : text;
    })();
    versionCache.set(identity, pending);
    const version = await pending;
    // Only a successful inspection is remembered: a probe that failed is
    // probed again, so a CLI that was fixed in the meantime is seen. The
    // version belongs to the program that was inspected: a CLI that was
    // replaced in the meantime is a different program, and it is probed again.
    if (version === null) versionCache.delete(identity);
    return version;
  };

  // Issue #125: verify installed chatgpt-use is a supported/pinned CLI version.
  // 0.1.x is the supported line for this adapter contract (flag syntax + JSON
  // envelope including schema statuses and validated structured result).
  const SUPPORTED_VERSION = /^chatgpt-use\s+0\.1\.\d+(?:[+-].*)?$/i;
  const ensureSupportedVersion = async (
    program: OpenedProgram,
    subcommand: 'ask' | 'resume' | 'cancel' | 'status',
  ): Promise<BackendFailure | undefined> => {
    const version = await versionText(program);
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

  /**
   * The help of the CLI — remembered per program.
   *
   * The help belongs to the program it was read from: a CLI that was replaced
   * advertises the flags of another CLI, and the help of the old one must not
   * be used for it. The key of the cache is therefore the identity of the
   * program and the subcommand.
   */
  const helpCache = new Map<string, Promise<string | null>>();
  const helpText = async (
    program: OpenedProgram,
    subcommand: 'ask' | 'resume' | 'cancel',
  ): Promise<string | null> => {
    const key = `${program.identity}:${subcommand}`;
    const cached = helpCache.get(key);
    if (cached) return cached;
    const pending = (async () => {
      const result = await run(
        program,
        [subcommand, '--help'],
        { timeoutMs: 15_000 },
        maintenanceRunner,
      );
      if (!inspected(result)) return null;
      const text = `${result.stdout}\n${result.stderr}`;
      return text.trim() === '' ? null : text;
    })();
    helpCache.set(key, pending);
    const help = await pending;
    // Only a successful inspection is remembered: a probe that failed or that
    // timed out is probed again by the next request.
    if (help === null) helpCache.delete(key);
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
    program: OpenedProgram,
    subcommand: 'ask' | 'resume' | 'cancel',
    flags: string[],
  ): Promise<BackendFailure | undefined> => {
    // The version of the CLI is checked for every operation: the envelope of
    // the adapter is written against the line of the CLI, and a request that
    // names no flag of it still reads that envelope.
    const help = flags.length > 0 ? await helpText(program, subcommand) : null;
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
    const versionFailure = await ensureSupportedVersion(program, subcommand);
    if (versionFailure) return versionFailure;
    if (flags.length === 0) return undefined;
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
    if (request.outputSchemaPath) {
      const contract = await schemaContractOf(request.outputSchemaPath);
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

    const text = textOf(result, false);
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

  /**
   * The model of the request as the level of the composer of ChatGPT.
   *
   * The model is a value of an option, so it is checked like every other
   * value of an option: a value that starts with a dash would be read as
   * another flag by the CLI, and a control character is not a model name. The
   * check happens before the value is normalized, so the value that is checked
   * is the value the caller gave.
   */
  const modelArg = (model: string): string => {
    const value = safeCliValue('model', model);
    const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ');
    if (MODEL_LEVELS.has(normalized)) return normalized;
    // A raw menu label of the picker ("GPT-5.5") is accepted as it is.
    return value.trim();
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

  /**
   * The failure of a run whose program was changed.
   *
   * A program that was changed **before** the run is a request that was never
   * submitted: nothing was started, and no turn of the model was spent. A
   * program that was changed **while** the run was going is a different
   * question: the run started, and whether its request reached the model is
   * not something the adapter can read — the answer of the program that
   * answered it is not trusted, so neither is the claim that the run left the
   * request behind. The submission is `unknown`, never `submitted`: a caller
   * must not resubmit a request whose state nobody established.
   */
  const mutatedFailure = (started: boolean): BackendOutcome<never> =>
    started
      ? {
          ok: false,
          failure: {
            kind: 'invalid_output',
            message:
              'The program of chatgpt-use was changed while it answered — its answer is not trusted, and whether the request reached ChatGPT is unknown.',
            submission: 'unknown',
          },
        }
      : {
          ok: false,
          failure: {
            kind: 'rejected',
            message:
              'The program of chatgpt-use was changed while it was inspected — the request was not submitted.',
            submission: 'not_submitted',
          },
        };

  /**
   * The attachments of the request: the images are uploaded, the rest is context.
   *
   * A path is a value of an option as well: a path that starts with a dash
   * would be read as another flag by the CLI, and a control character is not a
   * path. Such a path is refused before the process starts.
   */
  const attachmentArgs = (attachments: string[]): string[] => {
    const args: string[] = [];
    for (const file of attachments) {
      const value = safeCliValue('attachment', file);
      const extension = value.slice(value.lastIndexOf('.')).toLowerCase();
      args.push(IMAGE_TYPES.has(extension) ? '--image' : '--file', value);
    }
    return args;
  };

  const ask = async (
    request: BackendRequest,
    program: ProgramHandle,
  ): Promise<BackendOutcome<BackendResponse>> => {
    // The program of the CLI could not be opened: the request is refused
    // before any process starts — a program that is run by its path is not the
    // program that was inspected.
    if (!program.opened) return { ok: false, failure: program.failure };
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
    let schema = request.outputSchemaPath;
    if (schema !== undefined) {
      try {
        schema = safeCliValue('outputSchemaPath', schema);
      } catch (error) {
        return rejected(error instanceof Error ? error.message : String(error));
      }
      if (!(await isReadableFile(schema))) {
        return {
          ok: false,
          failure: {
            kind: 'rejected',
            message: `The JSON Schema '${schema}' cannot be read — the CLI would refuse the request anyway.`,
            submission: 'not_submitted',
          },
        };
      }
      // The schema is read before the turn as well: a schema that is not a
      // schema — a composition without a branch — is refused here instead of
      // being sent to a CLI that would refuse it in its own words.
      const contract = await schemaContractOf(schema);
      if (contract?.invalid) {
        return {
          ok: false,
          failure: {
            kind: 'rejected',
            message: `The JSON Schema '${schema}' is not a schema the CLI can validate: ${contract.invalid}.`,
            submission: 'not_submitted',
          },
        };
      }
    }
    // Every value that reaches an option of the CLI is checked before any
    // process starts: a value that starts with a dash would be read as another
    // flag, and a broken value is a mistake of the caller that must not cost a
    // turn of the model.
    let model: string | undefined;
    if (request.model !== undefined) {
      try {
        model = modelArg(request.model);
      } catch (error) {
        return rejected(error instanceof Error ? error.message : String(error));
      }
    }
    let attachments: string[];
    try {
      attachments = attachmentArgs(request.attachments ?? []);
    } catch (error) {
      return rejected(error instanceof Error ? error.message : String(error));
    }
    let project: ResolvedChatgptProject | undefined;
    if (request.chatgptProject) {
      const resolved = await resolveChatgptProject(request.chatgptProject, projectsPath);
      if (!resolved.ok) return { ok: false, failure: resolved.failure };
      // The name of the project is a value of an option as well: it is read
      // from the configuration of the CLI (`projects.json`), and a name that
      // starts with a dash would be read as another flag. It is refused before
      // any process starts, like every other value of an option.
      try {
        project = { ...resolved.value, name: safeCliValue('project', resolved.value.name) };
      } catch (error) {
        return rejected(error instanceof Error ? error.message : String(error));
      }
    }
    const id = effectiveId(request.requestId);
    const requiredFlags = [
      ...(session ? ['--session'] : []),
      ...(schema ? ['--output-schema'] : []),
    ];
    // The program of the CLI is opened before the first process of the
    // operation: every probe and the run itself start the file it holds.
    const compat = await ensureFlagsSupported(program, 'ask', requiredFlags);
    if (compat) return { ok: false, failure: compat };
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
      ...(model ? ['--model', model] : []),
      ...(project ? ['--project', project.name] : []),
      ...(request.timeoutMs ? ['--timeout', String(Math.ceil(request.timeoutMs / 1000))] : []),
      ...attachments,
      // The prompt is a positional argument: `--` keeps a prompt that starts
      // with a dash out of the options.
      '--',
      throughStdin ? CONTEXT_PROMPT : request.prompt,
    ];
    const result = await run(program, args, {
      timeoutMs: turnTimeout(request.timeoutMs),
      ...(throughStdin ? { input: request.prompt } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
      ...(request.cwd ? { cwd: request.cwd } : {}),
    });
    if (result.mutated) return mutatedFailure(result.started);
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
    const outcome = await outcomeOf(envelope, request, id);
    return outcome;
  };

  const resume = async (
    request: BackendRequest,
    program: ProgramHandle,
  ): Promise<BackendOutcome<BackendResponse>> => {
    // The program of the CLI could not be opened: the request is refused
    // before any process starts.
    if (!program.opened) return { ok: false, failure: program.failure };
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
    let schema = request.outputSchemaPath;
    if (schema !== undefined) {
      try {
        schema = safeCliValue('outputSchemaPath', schema);
      } catch (error) {
        return rejected(error instanceof Error ? error.message : String(error));
      }
      if (!(await isReadableFile(schema))) {
        return {
          ok: false,
          failure: {
            kind: 'rejected',
            message: `The JSON Schema '${schema}' cannot be read — the CLI would refuse the request anyway.`,
            submission: 'not_submitted',
          },
        };
      }
      const contract = await schemaContractOf(schema);
      if (contract?.invalid) {
        return {
          ok: false,
          failure: {
            kind: 'rejected',
            message: `The JSON Schema '${schema}' is not a schema the CLI can validate: ${contract.invalid}.`,
            submission: 'not_submitted',
          },
        };
      }
    }
    // The model is a value of an option: it is checked before any process
    // starts, exactly as in `ask`.
    let model: string | undefined;
    if (request.model !== undefined) {
      try {
        model = modelArg(request.model);
      } catch (error) {
        return rejected(error instanceof Error ? error.message : String(error));
      }
    }
    const resumeFlags = [...(session ? ['--session'] : []), ...(schema ? ['--output-schema'] : [])];
    // The program of the CLI is opened before the first process of the
    // operation: every probe and the run itself start the file it holds.
    const compat = await ensureFlagsSupported(program, 'resume', resumeFlags);
    if (compat) return { ok: false, failure: compat };
    // `resume` waits for the reply of the request on the server — the prompt
    // is not sent again.
    const result = await run(
      program,
      [
        'resume',
        id,
        // The busy policy of the backend: the window is not waited for.
        '--busy',
        'fail',
        ...(session ? ['--session', session] : []),
        ...(schema ? ['--output-schema', schema] : []),
        ...(model ? ['--model', model] : []),
        ...(request.timeoutMs ? ['--timeout', String(Math.ceil(request.timeoutMs / 1000))] : []),
      ],
      {
        timeoutMs: turnTimeout(request.timeoutMs),
        ...(request.signal ? { signal: request.signal } : {}),
        ...(request.cwd ? { cwd: request.cwd } : {}),
      },
    );
    // A resume is a read of a reply the model already produced: a program that
    // was changed does not answer the question the caller asked, and the rule
    // is the rule of every other operation.
    if (result.mutated) return mutatedFailure(result.started);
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
    return await outcomeOf(envelope, request, id);
  };

  return {
    name: CHATGPT_USE_BACKEND_NAME,
    capabilities: CHATGPT_USE_CAPABILITIES,

    ask: (request) => queued(request, (program) => ask(request, program)),

    resume: (request) => queued(request, (program) => resume(request, program)),

    status: async (requestId: string): Promise<BackendStatus> => {
      const id = effectiveId(requestId);
      // The receipt of the CLI is read with the envelope of the CLI: a
      // version that is not supported is a receipt whose fields cannot be
      // read, and the state of the request is unknown then — never
      // `submitted`.
      // The check and the read share one program: the file that answers is
      // the file whose version was checked — a program that was replaced in
      // between is not run at all.
      const checked = await withProgram(async (program) => {
        if (!program.opened) return { failure: program.failure, result: undefined };
        const compat = await ensureSupportedVersion(program, 'status');
        if (compat) return { failure: compat, result: undefined };
        const result = await run(
          program,
          ['status', id],
          { timeoutMs: CHATGPT_STATUS_TIMEOUT_MS },
          maintenanceRunner,
        );
        return { failure: undefined, result };
      });
      if (checked.failure) return { requestId, submission: 'unknown' };
      const result = checked.result;
      // A program that was changed while it answered says nothing about the
      // request.
      if (result.mutated) return { requestId, submission: 'unknown' };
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
      // The version of the CLI is checked for every operation: the cancel
      // reads the envelope of the CLI like every other operation, and a
      // cancel that is sent to an unknown program cancels nothing.
      // The check and the cancel share one program: the file that cancels
      // the request is the file whose version was checked.
      const checked = await withProgram(async (program) => {
        if (!program.opened) return { failure: program.failure, result: undefined };
        const compat = await ensureFlagsSupported(program, 'cancel', session ? ['--session'] : []);
        if (compat) return { failure: compat, result: undefined };
        const result = await run(
          program,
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
        return { failure: undefined, result };
      });
      if (checked.failure) return { ok: false, failure: checked.failure };
      const result = checked.result;
      // One rule for the changed program, and it is the rule of the other
      // operations: a cancel that a program nobody checked reported is not a
      // cancel anybody established.
      if (result.mutated) return mutatedFailure(result.started);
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
  /**
   * The schema forbids the keys it does not declare (`additionalProperties:
   * false`).
   *
   * A record that carries a key the schema never named is not a value of that
   * schema — the key is the marker of the wrapper around it. The keyword is
   * read because it decides that question; every other keyword of JSON Schema
   * is left to the CLI, which validates the answer.
   */
  closed: boolean;
}

/**
 * One branch of a group of alternatives.
 *
 * A branch that names keys describes a shape; a branch that names only a kind
 * describes nothing about the keys of the value — it is carried by every
 * record of that kind.
 */
interface AlternativeBranch {
  /** The shape of the branch — undefined when the branch names no key. */
  variant?: SchemaVariant;
  /** The kinds the branch declares. */
  types: string[];
}

/**
 * The alternatives of one composition keyword — `oneOf` or `anyOf`.
 *
 * The keywords are independent constraints: a schema that names both of them
 * holds two of them at the same time, and the value has to carry one branch of
 * each of them. The branches of the two keywords are therefore kept apart —
 * merged into one list, a value that carries a branch of `anyOf` would pass a
 * schema that demands a branch of `oneOf` as well.
 */
interface AlternativeGroup {
  /** The branches of the group — the value has to carry one of them. */
  branches: AlternativeBranch[];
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
 *
 * The same holds for the shape: the constraints of the root and the
 * constraints of the alternative hold at the same time. The root and the
 * alternatives are not neighbours of one another — a value that carries the
 * root alone does not carry the schema when the schema offers alternatives.
 *
 * The parts of a conjunction (`allOf`) keep their own kinds: a part that
 * declares no key still declares a kind, and that kind holds at the same time
 * as the kinds of the other parts.
 */
interface SchemaContract {
  /** The shape of the root of the schema — undefined when the root describes none. */
  root?: SchemaVariant;
  /** The groups of alternatives — one group per composition keyword. */
  groups: AlternativeGroup[];
  /** The parts of a conjunction (`allOf`) — every one of them holds at the same time. */
  conjunction: SchemaVariant[];
  /** The types the root of the schema declares for the value itself — empty means it declares none. */
  types: string[];
  /** The types every part of the conjunction declares — one list per part. */
  conjunctionTypes: string[][];
  /**
   * The schema is no schema the CLI can validate — the reason it is refused.
   *
   * A composition without a branch is a constraint nothing satisfies: the
   * schema is invalid, and a request that names it is refused before it is
   * submitted rather than sent to a CLI that would refuse it in its own words.
   */
  invalid?: string;
}

/**
 * The shape of one alternative of a schema.
 *
 * The keys the value must carry are the required keys of the schema: a
 * property that the schema does not require is optional, and a value that
 * leaves it out still carries the schema. A schema that names neither
 * describes nothing — it has no shape.
 */
function schemaVariantOf(schema: Record<string, unknown>): SchemaVariant | undefined {
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
  const properties = isRecord(schema.properties) ? schema.properties : {};
  const keys = Object.keys(properties);
  // A schema that forbids the keys it does not declare describes a shape even
  // when it names no key: the empty record is the only value it allows.
  const closed = schema.additionalProperties === false;
  if (keys.length === 0 && required.length === 0 && !closed) return undefined;
  const types: Record<string, string[]> = {};
  for (const key of keys) {
    const property = isRecord(properties[key]) ? properties[key] : undefined;
    const type = property?.type;
    if (typeof type === 'string') types[key] = [type];
    else if (Array.isArray(type)) {
      types[key] = type.filter((entry): entry is string => typeof entry === 'string');
    }
  }
  return { required, properties: keys, types, closed };
}

/**
 * Whether a schema describes the value with a shape of keys at all.
 *
 * A schema that declares no key — neither required nor optional, neither in
 * the root nor in a part of it — says nothing about the shape of the value.
 */
function describesShape(contract: SchemaContract): boolean {
  if (contract.root !== undefined) return true;
  if (contract.conjunction.length > 0) return true;
  // A branch that names only a kind describes no key of the value: it does
  // not make the schema a schema of keys.
  return contract.groups.some((group) =>
    group.branches.some((branch) => branch.variant !== undefined),
  );
}

/**
 * The reason a schema that forbids every value is refused.
 */
const IMPOSSIBLE_SCHEMA = 'the schema forbids every value — no answer can carry it';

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

/**
 * Whether a schema forbids every value.
 *
 * A group of alternatives without a branch a value can carry forbids every
 * record, and so does a part of a conjunction that forbids every value. The
 * check reads the compositions inside the compositions and the schemas of the
 * **required** properties: a property that the schema does not require may be
 * left out, and a schema that forbids it is not a schema nobody can satisfy.
 *
 * A schema nobody can satisfy is refused before the request is submitted: the
 * turn of the model is not spent on an answer no value can carry.
 */
/**
 * Whether a schema declares no constraint at all.
 *
 * A schema that names no keyword is carried by every value — the boolean `true`
 * written as an object. Two such branches of one `oneOf` are carried by every
 * value together, so no value carries exactly one of them.
 */
function declaresNothing(schema: unknown): boolean {
  return isRecord(schema) && Object.keys(schema).length === 0;
}

function forbidsEveryValue(schema: unknown): boolean {
  // The boolean schema of JSON Schema: `false` accepts nothing.
  if (schema === false) return true;
  if (!isRecord(schema)) return false;
  for (const key of ['oneOf', 'anyOf'] as const) {
    const branches = schema[key];
    if (!Array.isArray(branches)) continue;
    // A branch that is `true` forbids nothing, and a branch that is `false`
    // forbids every value: the group is impossible when no branch is left that
    // a value can carry.
    const satisfiable = branches.filter((branch) => branch !== false && !forbidsEveryValue(branch));
    if (satisfiable.length === 0) return true;
    // `oneOf` demands **exactly one** matching branch, `anyOf` at least one.
    // Two branches that forbid nothing are carried by every value at once, so
    // no value carries exactly one of them: such a `oneOf` forbids every
    // value. The rule is read only where it cannot be wrong — a branch that
    // forbids nothing is the one case the count is known without knowing the
    // value.
    if (key === 'oneOf' && satisfiable.length > 1) {
      const open = satisfiable.filter((branch) => branch === true || declaresNothing(branch));
      if (open.length > 1) return true;
    }
  }
  // Every part of a conjunction holds at the same time: a part that forbids
  // every value forbids every value of the whole schema.
  const parts = schema.allOf;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (forbidsEveryValue(part)) return true;
    }
  }
  // A required property has to be there: a property whose schema forbids
  // every value makes the whole schema impossible.
  const properties = schema.properties;
  const required = schema.required;
  if (Array.isArray(required)) {
    // A closed schema forbids every key it does not declare. A required
    // property that is not declared is then a key that has to be there and
    // cannot be there — no record satisfies it. An open schema declares
    // nothing about such a key, so it is left alone.
    const closed = schema.additionalProperties === false;
    for (const name of required) {
      if (typeof name !== 'string') continue;
      const declared = isRecord(properties) ? properties[name] : undefined;
      if (declared === undefined) {
        if (closed) return true;
        continue;
      }
      if (forbidsEveryValue(declared)) return true;
    }
  }
  return false;
}

async function schemaContractOf(schemaPath: string): Promise<SchemaContract | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(schemaPath, 'utf8'));
    // A boolean schema of JSON Schema at the root. `true` forbids nothing and
    // describes no shape, so the record the CLI validated is the value. `false`
    // accepts nothing: no answer can carry it, and the request is refused
    // before it is submitted — the same rule as every other impossible schema,
    // and it must not be lost because the schema is not an object.
    if (parsed === false) {
      return {
        groups: [],
        conjunction: [],
        types: [],
        conjunctionTypes: [],
        invalid: IMPOSSIBLE_SCHEMA,
      };
    }
    if (!isRecord(parsed)) return undefined;
    const types = declaredTypesOf(parsed);
    // A schema that forbids every value is refused before the request is
    // submitted: no answer can carry it.
    const impossible = forbidsEveryValue(parsed);
    // A composition inside a composition is not read by the interpreter: a
    // schema whose shape is only half read has no shape at all, and its value
    // is the record of the envelope — never a wrapper read out of it.
    if (holdsNestedComposition(parsed)) {
      return {
        groups: [],
        conjunction: [],
        types,
        conjunctionTypes: [],
        ...(impossible ? { invalid: IMPOSSIBLE_SCHEMA } : {}),
      };
    }
    // A schema that offers alternatives describes the value with any of them.
    // The kinds of an alternative are kept apart from the kinds of the root:
    // both constraints hold at the same time. The keywords are kept apart from
    // each other as well: `oneOf` and `anyOf` are two constraints, and a value
    // has to carry one branch of each of them.
    const groups: AlternativeGroup[] = [];
    const root = schemaVariantOf(parsed);
    // A boolean schema of JSON Schema: `true` forbids nothing and `false`
    // accepts nothing. A branch that is `true` is carried by every value, and a
    // branch that is `false` is carried by no value at all — it is no branch
    // of the group. It does not make the group impossible either: a group that
    // holds a satisfiable branch beside it is still satisfiable.
    for (const key of ['oneOf', 'anyOf'] as const) {
      const branches = parsed[key];
      if (!Array.isArray(branches)) continue;
      const list: AlternativeBranch[] = [];
      for (const branch of branches) {
        if (branch === true) {
          // A branch that forbids nothing: it declares no kind, and a kind it
          // does not declare is every kind.
          list.push({ types: [] });
          continue;
        }
        if (branch === false) {
          // A branch that accepts nothing is never carried by a value: it is
          // no branch of the group. The group is impossible only when no
          // satisfiable branch is left.
          continue;
        }
        if (!isRecord(branch)) continue;
        const variant = schemaVariantOf(branch);
        // A branch that names no key still names a kind — and a branch that
        // names neither is carried by every value.
        list.push({ ...(variant ? { variant } : {}), types: declaredTypesOf(branch) });
      }
      groups.push({ branches: list });
    }
    // Every part of a conjunction holds at the same time: a value that breaks
    // one of them does not carry the schema. A part that declares no key still
    // declares a kind, and that kind holds at the same time as the others.
    const conjunction: SchemaVariant[] = [];
    const conjunctionTypes: string[][] = [];
    const parts = parsed.allOf;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        if (!isRecord(part)) continue;
        const variant = schemaVariantOf(part);
        // A part of a conjunction does not describe the value on its own: it
        // adds its constraints to the value.
        if (variant) conjunction.push(variant);
        conjunctionTypes.push(declaredTypesOf(part));
      }
    }
    // A schema that describes a primitive or an empty object has no shape of
    // keys — the contract still holds, because it holds the types.
    // A composition without a branch is a constraint nothing satisfies: the
    // schema is invalid, and a request that names it is refused before it is
    // submitted.
    const emptyGroup = groups.find((group) => group.branches.length === 0);
    const invalid = emptyGroup
      ? 'a composition of the schema holds no branch it can satisfy'
      : impossible
        ? IMPOSSIBLE_SCHEMA
        : undefined;
    return {
      ...(root ? { root } : {}),
      groups,
      conjunction,
      types,
      conjunctionTypes,
      ...(invalid ? { invalid } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The composition keywords of a schema — the ones that hold several shapes at once. */
const COMPOSITIONS = ['allOf', 'oneOf', 'anyOf'] as const;

/**
 * Whether a schema holds a composition inside a composition.
 *
 * The interpreter reads the compositions of the top level: the branches of
 * `oneOf`/`anyOf` and the parts of `allOf` are read as plain shapes. A
 * composition inside one of them is not read — and a shape that is only half
 * read is no shape at all: such a schema says nothing about the shape of the
 * value, and the record of the envelope is the value itself.
 */
function holdsNestedComposition(schema: Record<string, unknown>): boolean {
  for (const key of COMPOSITIONS) {
    const branches = schema[key];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (!isRecord(branch)) continue;
      if (COMPOSITIONS.some((inner) => inner in branch)) return true;
    }
  }
  return false;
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
 * The constraints of the root of the schema and the constraints of one of its
 * alternatives hold at the same time: a value carries the schema when it
 * carries the root *and* one of the alternatives. The root and the
 * alternatives are not neighbours of one another — a record that carries the
 * root alone is a wrapper of the value, not the value.
 *
 * Every group of alternatives holds at the same time as the others: a schema
 * that names `oneOf` and `anyOf` demands one branch of each of them.
 *
 * A record carries a shape when every required key of the shape is there,
 * with the type the schema declares. A property that the schema does not
 * require is optional — a record that leaves it out still carries the shape.
 * A property the record does carry has to have the type the schema declares
 * for it: an optional property is optional in its presence, never in its
 * kind.
 *
 * A shape that requires nothing forbids nothing: the value may leave every
 * declared property out, and it may carry keys the schema never named. A
 * schema that forbids a record does not describe a value of it — the record is
 * then something else, and the wrapper keys decide what it holds.
 */
function carriesSchema(record: Record<string, unknown>, contract: SchemaContract): boolean {
  // The root holds for every value of the schema.
  if (contract.root && !carriesShape(record, contract.root)) return false;
  // Every part of a conjunction holds at the same time.
  for (const part of contract.conjunction) {
    if (!carriesShape(record, part)) return false;
  }
  // Every group of alternatives holds at the same time: the value carries one
  // branch of each of them. A group without a branch is a constraint nothing
  // satisfies — the schema forbids every record.
  for (const group of contract.groups) {
    if (group.branches.length === 0) return false;
    if (!group.branches.some((branch) => carriesBranch(record, branch))) return false;
  }
  // A schema that describes no shape of keys at all describes the value with
  // its kind alone — there is no shape to carry.
  if (!describesShape(contract)) return false;
  return true;
}

/**
 * Whether a record carries a branch of a group of alternatives.
 *
 * A branch that names keys is carried when the record carries that shape. A
 * branch that names only a kind is carried by every record of that kind: it
 * says nothing about the keys of the value, and it forbids nothing either.
 */
function carriesBranch(record: Record<string, unknown>, branch: AlternativeBranch): boolean {
  if (branch.variant !== undefined && !carriesShape(record, branch.variant)) return false;
  return acceptsDeclared(branch.types, jsonTypeOf(record));
}

/** Whether a record carries a shape: its required keys, and the kinds of the properties it carries. */
function carriesShape(record: Record<string, unknown>, variant: SchemaVariant): boolean {
  return (
    carriesRequiredKeys(record, variant) &&
    carriesDeclaredTypes(record, variant) &&
    carriesNoExtraKeys(record, variant)
  );
}

/**
 * Whether the record carries no key the shape does not declare.
 *
 * A schema that forbids the keys it does not declare (`additionalProperties:
 * false`) forbids a record that carries one: the key is then the marker of
 * the wrapper around the value, and the record is not the value itself.
 */
function carriesNoExtraKeys(record: Record<string, unknown>, variant: SchemaVariant): boolean {
  if (!variant.closed) return true;
  return Object.keys(record).every((key) => variant.properties.includes(key));
}

/**
 * Whether every property the record carries has the type the shape declares
 * for it.
 *
 * A property the schema does not require is optional — the record may leave
 * it out — but a property it does carry holds only when it has the declared
 * kind. A record that carries a property of another kind does not carry the
 * shape: it is not the value of that schema.
 */
function carriesDeclaredTypes(record: Record<string, unknown>, variant: SchemaVariant): boolean {
  return variant.properties.every(
    (key) => !(key in record) || fitsType(record[key], variant.types[key]),
  );
}

/** Whether a record carries every required key of a shape, with its type. */
function carriesRequiredKeys(record: Record<string, unknown>, variant: SchemaVariant): boolean {
  return variant.required.every(
    (key) => key in record && fitsType(record[key], variant.types[key]),
  );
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
 * - a record that the schema does not forbid *is* the value — the validated
 *   answer is never rewritten, not even when one of its properties holds a JSON
 *   document. The schema decides this: the schema forbids a record that leaves
 *   a required key out or that carries a declared property of another kind, a
 *   schema that offers alternatives forbids a record that carries none of
 *   them, and a schema that forbids nothing forbids every record;
 * - a record that the schema forbids is the wrapper of it: the value is read
 *   out of the wrapper key, and a JSON document under that key is the value it
 *   holds. A key the schema declares as a property of the value is not a
 *   wrapper key — the schema said what the value holds;
 * - a schema that declares no key at all says nothing about the shape of the
 *   value: the record the CLI validated is the value itself, and the keys it
 *   carries are properties of that value — not a wrapper around it. Reading a
 *   wrapper out of it would change the answer of the model without a word;
 * - a record without any wrapper key is the value — unless the schema forbids
 *   it: a record the schema forbids and that carries no wrapper key holds no
 *   value at all, and the answer is not usable.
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
  // A schema that declares no key describes the value with its type alone:
  // the record the CLI validated is the value itself, and a key it carries is
  // a property of that value — not a wrapper around it.
  if (contract !== undefined && !describesShape(contract) && allowsKind(contract, 'object')) {
    return result;
  }
  // An empty record is the value of a schema that asks for an object without
  // required keys. A schema that requires a key forbids it — and a forbidden
  // record is not the value.
  if (keys.length === 0) {
    if (contract !== undefined && describesShape(contract)) return undefined;
    return allowsKind(contract, 'object') ? result : undefined;
  }
  // The record does not carry the value of the schema: it is the wrapper.
  const wrapperKey = keys.find((key) => (VALUE_KEYS as readonly string[]).includes(key));
  if (wrapperKey === undefined) {
    // A record without a wrapper key is the value itself — but only when the
    // schema does not forbid it. A schema that describes a shape forbids a
    // record that does not carry it: the record is then something else, and
    // without a wrapper key there is nothing to read the value out of. A
    // schema that cannot be read leaves the question open, and the record the
    // CLI validated is the value.
    if (contract === undefined) return result;
    if (describesShape(contract)) return undefined;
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
      // allows it — the whole rule, not only its kind.
      return isValueOfSchema(parsed, contract) ? parsed : undefined;
    }
  }
  return isValueOfSchema(candidate, contract) ? candidate : undefined;
}

/**
 * Whether a value is the value of a schema.
 *
 * The rule of the adapter is one rule: a record that the schema does not
 * forbid **is** the value. It holds for the record of the envelope and for the
 * document under a wrapper key alike — a document that the schema forbids
 * is not the value, in whatever place it was found. A value that is not a
 * record answers when the schema allows its kind.
 *
 * A schema that cannot be read says nothing: the value of the CLI is taken as
 * it is.
 */
function isValueOfSchema(value: unknown, contract: SchemaContract | undefined): boolean {
  if (contract === undefined) return true;
  if (!isRecord(value)) return allowsKind(contract, jsonTypeOf(value));
  if (carriesSchema(value, contract)) return true;
  // A schema that declares no key describes the value with its kind alone: the
  // record the CLI validated is the value itself, and the keys it carries are
  // properties of that value.
  return !describesShape(contract) && allowsKind(contract, 'object');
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
 *
 * The same holds for every group of alternatives and for every part of a
 * conjunction: the groups and the parts are independent constraints, and the
 * value has to be allowed by each of them.
 */
function allowsKind(contract: SchemaContract | undefined, kind: string): boolean {
  if (contract === undefined) return true;
  if (!acceptsDeclared(contract.types, kind)) return false;
  for (const declared of contract.conjunctionTypes) {
    if (!acceptsDeclared(declared, kind)) return false;
  }
  for (const group of contract.groups) {
    if (group.branches.length === 0) continue;
    if (!group.branches.some((branch) => acceptsDeclared(branch.types, kind))) return false;
  }
  return true;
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
  if (contract.conjunctionTypes.some((declared) => declared.includes('string'))) return true;
  return contract.groups.some((group) =>
    group.branches.some((branch) => branch.types.includes('string')),
  );
}

/** The last line of the stderr of the CLI — the diagnostic of a failure. */
function lastLine(stderr: string): string {
  const lines = stderr
    .trim()
    .split('\n')
    .filter((line) => line.trim() !== '');
  return lines.length > 0 ? (lines[lines.length - 1] as string).trim() : 'no output';
}
