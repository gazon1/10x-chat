import { spawn } from 'node:child_process';
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_CAPTURE_BYTES,
  nodeProcessRunner,
  redactSecrets,
} from '../src/backend/process-runner.js';

/**
 * The script of a process that spawns a child which keeps running — the shape
 * of the invocation of a turn: the CLI owns the browser, so the invocation owns
 * the tree of the processes it spawns. The child writes its pid where the
 * argument of the script says, and keeps running.
 */
const HANGING_TREE_SCRIPT = `
const { spawn } = require('child_process');
const child = spawn(process.execPath, [
  '-e',
  "const { writeFileSync } = require('fs'); writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);",
  process.argv[1],
]);
setInterval(() => {}, 1000);
`;

/**
 * The script of an invocation whose leader dies on the SIGTERM of the group
 * while a descendant ignores it and closes the stdio it inherited: the leader
 * is gone, the descendant is not — the group of the invocation is still alive.
 */
const STUBBORN_TREE_SCRIPT = `
const { spawn } = require('child_process');
const child = spawn(process.execPath, [
  '-e',
  [
    "const { writeFileSync, closeSync } = require('fs');",
    "writeFileSync(process.argv[1], String(process.pid));",
    "process.on('SIGTERM', () => {});",
    "closeSync(1); closeSync(2);",
    "setInterval(() => {}, 1000);",
  ].join(' '),
  process.argv[1],
], { stdio: ['ignore', 'inherit', 'inherit'] });
setInterval(() => {}, 1000);
`;

/**
 * The script of an invocation whose leader ends on its own while a
 * descendant keeps running: the invocation is over, and the group of it is
 * not — the processes that outlive the leader are reported, not hidden.
 */
/**
 * The script of an invocation whose descendant left the group of the
 * invocation and whose leader ends on its own.
 *
 * The descendant is in the scope of the session of the launcher — the
 * group of the processes does not hold it — and the group of the
 * invocation is gone with the leader: the two units of the cleanup are
 * apart.
 */
const SCOPE_TREE_SCRIPT = `
const { spawn } = require('child_process');
// The descendant leaves the group of the invocation: it leads a session
// of its own.
const child = spawn(process.execPath, [
  '-e',
  "const { writeFileSync } = require('fs'); writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);",
  process.argv[1],
], { detached: true, stdio: 'ignore' });
child.unref();
// The leader ends on its own: the group of the invocation is gone with
// it, and the scope of the session is not.
process.exit(0);
`;

const LEFT_BEHIND_TREE_SCRIPT = `
const { spawn } = require('child_process');
const { existsSync } = require('fs');
const child = spawn(process.execPath, [
  '-e',
  "const { writeFileSync } = require('fs'); writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);",
  process.argv[1],
], { stdio: 'ignore' });
// The leader waits for the descendant to exist: the group outlives the
// leader only once the descendant is there.
const timer = setInterval(() => {
  if (!existsSync(process.argv[1])) return;
  clearInterval(timer);
  // The leader ends on its own: it does not wait for the descendant.
  child.unref();
}, 10);
`;

/**
 * A signal that was aborted before the runner could listen to it.
 *
 * The signal of the platform dispatches its event when it is aborted, and
 * this one does not: it only says that it is aborted, which is the state
 * the runner has to read again after it registered its listener.
 */
function abortedBeforeTheListener(): AbortSignal {
  let reads = 0;
  return {
    get aborted(): boolean {
      reads += 1;
      return reads > 1;
    },
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as AbortSignal;
}

/** Wait until the predicate is true — the child processes work on their own. */
async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out while waiting for the child process');
}

/** True while the process is alive — the signal 0 finds a process. */
async function isAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True when the process is gone. */
const isGone = (pid: number): Promise<boolean> => isAlive(pid).then((alive) => !alive);

/**
 * Wait until the child of the invocation wrote its pid — the child is started
 * by the script of the invocation, and the cancellation has to come after it.
 */
async function waitForPidFile(pidFile: string, timeoutMs = 10_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const pid = Number(await readFile(pidFile, 'utf8'));
      if (pid > 0) return pid;
    } catch {
      // The child has not written its pid yet.
    }
    if (Date.now() > deadline) throw new Error('Timed out while waiting for the child process');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('the secrets of a diagnostic text', () => {
  it('removes the shapes of a secret', () => {
    const text = [
      'using the key sk-abcdefghijklmnopqrstuvwxyz012345',
      'sent with the header Bearer abcdefghijklmnopqrstuvwxyz.012345',
      'the cookie=sessiontokenvalue123456789 was refused',
      'the password: hunter2hunter2 was refused',
    ].join('\n');

    const redacted = redactSecrets(text);

    expect(redacted).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
    expect(redacted).not.toContain('hunter2hunter2');
    expect(redacted).not.toContain('sessiontokenvalue123456789');
    expect(redacted).toContain('***');
  });

  it('keeps an ordinary diagnostic', () => {
    const text = 'using project "chatgpt-use" — the page took a while to load';

    expect(redactSecrets(text)).toBe(text);
  });
});

describe('the runner of the processes', () => {
  it('bounds the output of a process', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', `process.stdout.write('x'.repeat(${MAX_CAPTURE_BYTES + 1024}))`],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout.length).toBe(MAX_CAPTURE_BYTES);
    expect(result.truncated).toBe(true);
  });

  it('redacts the diagnostics of a process', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', "console.error('the token: supersecretvalue123456789 was refused')"],
      { timeoutMs: 30_000 },
    );

    expect(result.stderr).not.toContain('supersecretvalue123456789');
    expect(result.stderr).toContain('***');
  });

  it('keeps the output of a process that stays small', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', "process.stdout.write('the answer')"],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout).toBe('the answer');
    expect(result.truncated).toBeUndefined();
  });

  it('keeps the answer of a process whose diagnostics were cut', async () => {
    // The stderr is a diagnostic: a cut stderr says nothing about the answer,
    // so the answer of the process stays whole.
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        `process.stdout.write('the answer'); process.stderr.write('x'.repeat(${MAX_CAPTURE_BYTES + 1024}));`,
      ],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout).toBe('the answer');
    expect(result.truncated).toBeUndefined();
    expect(result.stderrTruncated).toBe(true);
  });

  it('bounds the output of a process in bytes, not in characters', async () => {
    // The euro sign is three bytes: the limit is a limit of memory, so it is
    // counted in bytes and the answer holds fewer characters than the limit.
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', `process.stdout.write('€'.repeat(${MAX_CAPTURE_BYTES}))`],
      { timeoutMs: 30_000 },
    );

    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(MAX_CAPTURE_BYTES);
    expect(result.stdout.length).toBeLessThan(MAX_CAPTURE_BYTES);
    expect(result.truncated).toBe(true);
    // The cut never splits a character.
    expect(result.stdout).not.toContain('�');
  });

  it('reports a cut output when the tail of the stream is an incomplete character', async () => {
    // The decoder holds the last bytes of a character until its rest arrives,
    // and the rest never arrives: the capture of the text cannot see those
    // bytes, but the process wrote them — the output was cut.
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        `process.stdout.write('x'.repeat(${MAX_CAPTURE_BYTES}), () => { process.stdout.write(Buffer.from([0xe2, 0x82])); });`,
      ],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout.length).toBe(MAX_CAPTURE_BYTES);
    expect(result.truncated).toBe(true);
    // The cut never splits a character: the half that arrived is dropped as
    // a whole, not as a replacement character.
    expect(result.stdout).not.toContain('�');
  });

  it('keeps a character that a chunk boundary split in half', async () => {
    // The kernel ends a chunk where it ends it: the two halves of the euro
    // sign arrive in two chunks, and the answer has to be the character.
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        'process.stdout.write(Buffer.from([0xe2, 0x82])); setTimeout(() => { process.stdout.write(Buffer.from([0xac])); }, 120);',
      ],
      { timeoutMs: 30_000 },
    );

    expect(result.stdout).toBe('€');
    expect(result.stdout).not.toContain('�');
  });

  it('keeps a character that the stderr split in half', async () => {
    // The smiley is three bytes (E2 98 BA): the diagnostics arrive in two
    // chunks, and the diagnostic has to be the character.
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        'process.stderr.write(Buffer.from([0xe2, 0x98])); setTimeout(() => { process.stderr.write(Buffer.from([0xba])); }, 120);',
      ],
      { timeoutMs: 30_000 },
    );

    expect(result.stderr).toBe('☺');
    expect(result.stderr).not.toContain('�');
  });

  it('kills a process that does not finish in time', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      { timeoutMs: 500 },
    );

    expect(result.timedOut).toBe(true);
  });

  it('cancels a process through the signal', async () => {
    const controller = new AbortController();
    const running = nodeProcessRunner.run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);

    const result = await running;

    expect(result.cancelled).toBe(true);
  });

  it('stops a process that was cancelled before it had spawned', async () => {
    // The event of the abort may reach the runner before the process has
    // spawned: the stop waits for the pid, and the process does not outlive
    // the run.
    const controller = new AbortController();
    const running = nodeProcessRunner.run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    controller.abort();

    const result = await running;

    expect(result.cancelled).toBe(true);
    expect(result.timedOut).toBe(false);
  });

  /**
   * Advance the clock of the test until the run has settled.
   *
   * The escalation and the polls of the cleanup are on the clock of the test,
   * and the events of the process are real: the clock is advanced until the
   * promise of the run is over.
   */
  const advanceUntilSettled = async (running: Promise<unknown>): Promise<void> => {
    let settled = false;
    const watched = running.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    for (let step = 0; step < 60 && !settled; step += 1) {
      await vi.advanceTimersByTimeAsync(500);
    }
    await watched;
  };

  it('stops a process whose timeout came before it had spawned', async () => {
    // The timer of the timeout and the event of the spawn are two queues of
    // the event loop: the event of the spawn is the next tick, and the next
    // tick is drained before the timers. A timeout that fires before that
    // drain is a timeout of a process that has no pid yet — the stop waits
    // for the process instead of being lost.
    vi.useFakeTimers();
    try {
      const running = nodeProcessRunner.run(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'],
        { timeoutMs: 30 },
      );
      // The timeout fires before the event of the spawn: the queue of the
      // next tick has not been drained yet.
      vi.advanceTimersByTime(30);
      await advanceUntilSettled(running);
      const result = await running;

      expect(result.timedOut).toBe(true);
      // The process was stopped: it did not end on its own.
      expect(result.code).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('sends one stop when the timeout and the cancellation come together', async () => {
    // The timeout and the cancellation are ONE stop: the first request wins,
    // and the second one does not send a second signal. A stop that is sent
    // twice is a second stop of the scope, and the scope of a session is
    // stopped once.
    const signals: string[] = [];
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      const running = nodeProcessRunner.run(
        process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
        {
          timeoutMs: 30,
          signal: controller.signal,
          lifecycle: {
            stop: async (invocation) => {
              signals.push(invocation.signal);
              try {
                process.kill(-invocation.pgid, invocation.signal);
              } catch {
                // The group may be gone already.
              }
            },
          },
        },
      );
      // The timeout fires, and the cancellation comes right after it: both
      // of them are before the event of the spawn.
      vi.advanceTimersByTime(30);
      controller.abort();
      await advanceUntilSettled(running);
      const result = await running;

      // The stop was not lost.
      expect(result.timedOut).toBe(true);
      expect(result.cancelled).toBe(true);
      // And it was not duplicated: one SIGTERM, and the escalation of it.
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('asks the lifecycle for the stop when the timeout came before the spawn', async () => {
    // The stop of a run with a lifecycle is the stop of the scope, and it
    // needs the pid of the invocation: a stop that is asked for before the
    // process has one waits for it.
    const stops: Array<{ pgid: number; signal: string }> = [];
    let aliveAtTheStop = false;
    vi.useFakeTimers();
    try {
      const running = nodeProcessRunner.run(
        process.execPath,
        ['-e', 'setInterval(() => {}, 1000)'],
        {
          timeoutMs: 30,
          lifecycle: {
            stop: async (invocation) => {
              stops.push({ pgid: invocation.pgid, signal: invocation.signal });
              try {
                process.kill(invocation.pgid, 0);
                aliveAtTheStop = true;
              } catch {
                // The process is gone.
              }
              try {
                process.kill(-invocation.pgid, invocation.signal);
              } catch {
                // The group may be gone already.
              }
            },
          },
        },
      );
      vi.advanceTimersByTime(30);
      await advanceUntilSettled(running);
      const result = await running;

      expect(result.timedOut).toBe(true);
      // The lifecycle was asked after the process appeared: the pid of the
      // invocation was there, and it was the pid of a live process.
      expect(stops.length).toBeGreaterThan(0);
      expect(stops[0].pgid).toBeGreaterThan(0);
      expect(aliveAtTheStop).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it('settles the run only after the stop of the invocation is over', async () => {
    // The promise of the run is the report of the run: it is written after
    // the cleanup of the invocation is over, and a report that claims a
    // confirmed cleanup while the stop is still on its way is a wrong
    // report.
    let stopOver = false;
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      {
        timeoutMs: 50,
        lifecycle: {
          stop: async (invocation) => {
            // The stop takes long: the graceful stop of a scope waits for
            // the timeout of the unit of its own.
            await new Promise((resolve) => setTimeout(resolve, 300));
            stopOver = true;
            try {
              process.kill(-invocation.pgid, invocation.signal);
            } catch {
              // The group may be gone already.
            }
          },
        },
      },
    );

    expect(stopOver).toBe(true);
    expect(result.timedOut).toBe(true);
  }, 20_000);

  it('does not lose a cancellation that came before the listener was registered', async () => {
    // The runner reads the signal before it starts the process and
    // registers its listener after that. A signal that is aborted in
    // between must not be lost: the flag of the signal is what says that
    // it is aborted, and the runner has to read it again.
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      { timeoutMs: 2_000, signal: abortedBeforeTheListener() },
    );

    expect(result.cancelled).toBe(true);
    expect(result.timedOut).toBe(false);
  });

  it('kills the subprocesses the process spawned before the timeout', async () => {
    // The invocation of a turn owns the subprocesses it spawns: the CLI of
    // ChatGPT spawns the browser of a session, and a timeout has to take the
    // whole tree down, not only the CLI itself.
    const shared = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    const sharedPid = shared.pid;
    if (!sharedPid) throw new Error('The sibling process was not started.');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-process-'));
    const pidFile = path.join(dir, 'child.pid');
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', HANGING_TREE_SCRIPT, pidFile],
      {
        timeoutMs: 1_000,
      },
    );

    expect(result.timedOut).toBe(true);
    const childPid = Number(await readFile(pidFile, 'utf8'));
    expect(childPid).toBeGreaterThan(0);
    await waitFor(() => isGone(childPid));
    // The cleanup took the tree of this invocation: no orphan is left behind,
    // and the browser of another session — not in the group of this
    // invocation — is left alone.
    expect(await isAlive(sharedPid)).toBe(true);
    shared.kill('SIGKILL');
    await new Promise((resolve) => shared.once('exit', () => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  it('cancels the subprocesses the process spawned through the signal', async () => {
    const controller = new AbortController();
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-process-'));
    const pidFile = path.join(dir, 'child.pid');
    const running = nodeProcessRunner.run(process.execPath, ['-e', HANGING_TREE_SCRIPT, pidFile], {
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    const childPid = await waitForPidFile(pidFile);
    setTimeout(() => controller.abort(), 250);

    const result = await running;

    expect(result.cancelled).toBe(true);
    expect(childPid).toBeGreaterThan(0);
    await waitFor(() => isGone(childPid));
    await rm(dir, { recursive: true, force: true });
  });

  it('kills a descendant that ignores SIGTERM after the leader is gone', async () => {
    // The leader of the invocation may die on the first signal while a
    // descendant of the group ignores it: the escalation follows the group,
    // so the descendant goes down with the invocation instead of outliving
    // it.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-process-'));
    const pidFile = path.join(dir, 'child.pid');
    let settled = false;
    const pending = nodeProcessRunner
      .run(process.execPath, ['-e', STUBBORN_TREE_SCRIPT, pidFile], {
        timeoutMs: 1_000,
      })
      .then((result) => {
        settled = true;
        return result;
      });
    const childPid = await waitForPidFile(pidFile);
    expect(childPid).toBeGreaterThan(0);
    // The descendant ignored the SIGTERM of the group: it is still there when
    // the leader is gone, and the run is not over while it runs — the caller
    // must not start another invocation next to a live subprocess of this one.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(settled).toBe(false);
    expect(await isAlive(childPid)).toBe(true);

    const result = await pending;

    expect(result.timedOut).toBe(true);
    // The group is gone: the cleanup is confirmed, not only signalled.
    expect(result.orphaned).toBeUndefined();
    expect(await isAlive(childPid)).toBe(false);
    await rm(dir, { recursive: true, force: true });
  }, 15_000);

  it('closes the stdin of the process after the input', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      [
        '-e',
        "process.stdin.on('data', (chunk) => process.stdout.write(chunk.toString().toUpperCase())); process.stdin.on('end', () => process.stdout.write('!'));",
      ],
      { input: 'hello', timeoutMs: 30_000 },
    );

    expect(result.stdout).toBe('HELLO!');
  });
});

describe('the stop of the invocation', () => {
  it('awaits the stop of the invocation before it reports the run', async () => {
    // The account that owns the processes is the one that may stop them: the
    // runner hands the stop over and waits for the answer of the account.
    let stopped = false;
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      {
        timeoutMs: 100,
        lifecycle: {
          stop: async (invocation) => {
            await new Promise((resolve) => setTimeout(resolve, 200));
            // The account owns the group: it is the one that stops it.
            try {
              process.kill(-invocation.pgid, 'SIGKILL');
            } catch {
              // The group may be gone already.
            }
            stopped = true;
          },
        },
      },
    );

    // The report is written only after the stop is over: a report that
    // claims a confirmed cleanup while the stop is on its way is wrong.
    expect(stopped).toBe(true);
    expect(result.timedOut).toBe(true);
  });

  it('reports the failure of the stop instead of losing it', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      {
        timeoutMs: 100,
        lifecycle: {
          stop: async (invocation) => {
            // The account stops the group and reports the failure of it.
            try {
              process.kill(-invocation.pgid, 'SIGKILL');
            } catch {
              // The group may be gone already.
            }
            throw new Error('the scope did not stop');
          },
        },
      },
    );

    expect(result.cleanupError).toContain('the scope did not stop');
  });

  it('escalates to the SIGKILL when the SIGTERM is ignored', async () => {
    // A process that ignores the SIGTERM is the reason the escalation
    // exists: the second signal is a stop of its own, not a repetition.
    const signals: string[] = [];
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
      {
        // The child needs the time to start and to install its handler: a
        // SIGTERM that arrives before the handler is there kills it, and the
        // escalation would have nothing to escalate.
        timeoutMs: 1_000,
        lifecycle: {
          stop: async (invocation) => {
            signals.push(invocation.signal);
            try {
              process.kill(-invocation.pgid, invocation.signal);
            } catch {
              // The group may be gone already.
            }
          },
        },
      },
    );

    expect(signals[0]).toBe('SIGTERM');
    // The process ignores the first one: the escalation reaches it.
    expect(signals).toContain('SIGKILL');
    expect(result.timedOut).toBe(true);
    expect(result.orphaned).toBeUndefined();
  }, 20_000);

  it('escalates while the first stop is still on its way', async () => {
    // The stop of an account may take long — the graceful stop of a scope
    // waits for the unit's own timeout — and the escalation must not wait
    // for it: a program that ignores the first signal does not keep the
    // run pending.
    const signals: string[] = [];
    let firstStopEnded = false;
    let escalatedWhilePending = false;
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
      {
        timeoutMs: 100,
        lifecycle: {
          stop: async (invocation) => {
            signals.push(invocation.signal);
            if (invocation.signal === 'SIGTERM') {
              // The first stop is slow: it waits for the account.
              await new Promise((resolve) => setTimeout(resolve, 4_000));
              firstStopEnded = true;
              return;
            }
            escalatedWhilePending = !firstStopEnded;
            try {
              process.kill(-invocation.pgid, 'SIGKILL');
            } catch {
              // The group may be gone already.
            }
          },
        },
      },
    );

    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    // The escalation happened while the first stop was still on its way.
    expect(escalatedWhilePending).toBe(true);
    expect(result.timedOut).toBe(true);
    expect(result.orphaned).toBeUndefined();
  }, 20_000);

  it('stops the group that outlives the leader that ended on its own', async () => {
    // The invocation ends on its own and leaves a descendant behind: a
    // descendant of an agent-controlled program that keeps running after the
    // program is gone is a process nobody asked for, so the run stops it.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-process-'));
    const pidFile = path.join(dir, 'child.pid');
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', LEFT_BEHIND_TREE_SCRIPT, pidFile],
      { timeoutMs: 30_000 },
    );

    // The run ended on its own: it is not a run that was killed.
    expect(result.timedOut).toBe(false);
    expect(result.cancelled).toBeUndefined();
    // The group came down: nothing was left behind and nothing was orphaned.
    expect(result.orphaned).toBeUndefined();
    expect(result.leftBehind).toBeUndefined();
    const childPid = await waitForPidFile(pidFile);
    await waitFor(() => isGone(childPid));
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('reports the group it was told to keep', async () => {
    // The exception is named: a run of a CLI that owns a session of its own
    // says so, and the group of that run is left to the CLI - but the run
    // says that it left it, instead of claiming a cleanup it did not do.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-process-'));
    const pidFile = path.join(dir, 'child.pid');
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', LEFT_BEHIND_TREE_SCRIPT, pidFile],
      { timeoutMs: 30_000, keepGroup: true },
    );

    expect(result.leftBehind).toBe(true);
    // The run ended on its own: it is not a run that was killed.
    expect(result.timedOut).toBe(false);
    expect(result.cancelled).toBeUndefined();
    // A group that outlives its leader is not an orphan of a cleanup that
    // did not happen: the two are told apart.
    expect(result.orphaned).toBeUndefined();
    const childPid = await waitForPidFile(pidFile);
    expect(await isAlive(childPid)).toBe(true);
    process.kill(childPid, 'SIGKILL');
    await waitFor(() => isGone(childPid));
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('keeps the escalation of the stop when the group is gone and a scope owns the run', async () => {
    // The group of the invocation and the scope of the session are two
    // different units of the cleanup. The group died with its leader and
    // the scope is still there — a descendant that left the group is in
    // it — so the death of the group must not cancel the escalation, and
    // the report of the run must wait for the hard stop of the scope.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-process-'));
    const pidFile = path.join(dir, 'child.pid');
    const signals: string[] = [];
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', SCOPE_TREE_SCRIPT, pidFile],
      {
        timeoutMs: 30_000,
        lifecycle: {
          stop: async (invocation) => {
            signals.push(invocation.signal);
          },
        },
      },
    );

    // The scope was asked to stop, and the hard stop followed it: the
    // death of the group did not cancel the escalation.
    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(result.cleanupError).toBeUndefined();
    // The descendant is in the scope, not in the group: the runner of the
    // host cannot end it, and the test does it itself.
    const childPid = await waitForPidFile(pidFile);
    process.kill(childPid, 'SIGKILL');
    await waitFor(() => isGone(childPid));
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('does not wait for the escalation when the group of the run is gone', async () => {
    // Without a lifecycle the group IS the unit of the cleanup: a group
    // that is gone is a cleanup that is done, and the run does not wait
    // for the grace period of an escalation that is not owed.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-process-'));
    const pidFile = path.join(dir, 'child.pid');
    const started = Date.now();
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', LEFT_BEHIND_TREE_SCRIPT, pidFile],
      { timeoutMs: 30_000 },
    );
    const elapsed = Date.now() - started;

    expect(result.timedOut).toBe(false);
    expect(result.orphaned).toBeUndefined();
    // The grace period is two seconds: a run that waited for it would
    // take longer than that.
    expect(elapsed).toBeLessThan(1_800);
    const childPid = await waitForPidFile(pidFile);
    await waitFor(() => isGone(childPid));
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('kills a process that ignores the SIGTERM when no account owns it', async () => {
    const result = await nodeProcessRunner.run(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
      { timeoutMs: 1_000 },
    );

    // The group is gone: the escalation really killed the process.
    expect(result.timedOut).toBe(true);
    expect(result.orphaned).toBeUndefined();
  }, 20_000);
});

describe('the program of a descriptor', () => {
  it('starts the file the descriptor holds, not the file at the path', async () => {
    // The program of the CLI is bound to the file that was inspected: the
    // child inherits the descriptor and starts the file it holds, so a
    // program that is replaced at its path in the meantime does not replace
    // the program of the run.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fd-'));
    const file = path.join(dir, 'program.sh');
    await writeFile(file, '#!/bin/sh\necho first\n', { mode: 0o755 });
    const handle = await open(file, 'r');
    try {
      // The path is taken by another file: a new inode behind the same name.
      const other = path.join(dir, 'other.sh');
      await writeFile(other, '#!/bin/sh\necho second\n', { mode: 0o755 });
      await rename(other, file);

      const result = await nodeProcessRunner.run(file, [], { execFd: handle.fd });

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe('first');
    } finally {
      await handle.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('starts the program at its path when no descriptor is given', async () => {
    // The same program without a descriptor: the path decides which file
    // runs, and the file at the path is the one that was replaced.
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-fd-'));
    const file = path.join(dir, 'program.sh');
    await writeFile(file, '#!/bin/sh\necho first\n', { mode: 0o755 });
    const other = path.join(dir, 'other.sh');
    await writeFile(other, '#!/bin/sh\necho second\n', { mode: 0o755 });
    await rename(other, file);

    const result = await nodeProcessRunner.run(file, []);

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe('second');
    await rm(dir, { recursive: true, force: true });
  });
});
