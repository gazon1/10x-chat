import { describe, expect, it } from 'vitest';
import {
  hardStopIn,
  killSession,
  sessionIdIn,
  stateOfSession,
  stopSession,
} from '../src/backend/launcher-client.js';
import type { ProcessResult, ProcessRunner } from '../src/backend/process-runner.js';

/** The program of the launcher — the path is only used for its directory. */
const PROGRAM = '/usr/local/bin/agent-account';

/** The id of a session. */
const SESSION = '0123456789abcdef'.repeat(2);

/** A result of a runner, with the fields of a run. */
function result(overrides: Partial<ProcessResult> = {}): ProcessResult {
  return { code: 0, stdout: '', stderr: '', timedOut: false, ...overrides };
}

/**
 * A runner that answers with the answers of the map.
 *
 * The key is the verb of the launcher: `session` asks the state of a scope,
 * `session --stop` stops it, `session --kill` kills it. An answer that is an
 * error is a run that could not be started at all.
 */
function runnerOf(answers: Record<string, ProcessResult | Error>): ProcessRunner {
  return {
    run: async (_command, args) => {
      const key = args.includes('--kill') ? 'kill' : args.includes('--stop') ? 'stop' : 'state';
      const answer = answers[key];
      if (answer === undefined) throw new Error('the launcher was not asked that');
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

describe('the state of a session', () => {
  it('reads the word of the launcher', async () => {
    // The launcher answers with one word: the state of the scope.
    const runner = runnerOf({ state: result({ stdout: 'stopped\n' }) });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('stopped');
  });

  it('reads a scope that is still there as running', async () => {
    const runner = runnerOf({ state: result({ stdout: 'running\n' }) });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('running');
  });

  it('confirms nothing when the launcher failed', async () => {
    // The word is in the answer, but the answer is a failure: the launcher
    // did not report the state of the scope.
    const runner = runnerOf({ state: result({ stdout: 'stopped', code: 1 }) });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('confirms nothing when the launcher did not answer in time', async () => {
    // The launcher hung after it wrote the word: the word is not a state.
    const runner = runnerOf({ state: result({ stdout: 'stopped', timedOut: true }) });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('confirms nothing when the answer was cancelled', async () => {
    const runner = runnerOf({ state: result({ stdout: 'stopped', cancelled: true }) });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('confirms nothing when the answer was cut off', async () => {
    const runner = runnerOf({ state: result({ stdout: 'stopped', truncated: true }) });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('confirms nothing when the launcher left a process behind', async () => {
    const runner = runnerOf({ state: result({ stdout: 'stopped', orphaned: true }) });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('confirms nothing when the cleanup of the launcher failed', async () => {
    const runner = runnerOf({ state: result({ stdout: 'stopped', cleanupError: 'boom' }) });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('confirms nothing when the launcher could not be started', async () => {
    // The manager of the account could not be asked: nothing is confirmed.
    const runner = runnerOf({ state: new Error('ENOENT') });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('confirms nothing when the answer is not the word of the launcher', async () => {
    // The word is exact: a text that holds it is not the state of a scope.
    const runner = runnerOf({ state: result({ stdout: 'stopped\nsomething else\n' }) });

    expect(await stateOfSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });
});

describe('the stop of a session', () => {
  it('reports the state of the scope after the stop', async () => {
    const runner = runnerOf({
      stop: result({ code: 0 }),
      state: result({ stdout: 'stopped' }),
    });

    expect(await stopSession(runner, PROGRAM, SESSION)).toBe('stopped');
  });

  it('trusts the state of the scope and not the exit code of the stop', async () => {
    // The launcher exits 3 when the scope is not stopped: that is a verdict,
    // not an answer. The state that is asked afterwards is the evidence.
    const runner = runnerOf({
      stop: result({ code: 3 }),
      state: result({ stdout: 'stopped' }),
    });

    expect(await stopSession(runner, PROGRAM, SESSION)).toBe('stopped');
  });

  it('confirms nothing when the stop did not end', async () => {
    // The launcher may still be stopping the scope: the state asked now
    // would be the state of a stop in flight.
    const runner = runnerOf({
      stop: result({ timedOut: true }),
      state: result({ stdout: 'stopped' }),
    });

    expect(await stopSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('confirms nothing when the launcher could not be started', async () => {
    const runner = runnerOf({ stop: new Error('ENOENT') });

    expect(await stopSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('reports a scope that is still running', async () => {
    // The scope did not stop: the run says so, and it is not a cleanup.
    const runner = runnerOf({
      stop: result({ code: 3 }),
      state: result({ stdout: 'running' }),
    });

    expect(await stopSession(runner, PROGRAM, SESSION)).toBe('running');
  });
});

describe('the hard stop of a scope', () => {
  it('sees the flag of the launcher', () => {
    // The launcher advertises the hard stop of a scope in its own help:
    // that help is the contract the launcher offers.
    expect(hardStopIn('Usage: agent-account session <id> [--stop] [--kill]')).toBe(true);
  });

  it('sees nothing in a launcher that offers no hard stop', () => {
    expect(hardStopIn('Usage: agent-account session <id> [--stop]')).toBe(false);
  });

  it('sees nothing in a word that only looks like the flag', () => {
    // The flag is a flag: a longer word that holds it is not the flag.
    expect(hardStopIn('agent-account session <id> [--killall]')).toBe(false);
  });

  it('sees nothing in a text that only names the killing', () => {
    expect(hardStopIn('kills the scope of the session')).toBe(false);
  });
});

describe('the kill of a session', () => {
  it('asks the launcher to kill the scope', async () => {
    const asked: string[][] = [];
    const runner: ProcessRunner = {
      run: async (_command, args) => {
        asked.push(args);
        if (args.includes('--kill')) return result({ code: 0 });
        return result({ stdout: 'stopped' });
      },
    };

    expect(await killSession(runner, PROGRAM, SESSION)).toBe('stopped');
    expect(asked[0]).toEqual(['session', SESSION, '--kill']);
  });

  it('trusts the state of the scope and not the exit code of the kill', async () => {
    // The launcher exits 3 when the scope is not stopped: that is a verdict,
    // not an answer. The state that is asked afterwards is the evidence.
    const runner = runnerOf({
      kill: result({ code: 3 }),
      state: result({ stdout: 'stopped' }),
    });

    expect(await killSession(runner, PROGRAM, SESSION)).toBe('stopped');
  });

  it('confirms nothing when the kill did not end', async () => {
    // The launcher may still be killing the scope: the state asked now
    // would be the state of a kill in flight.
    const runner = runnerOf({
      kill: result({ timedOut: true }),
      state: result({ stdout: 'stopped' }),
    });

    expect(await killSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('confirms nothing when the launcher could not be started', async () => {
    const runner = runnerOf({ kill: new Error('ENOENT') });

    expect(await killSession(runner, PROGRAM, SESSION)).toBe('unknown');
  });

  it('reports a scope that is still running', async () => {
    const runner = runnerOf({
      kill: result({ code: 0 }),
      state: result({ stdout: 'running' }),
    });

    expect(await killSession(runner, PROGRAM, SESSION)).toBe('running');
  });
});

describe('the id of a session', () => {
  it('takes the id of a line of the launcher', () => {
    // The id is the handle of the lifecycle, and the format is strict:
    // 32 lowercase hex characters on a line of their own.
    expect(sessionIdIn(`agent-account: session: ${SESSION}`)).toBe(SESSION);
  });

  it('refuses a line of another shape', () => {
    // The text protocol is fragile, so the parser is strict: a line that
    // is not exactly the line of the launcher carries no id. A line that
    // merely looks like it does is data, and the id of the run is not
    // taken from it.
    expect(sessionIdIn(`agent-account: session: ${SESSION.slice(0, 31)}`)).toBeUndefined();
    expect(sessionIdIn(`agent-account: session: ${SESSION}f`)).toBeUndefined();
    expect(sessionIdIn(`agent-account: session: ${SESSION.toUpperCase()}`)).toBeUndefined();
    expect(sessionIdIn(`agent-account: session: ${'z'.repeat(32)}`)).toBeUndefined();
    expect(sessionIdIn(`agent-account: session: ${SESSION} and more`)).toBeUndefined();
    expect(sessionIdIn(`agent-account: sessions: ${SESSION}`)).toBeUndefined();
    expect(sessionIdIn('')).toBeUndefined();
  });
});
