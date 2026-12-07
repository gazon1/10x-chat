import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

/**
 * The isolation a run really had.
 *
 * `uid-only` is the account of the agent and nothing else: the program runs
 * as the account, but nothing limits it to the tree of a project.
 * `project` is the account plus the policy of the manifest of the project —
 * the launcher enforces it, and the program may run only what it allows.
 */
export type IsolationLevel = 'uid-only' | 'project';

/**
 * The lifecycle a run really had.
 *
 * `session` — the run was bound to the scope of the session of the
 * launcher: the scope holds the whole tree of the run, so the stop of it
 * reaches a descendant that left the group of the processes.
 * `group` — the stop of the run reaches the group of the processes only: a
 * descendant that left the group outlives it. The group is NOT the scope,
 * and a run that says `group` says that its cleanup is not the cleanup of
 * a scope.
 */
export type LifecycleLevel = 'session' | 'group';

/**
 * The state of the session that owns an invocation.
 *
 * The session is the unit that holds the whole tree of a run — a scope
 * of the manager of the account of the agent. `stopped` is a confirmed
 * cleanup; `unknown` is NOT one: the manager could not be asked, and a
 * cleanup that could not be confirmed is not a cleanup.
 */
export type SessionState = 'running' | 'stopped' | 'unknown';

/** The result of a process of the runner. */
export interface ProcessResult {
  /** The exit code of the process — `null` when it was killed. */
  code: number | null;
  /** Everything the process wrote to stdout. */
  stdout: string;
  /** Everything the process wrote to stderr. */
  stderr: string;
  /** The process was killed: it did not finish in time. */
  timedOut: boolean;
  /** The process was cancelled by an AbortSignal. */
  cancelled?: boolean;
  /**
   * The stdout was cut off: the process wrote more than the limit.
   *
   * A cut stdout is not a valid answer — the caller reads it as an unusable
   * output, not as a partial one. The stderr is a diagnostic: a cut stderr
   * says nothing about the answer, so it has its own flag.
   */
  truncated?: boolean;
  /** The stderr was cut off: the process wrote more than the limit. */
  stderrTruncated?: boolean;
  /**
   * The tree of the invocation is not confirmed gone.
   *
   * The group of the processes was still alive when the run ended, or the
   * scope of the session was not confirmed stopped: either way the cleanup
   * of the invocation is not confirmed, and a subprocess of it may still be
   * running — even though the SIGKILL was sent to the group.
   */
  orphaned?: boolean;
  /**
   * The group of the invocation outlived it.
   *
   * The processes that were left behind are reported, not hidden. Either
   * the run asked for it (a CLI that owns a session of its own says
   * `keepGroup`), or the stop of the group did not bring it down. The
   * cleanup of the invocation is not confirmed by this run, and it does not
   * claim to be.
   */
  leftBehind?: boolean;
  /**
   * The session of the launcher that owns the invocation.
   *
   * The session is the handle the stop of the invocation uses: it holds
   * the whole tree of the run, and a group of processes does not hold a
   * descendant that left it.
   */
  sessionId?: string;
  /**
   * The state of that session after the run.
   *
   * `stopped` is a confirmed cleanup. `unknown` is not one, and a run
   * that reports it says that the cleanup is not confirmed.
   */
  sessionState?: SessionState;
  /**
   * The isolation the run really had.
   *
   * The runner of the host does not know it: only the runner that hands
   * the program over to the account of the agent knows which boundary the
   * program ran behind.
   */
  isolationLevel?: IsolationLevel;
  /**
   * The lifecycle the run really had.
   *
   * The isolation says what the agent may reach; the lifecycle says what
   * the stop of the run reaches. A run that reached only the group of the
   * processes says so: the group is not the scope of a session.
   */
  lifecycleLevel?: LifecycleLevel;
  /**
   * The stop of the invocation did not go through.
   *
   * The message of the failure of the operation that was supposed to stop
   * the run — the one that owns the processes. The run is over either way;
   * this says that the cleanup of it is not confirmed.
   */
  cleanupError?: string;
}

/**
 * The lifecycle of an invocation — how it is stopped.
 *
 * The runner that starts a process owns its timeout and its cancellation.
 * The STOP of the invocation is a separate seam: a runner whose processes
 * belong to another account cannot signal them itself — the account that owns
 * the group is the one that may stop it.
 *
 * It is one extension point, not a callback per signal and per diagnostic:
 * the launcher of the account owns the stop, and the runner of the host
 * awaits it.
 */
export interface ProcessLifecycle {
  /**
   * The child of the invocation may be stopped by the runner.
   *
   * The child of a run with a lifecycle is the LAUNCHER of the account: a
   * host-side program of the developer, and the only handle of a launch
   * that is still going on. A launch that is not stopped never ends — the
   * timeout of a run has to end the run — so the runner stops the child,
   * and the lifecycle keeps the tree of the run: that one belongs to the
   * account, and the developer may not signal the processes of the account.
   *
   * The runner does NOT signal the child on its own initiative: it hands
   * the lifecycle a `stopChild` callback, and the lifecycle calls it when
   * the launch has to end — a launcher that is one step away from handing
   * its control over to a scope must not be killed before it does. The
   * runner signals the child at the end of the stop anyway: a child that
   * is still alive would keep the promise of the run pending for ever.
   *
   * The default is false: a runner whose child belongs to another account
   * may not signal it.
   */
  stopTheChild?: boolean;
  /**
   * Stop the invocation.
   *
   * The runner AWAITS the operation: the report of the run may not say that
   * the cleanup is confirmed while the stop is still on its way. A failure
   * is not swallowed — it is reported as the `cleanupError` of the run.
   *
   * The signals are transitions of the lifecycle, not repetitions of one
   * operation: a SIGTERM and the SIGKILL that follows it are two stops, and
   * the lifecycle decides what each of them means.
   */
  stop(invocation: {
    /** The group of the invocation — the leader of it. */
    pgid: number;
    /** The signal that was asked for. */
    signal: NodeJS.Signals;
    /**
     * Stop the child of the invocation — the launcher of the account.
     *
     * It is there only when the lifecycle says the child may be stopped
     * (`stopTheChild`). The lifecycle calls it when the launch has to end;
     * the runner keeps the handle of the child, and the lifecycle never
     * signals a process itself.
     */
    stopChild?: () => void;
  }): Promise<void>;
}

/** How the adapter starts a process — the seam the unit tests replace. */
export interface ProcessRunner {
  /**
   * Whether a program can be started through the descriptor of its open file.
   *
   * A runner that hands the program over to another account cannot: the
   * descriptor does not survive the handover, so the program is started by
   * its path there — the weaker guarantee, and the caller has to know it.
   */
  readonly descriptorExecution?: boolean;
  run(
    command: string,
    args: string[],
    options?: {
      timeoutMs?: number;
      input?: string;
      signal?: AbortSignal;
      /**
       * The directory the process runs in.
       *
       * It is the project context of the invocation: the working directory
       * of a run is the worktree of its Issue, not the directory the shell
       * of the developer happens to be in.
       */
      cwd?: string;
      /**
       * The lifecycle of the invocation — how it is stopped.
       *
       * The default signals the group of the child directly. A runner whose
       * processes belong to another account hands the stop over to that
       * account: the account that owns the group is the one that may stop it.
       */
      lifecycle?: ProcessLifecycle;
      /**
       * A descriptor of the program to start.
       *
       * The child inherits the descriptor as its fd 3 and starts the program
       * through it (`/proc/self/fd/3`), so the file that runs is the file the
       * descriptor holds — a program that is replaced at its path in the
       * meantime does not replace the program of the run.
       *
       * The runner starts the program by its path when no descriptor is given.
       */
      execFd?: number;
      /**
       * The group of the invocation may outlive it.
       *
       * A program that ends on its own leaves its group behind by default -
       * the runner stops it, because a descendant of an agent-controlled
       * program that keeps running is a process nobody asked for. The
       * exception is named: a run of a CLI that owns a session of its own
       * (the browser of chatgpt-use) says so, and the group of that run is
       * left to the CLI.
       */
      keepGroup?: boolean;
      /**
       * A caller that watches the stderr of the run while it is alive.
       *
       * The chunks arrive as they are written. A runner that has to stop
       * a run needs to know something the run itself publishes — the id
       * of the session that owns it — and the answer of a finished run
       * comes too late for a stop.
       */
      stderrObserver?: (chunk: string) => void;
    },
  ): Promise<ProcessResult>;
}

/** The grace period between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 2_000;

/** How long the completion waits for the group to be gone after the SIGKILL. */
const CLEANUP_WAIT_MS = 5_000;

/** How often the group is checked while the completion waits for it. */
const GROUP_POLL_MS = 50;

/**
 * How much output of a process is kept.
 *
 * The output of an external CLI is data from the outside: a program that
 * writes without end must not eat the memory of the run. The limit is far
 * above a real answer of a model.
 */
export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

/**
 * The shapes of a secret that an external CLI may print.
 *
 * Only the diagnostics of the CLI are redacted — its stdout is the payload of
 * the answer, and a redacted answer is a wrong answer. A secret that a CLI
 * prints on stdout is not copied anywhere by 10x-chat either.
 */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-***'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer ***'],
  [
    /((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|secret|cookie)["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi,
    '$1***',
  ],
];

/** Remove the secrets of a diagnostic text. */
export function redactSecrets(text: string): string {
  let result = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/**
 * The captured output of one stream — its text and how many bytes it holds.
 *
 * The limit is a limit of memory, so it is counted in bytes of UTF-8: a
 * character of two or three bytes uses more memory than a character of one.
 */
interface Capture {
  /** The text that was kept. */
  text: string;
  /** How many bytes of UTF-8 the text holds. */
  bytes: number;
}

/**
 * Append to a captured output — up to the limit of bytes, never beyond it.
 *
 * The cut never splits a character: a multibyte character that does not fit
 * is dropped as a whole, so the answer never holds a replacement character
 * that the CLI did not write.
 */
function append(capture: Capture, chunk: string): Capture {
  if (capture.bytes >= MAX_CAPTURE_BYTES) return capture;
  const room = MAX_CAPTURE_BYTES - capture.bytes;
  const buffer = Buffer.from(chunk, 'utf8');
  if (buffer.length <= room) {
    return { text: capture.text + chunk, bytes: capture.bytes + buffer.length };
  }
  let end = room;
  // The byte at `end` is the first one that does not fit: when it is the rest
  // of a character, the character is dropped as a whole.
  while (end > 0 && end < buffer.length && ((buffer[end] as number) & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: capture.text + buffer.subarray(0, end).toString('utf8'),
    bytes: capture.bytes + end,
  };
}

/**
 * The runner of the real processes.
 *
 * The process is started without a shell, so a prompt or a path is never
 * interpolated into a command line.
 */
export const nodeProcessRunner: ProcessRunner = {
  run(command, args, options = {}) {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        resolve({ code: null, stdout: '', stderr: 'aborted', timedOut: false, cancelled: true });
        return;
      }
      // The child leads a process group of its own (a session of its own on
      // POSIX): the group is the unit of the cleanup of the invocation, so a
      // termination takes the subprocesses the CLI spawned — the browser of a
      // session — and no one else with it.
      const detached = process.platform !== 'win32';
      // The program of a descriptor: the child inherits the descriptor as its
      // fd 3 and starts the file it holds, so the file that answers is the
      // file that was inspected. A platform without `/proc` starts the program
      // by its path — the weaker guarantee, documented in the backend.
      const execFd = options.execFd;
      const throughDescriptor = execFd !== undefined && process.platform === 'linux';
      const stdio: Array<'ignore' | 'pipe' | number> = [
        options.input === undefined ? 'ignore' : 'pipe',
        'pipe',
        'pipe',
      ];
      if (throughDescriptor) stdio.push(execFd);
      const child = spawn(throughDescriptor ? '/proc/self/fd/3' : command, args, {
        stdio,
        detached,
        // The working directory of the invocation is the project context of
        // the run: the caller names it, the runner does not guess it.
        ...(options.cwd ? { cwd: options.cwd } : {}),
      });
      let stdout: Capture = { text: '', bytes: 0 };
      let stderr: Capture = { text: '', bytes: 0 };
      // One decoder per stream: the incomplete character of a chunk is kept
      // until its rest arrives.
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let timedOut = false;
      let cancelled = false;
      /**
       * A stop of the invocation was asked for, and it is not delivered yet.
       *
       * The timeout and the cancellation are ONE state: the first request
       * wins, and the second one does not send a second signal. The event
       * of the abort and the timer of the timeout can both reach the runner
       * before the process has spawned: a stop of a child without a pid is
       * a stop of nothing, and the child would keep running. The request
       * is kept, and the stop happens when the process is there.
       */
      let stopRequested = false;
      /**
       * The first signal of the stop was sent — one stop, one signal.
       *
       * A timeout and a cancellation that happen almost at the same time
       * are one stop of the invocation, not two.
       */
      let stopSignalled = false;
      /** The process has spawned: it has a pid, and it may be stopped. */
      let spawned = false;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      // The bytes the process wrote, counted on the wire: the decoder holds
      // the incomplete character of a chunk, and those bytes are bytes the
      // process wrote — the capture of the text would not count them.
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let killTimer: NodeJS.Timeout | undefined;
      /**
       * The escalation of the stop — the SIGKILL that follows the SIGTERM.
       *
       * It is a promise and not only a timer: the report of the run is
       * written only after the cleanup of the invocation is over, and the
       * hard stop of the scope is part of it.
       */
      let escalation: Promise<void> | undefined;
      /** The end of the escalation — it resolves the promise of it. */
      let endEscalation: (() => void) | undefined;
      /** A stop of the invocation was asked for. */
      let stopAsked = false;
      /** The SIGKILL of the group was sent — the group is on its way down. */
      let escalated = false;
      /** When the wait for the group ends, if it is still there. */
      let cleanupDeadline = 0;
      /** The run failed: nothing waits for the group any more. */
      let failed = false;
      /**
       * The failure of the stop of the invocation, when it failed.
       *
       * It is kept, not swallowed: the report of the run says that the
       * cleanup is not confirmed, and why.
       */
      let cleanupError: string | undefined;
      /**
       * The stops of the invocation that are on their way.
       *
       * The report of the run is written only after every one of them is
       * over: a report that claims a confirmed cleanup while the stop is
       * still on its way is a wrong report.
       */
      const pendingStops: Promise<void>[] = [];
      /**
       * Whether the invocation is still alive.
       *
       * The group outlives its leader: a descendant that ignores the first
       * signal keeps the group alive after the leader is gone. The group —
       * not the leader — is therefore the unit of the check.
       */
      const invocationAlive = (): boolean => {
        const pid = child.pid;
        if (pid === undefined) return false;
        if (!detached) return child.exitCode === null && child.signalCode === null;
        try {
          process.kill(-pid, 0);
          return true;
        } catch (error) {
          // EPERM: the group is there, but this process may not signal it.
          return (error as NodeJS.ErrnoException).code === 'EPERM';
        }
      };
      /**
       * Stop the launcher of the invocation — the host-side program that
       * owns it.
       *
       * The launcher of the account runs as the developer: the developer
       * may signal it, and it is the handle of a launch that is still going
       * on. Only the launcher itself is signalled — the group of the
       * invocation may hold the processes of the account, and the
       * developer may not signal those.
       *
       * The descendants the launcher spawned are the business of the
       * launcher: they are the tree of the run, and the scope of the
       * session (or the account that owns the group) stops them.
       */
      const stopLauncher = (signal: NodeJS.Signals): void => {
        try {
          child.kill(signal);
        } catch {
          // The launcher may be gone already.
        }
      };
      /**
       * Stop the whole tree of the invocation.
       *
       * The child leads a group of its own, so stopping the group takes down
       * every subprocess the CLI spawned (the browser of a session) with it —
       * and no one else.
       *
       * The runner AWAITS the operation: a report that claims the cleanup is
       * confirmed while the stop is still on its way is a wrong report.
       */
      const kill = async (signal: NodeJS.Signals): Promise<void> => {
        const pid = child.pid;
        if (pid === undefined) {
          // The stop could not be delivered: there was no process to stop.
          // The end of an escalation is not a confirmed cleanup.
          cleanupError ??= 'the process had no pid — the stop of the invocation was not delivered';
          return;
        }
        // The account that owns the group is the one that may stop it: a
        // runner that hands its processes over hands the stop over too.
        const lifecycle = options.lifecycle;
        if (lifecycle) {
          // The child of a runner with a lifecycle is the LAUNCHER of the
          // account: a host-side program of the developer, and the only
          // handle of a launch that is still going on. The tree of the run
          // belongs to the account and to the scope of its session — the
          // lifecycle owns it, and the developer may not signal the
          // processes of the account.
          //
          // The launch is NOT stopped before the lifecycle: the launcher
          // publishes the id of its scope BEFORE it starts the program of
          // the agent, and a launcher that is one step away from that
          // handover must not be killed before it makes it — a scope that
          // can be named is a scope that can be stopped, and the cleanup of
          // the run is confirmed instead of being reported as unconfirmed.
          // The lifecycle decides WHEN the launch is stopped: it is given
          // the handle of the child, and it calls it.
          // The operation of the stop is kept, so the report of the run is
          // not written before the stop is over: a report that claims a
          // confirmed cleanup while the stop is on its way is a wrong report.
          const stop = (async (): Promise<void> => {
            try {
              // The stop does not carry the directory of the invocation:
              // the tree may be gone by the time the cleanup runs, and a
              // cleanup that depends on it fails exactly when it is needed.
              await lifecycle.stop({
                pgid: pid,
                signal,
                ...(lifecycle.stopTheChild === true
                  ? { stopChild: (): void => stopLauncher(signal) }
                  : {}),
              });
            } catch (error) {
              cleanupError ??= error instanceof Error ? error.message : String(error);
            } finally {
              // The child is stopped at the end of the stop, whatever the
              // lifecycle answered: a launcher that is still alive would
              // keep the promise of the run pending for ever, and the
              // timeout of a run has to end the run. The lifecycle usually
              // stopped it earlier — this is the net under it.
              if (lifecycle.stopTheChild === true) stopLauncher(signal);
            }
          })();
          pendingStops.push(stop);
          await stop;
          return;
        }
        if (detached) {
          // The group of the child is the invocation: it holds every descendant
          // the CLI spawned and no one else, so it is the unit of the cleanup.
          try {
            process.kill(-pid, signal);
            return;
          } catch {
            // The group may be already gone: the child is then the last of it.
          }
        }
        try {
          child.kill(signal);
        } catch {
          // The process may already be gone.
        }
      };
      /**
       * The end of the escalation — the promise of it is resolved.
       *
       * The escalation is over when it has been carried out, and also when
       * it has been dropped: the unit of the cleanup is gone and nothing
       * is left to escalate.
       */
      const endEscalationNow = (): void => {
        const end = endEscalation;
        endEscalation = undefined;
        end?.();
      };
      /**
       * Drop the escalation that is still pending.
       *
       * The escalation is dropped when the unit of the cleanup is gone —
       * and the unit is the group of the processes ONLY when there is no
       * lifecycle. A scope of a session outlives the group: a descendant
       * that left the group is still in it, and the death of the group is
       * no reason to drop the hard stop of the scope.
       */
      const dropEscalation = (): void => {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        // An escalation that is already on its way is not dropped: it is
        // over when it is over.
        if (!escalated) endEscalationNow();
      };
      /**
       * The last signal of the group: the SIGKILL.
       *
       * It is sent once — a group that is still there after it is a group the
       * kernel has not cleaned up yet.
       */
      const escalate = async (): Promise<void> => {
        if (escalated) return;
        escalated = true;
        cleanupDeadline = Date.now() + CLEANUP_WAIT_MS;
        // The scope of a session outlives the group of the processes: a
        // descendant that left the group is still in the scope, and the
        // stop of the lifecycle reaches it. A group that is gone is
        // therefore no reason to skip the stop of the lifecycle — the
        // scope is the only handle there is.
        if (!invocationAlive() && !options.lifecycle) {
          endEscalationNow();
          return;
        }
        try {
          await kill('SIGKILL');
        } finally {
          endEscalationNow();
        }
      };
      /**
       * Signal the whole tree of the invocation, then escalate to SIGKILL.
       *
       * The grace period between the two signals is kept: a process that
       * ignores the first one must not keep the run pending.
       */
      const killTree = async (signal: NodeJS.Signals): Promise<void> => {
        // The escalation follows the group, not the leader: the leader may
        // exit while a descendant of the group is still running, and the
        // descendant must not outlive the invocation.
        //
        // The escalation is the hard stop of the GROUP and of nothing
        // else: a descendant that left the group is in the scope of the
        // session of the launcher, and a signal to the group does not
        // reach it. The hard stop of a scope is the business of the
        // launcher — the adapter never claims it.
        //
        // The grace period is armed BEFORE the first stop is awaited: a
        // stop that takes long — the graceful stop of a scope waits for
        // the unit's own timeout — must not delay the signal that follows
        // it. A process that ignores the first signal does not keep the
        // run pending, and a run that waits for it is a run that hangs.
        stopAsked = true;
        // The escalation is a promise and not only a timer: the report of
        // the run is written only after the cleanup of the invocation is
        // over, and the hard stop of the scope is part of it.
        escalation ??= new Promise<void>((resolve) => {
          endEscalation = resolve;
        });
        killTimer ??= setTimeout(() => {
          void escalate();
        }, KILL_GRACE_MS);
        // The first signal of the stop goes once: a timeout and a
        // cancellation that happen almost at the same time are one stop,
        // not two signals and not two escalations.
        if (stopSignalled) return;
        stopSignalled = true;
        await kill(signal);
      };
      /**
       * Ask for the stop of the invocation.
       *
       * The timeout and the cancellation are one stop: the first request
       * wins, and the second one does not send a second signal. A stop that
       * is asked for before the process has spawned waits for the pid — a
       * stop of a child without a pid is a stop of nothing.
       */
      const requestStop = (): void => {
        if (stopRequested) return;
        stopRequested = true;
        if (!spawned) return;
        void killTree('SIGTERM');
      };
      const onAbort = (): void => {
        cancelled = true;
        requestStop();
      };
      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
        // The signal may have been aborted between the check at the top of
        // the run and the registration of the listener: the event was
        // already dispatched, and a listener that comes later never sees
        // it. The flag of the signal is sticky — the cancellation is not
        // lost, and the stop follows the spawn.
        if (options.signal.aborted) onAbort();
      }
      // The process is spawned: it has a pid, and a cancellation that was
      // asked for before this moment is answered now.
      child.on('spawn', () => {
        spawned = true;
        // A stop that was asked for before the process had a pid is not
        // lost: the stop happens now, and the signal it carries reaches
        // the group of the invocation.
        if (stopRequested) void killTree('SIGTERM');
      });
      if (options.input !== undefined) {
        // The stdin of the process is closed after the input: the CLI reads it
        // until the end and then it has the whole of it. A process that dies
        // before it reads the whole of it breaks the pipe: the exit code of
        // the process says why it died, and the broken pipe is not a crash.
        child.stdin?.on('error', () => {});
        child.stdin?.end(options.input);
      }
      const timer = options.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            requestStop();
          }, options.timeoutMs)
        : undefined;
      child.stdout?.on('data', (chunk: Buffer) => {
        // A chunk ends where the kernel ended it: a multibyte character can
        // straddle the boundary. The decoder holds the incomplete sequence
        // until its rest arrives — `String(chunk)` would put a replacement
        // character in the answer and could break the JSON of it.
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_CAPTURE_BYTES) stdoutTruncated = true;
        stdout = append(stdout, stdoutDecoder.write(chunk));
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_CAPTURE_BYTES) stderrTruncated = true;
        const written = stderrDecoder.write(chunk);
        stderr = append(stderr, written);
        // The caller that watches the run sees the text as it is written:
        // a stop may need a fact the run publishes while it is alive.
        options.stderrObserver?.(written);
      });
      /**
       * The result of the run, with the state of the cleanup in it.
       *
       * The failure of the stop is part of the answer: a run whose cleanup
       * did not go through says so, and does not look clean.
       */
      const finish = (
        result: ProcessResult,
        extra: Partial<ProcessResult> = {},
      ): ProcessResult => ({
        ...result,
        ...extra,
        ...(cleanupError ? { cleanupError } : {}),
      });
      /**
       * Settle the run — after every stop of it is over.
       *
       * The stops that are still on their way are awaited first: the report
       * of the run says whether the cleanup of the invocation is confirmed,
       * and the failure of a stop belongs in that report.
       */
      const settle = async (
        result: ProcessResult,
        extra: Partial<ProcessResult> = {},
      ): Promise<void> => {
        // The escalation that is still pending is NOT dropped here: the
        // report of the run is written only after the cleanup of the
        // invocation is over, and the hard stop of the scope is part of it.
        // The escalation is dropped by the death of the GROUP — when the
        // group is the unit of the cleanup.
        if (escalation) await escalation;
        let settled = 0;
        while (settled < pendingStops.length) {
          const rest = pendingStops.slice(settled);
          settled = pendingStops.length;
          await Promise.all(rest);
        }
        resolve(finish(result, extra));
      };
      child.on('error', (error) => {
        if (timer) clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
        failed = true;
        reject(error);
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
        // The end of the stream flushes the decoder: a character that never
        // arrived whole is a replacement character, not a silent loss.
        stdout = append(stdout, stdoutDecoder.end());
        stderr = append(stderr, stderrDecoder.end());
        // The diagnostics of the CLI may hold a secret: they are redacted
        // before they leave the runner.
        const result: ProcessResult = {
          code,
          stdout: stdout.text,
          stderr: redactSecrets(stderr.text),
          timedOut,
          ...(cancelled ? { cancelled: true } : {}),
          ...(stdoutTruncated ? { truncated: true } : {}),
          ...(stderrTruncated ? { stderrTruncated: true } : {}),
        };
        // The group outlives its leader: a descendant that ignores the first
        // signal is still running when the leader is gone. The invocation is
        // over only when the group is gone — the caller must not start
        // another invocation while a subprocess of this one is alive.
        // The group of the processes and the scope of the session are two
        // different units of the cleanup. Without a lifecycle the group IS
        // the unit: a group that is gone is a cleanup that is done. With a
        // lifecycle the scope is the unit — a descendant that left the
        // group is still in the scope — and the death of the group says
        // NOTHING about it: the escalation of the stop is not dropped, and
        // the scope is stopped even when the group is already gone.
        if (!invocationAlive()) {
          // The group is left to the CLI of the backend: the run ended on
          // its own, and the CLI owns the session of its group.
          if (options.keepGroup && !timedOut && !cancelled) {
            dropEscalation();
            void settle(result);
            return;
          }
          if (!options.lifecycle) {
            dropEscalation();
            void settle(result);
            return;
          }
          if (!stopAsked) {
            // The run ended on its own and left its scope behind: the scope
            // is stopped, and the state after the stop is the evidence.
            void killTree('SIGTERM');
          }
          void settle(result);
          return;
        }

        // The invocation ended on its own. Its group does NOT outlive it:
        // a descendant of an agent-controlled program that keeps running
        // after the program is gone is a process of the agent that nobody
        // asked for, and the run stops it. The exception is named - a run
        // of a CLI that owns a session of its own says keepGroup - and it
        // is never the default.
        if (!timedOut && !cancelled) {
          if (options.keepGroup) {
            void settle(result, { leftBehind: true });
            return;
          }
          void killTree('SIGTERM');
          waitForGroupGone(result, { leftBehind: true });
          return;
        }
        waitForGroupGone(result);
      });
      /**
       * Wait for the group of the invocation to be gone.
       *
       * The escalation brings the group down; the completion waits for it, so
       * the caller never starts another invocation while a subprocess of this
       * one is alive. The wait is bounded: a group that outlives the SIGKILL
       * is reported as such — the run is over, but its cleanup is not
       * confirmed.
       */
      const waitForGroupGone = (
        result: ProcessResult,
        extra: Partial<ProcessResult> = {},
      ): void => {
        const poll = (): void => {
          if (failed) return;
          if (!invocationAlive()) {
            // The group is gone: without a lifecycle it is the unit of the
            // cleanup and the escalation is dropped. With a lifecycle the
            // scope is the unit, and the hard stop of the scope is still
            // owed — the death of the group does not end it.
            if (!options.lifecycle) dropEscalation();
            void settle(result);
            return;
          }
          if (!escalated) {
            if (killTimer) {
              // The escalation is pending: the grace period is still running.
              setTimeout(poll, GROUP_POLL_MS);
              return;
            }
            // The group was never signalled: it is signalled now.
            void escalate();
          }
          if (Date.now() > cleanupDeadline) {
            void settle(result, { orphaned: true, ...extra });
            return;
          }
          setTimeout(poll, GROUP_POLL_MS);
        };
        poll();
      };
    });
  },
};

/**
 * The runner of the trusted host-side programs.
 *
 * A program that the developer starts on purpose — the login of the CLI, the
 * probes of the doctor, the orchestration of the worktrees — is not controlled
 * by an agent: it runs as the developer, with the account and the state of the
 * developer. The programs that an agent controls run through the account of
 * the agent (`defaultProcessRunner()`): the model reaches nothing else.
 */
export const hostProcessRunner: ProcessRunner = nodeProcessRunner;
