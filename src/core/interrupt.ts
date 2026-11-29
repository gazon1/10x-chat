/**
 * The interrupt of the process.
 *
 * A request of the backend installs a handler while it runs: the handler
 * cancels the request of the external CLI. The command line asks the handler
 * to run before it leaves — a process that exits without the cancel leaves
 * the request of the external CLI running, and it holds the account of
 * ChatGPT against every other run.
 *
 * The handler is explicit on purpose. Node calls the listeners of a signal in
 * the order they were registered, and the listener of the command line is
 * registered first: a listener that leaves the process there would cancel
 * nothing.
 */

import { CHATGPT_CANCEL_TIMEOUT_MS } from '../backend/chatgpt-use.js';

/**
 * The time the cancel of the backend may take before the process leaves.
 *
 * The grace must be longer than the bound of the cancel of the backend
 * (`CHATGPT_CANCEL_TIMEOUT_MS`): a process that leaves while the cancel is
 * still on its way kills the cancel with it, and the request of the external
 * CLI keeps the account of ChatGPT against every other run. The grace is
 * twice that bound — the cancel itself, and the run that has to settle after
 * it.
 */
const CANCEL_GRACE_MS = CHATGPT_CANCEL_TIMEOUT_MS * 2;

/** The exit code of a signal. */
const EXIT_CODES: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

type InterruptHandler = () => Promise<void>;

let handler: InterruptHandler | undefined;
let signal: string | undefined;

/**
 * The exit code of the signal that interrupted the process.
 *
 * The command line leaves with the code of the signal — a Ctrl+C is 130 and a
 * SIGTERM is 143. A command that leaves on its own after an interrupt uses
 * the same code, so the caller reads one answer and not two.
 */
export function interruptExitCode(): number | undefined {
  return signal ? EXIT_CODES[signal] : undefined;
}

/**
 * Installs the handler of the request that is running and returns the way to
 * take it away again — the owner of a handler removes it, and never another
 * one.
 */
export function setInterruptHandler(fn: InterruptHandler): () => void {
  handler = fn;
  return () => {
    if (handler === fn) handler = undefined;
  };
}

/** True while a request that can be cancelled is running. */
export function hasInterruptHandler(): boolean {
  return handler !== undefined;
}

/**
 * Runs the handler of the request that is running and waits for it — but never
 * longer than the grace period: an interrupt must always end the process, and
 * a backend that does not answer its cancel must not hold it.
 *
 * The grace is the bound of the cancel of the backend plus the time the run
 * needs to settle: a cancel that may take 30 s must not be cut off after 5 s.
 */
export async function runInterruptHandler(graceMs: number = CANCEL_GRACE_MS): Promise<boolean> {
  const fn = handler;
  if (!fn) return false;
  await Promise.race([
    fn().catch(() => undefined),
    new Promise<void>((resolve) => {
      setTimeout(resolve, graceMs);
    }),
  ]);
  return true;
}

/**
 * Installs the handlers of the signals: the process leaves with the code of
 * the signal, but only after the backend had the chance to cancel a request
 * that is running.
 */
export function installInterruptHandlers(): void {
  for (const [name, code] of Object.entries(EXIT_CODES)) {
    process.on(name, () => {
      signal = name;
      void runInterruptHandler().finally(() => {
        process.exit(code);
      });
    });
  }
}
