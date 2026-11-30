import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHATGPT_CANCEL_TIMEOUT_MS } from '../src/backend/chatgpt-use.js';
import {
  hasInterruptHandler,
  installInterruptHandlers,
  interruptExitCode,
  runInterruptHandler,
  setInterruptHandler,
} from '../src/core/interrupt.js';

const listenersOf = (signal: string): NodeJS.SignalsListener[] =>
  process.listeners(signal) as NodeJS.SignalsListener[];

/** The disposers of the handlers the tests installed. */
const disposers: (() => void)[] = [];

const install = (fn: () => Promise<void>): void => {
  disposers.push(setInterruptHandler(fn));
};

afterEach(() => {
  while (disposers.length > 0) disposers.pop()?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the interrupt of the process', () => {
  it('runs the handler of the request that is running', async () => {
    const calls: string[] = [];
    install(async () => {
      calls.push('cancel');
    });

    expect(hasInterruptHandler()).toBe(true);
    expect(await runInterruptHandler()).toBe(true);
    expect(calls).toEqual(['cancel']);
  });

  it('waits for the handler before it returns', async () => {
    // The command line leaves the process when the handler is done: a cancel
    // that is still on its way would die with the process.
    const order: string[] = [];
    install(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('cancel');
    });

    await runInterruptHandler();
    order.push('exit');

    expect(order).toEqual(['cancel', 'exit']);
  });

  it('leaves the process at once when no request is running', async () => {
    expect(hasInterruptHandler()).toBe(false);
    expect(await runInterruptHandler()).toBe(false);
  });

  it('does not let a handler that fails turn the interrupt into a crash', async () => {
    install(async () => {
      throw new Error('the cancel did not reach the backend');
    });

    expect(await runInterruptHandler()).toBe(true);
  });

  it('does not hold the process when the handler never answers', async () => {
    // An interrupt must always end the process: a backend that does not
    // answer its cancel must not hold it.
    install(() => new Promise<void>(() => {}));

    const started = Date.now();
    expect(await runInterruptHandler(20)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('waits for a cancel that takes as long as the backend allows', async () => {
    // The cancel of the backend is bounded at 30 s: an interrupt that leaves
    // the process before that kills the cancel with it, and the request of the
    // external CLI keeps the account of ChatGPT against every other run.
    vi.useFakeTimers();
    const order: string[] = [];
    install(async () => {
      await new Promise((resolve) => setTimeout(resolve, CHATGPT_CANCEL_TIMEOUT_MS + 1_000));
      order.push('cancel');
    });

    const settled = runInterruptHandler();
    await vi.advanceTimersByTimeAsync(CHATGPT_CANCEL_TIMEOUT_MS + 2_000);
    await settled;

    expect(order).toEqual(['cancel']);
  });

  it('cancels the request of the backend before the process leaves', async () => {
    // The order of the listeners of a signal is the order of their
    // registration: the handler of the command line is registered first, so it
    // must not leave the process before the cancel of the backend.
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const order: string[] = [];
    install(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push('cancel');
    });

    const before = listenersOf('SIGINT');
    installInterruptHandlers();
    try {
      process.emit('SIGINT');
      await new Promise((resolve) => setTimeout(resolve, 60));
    } finally {
      for (const listener of listenersOf('SIGINT')) {
        if (!before.includes(listener)) process.removeListener('SIGINT', listener);
      }
    }

    expect(order).toEqual(['cancel']);
    expect(exit).toHaveBeenCalledWith(130);
  });

  it('leaves the process with the code of the signal', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const before = listenersOf('SIGTERM');
    installInterruptHandlers();
    try {
      process.emit('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      for (const listener of listenersOf('SIGTERM')) {
        if (!before.includes(listener)) process.removeListener('SIGTERM', listener);
      }
    }

    expect(exit).toHaveBeenCalledWith(143);
  });

  it('names the code of the signal that interrupted the process', async () => {
    // A command that leaves on its own after an interrupt uses the same code:
    // the caller reads one answer and not two.
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const before = listenersOf('SIGINT');
    installInterruptHandlers();
    try {
      process.emit('SIGINT');
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      for (const listener of listenersOf('SIGINT')) {
        if (!before.includes(listener)) process.removeListener('SIGINT', listener);
      }
    }

    expect(interruptExitCode()).toBe(130);
  });
});
