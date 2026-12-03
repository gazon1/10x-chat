import { describe, expect, it } from 'vitest';
import { deferredCommandOf } from '../src/cli/deferred.js';
import { runCli } from './e2e/helpers.js';

describe('the entry point of the CLI', () => {
  it('names the deferred command of an argument list', async () => {
    // The command named on the command line is the one imported — and after
    // the built-in `help` it is the second argument, because `help <command>`
    // asks for the help of the command it names.
    expect(deferredCommandOf(['review', '--pr', '42'])).toBe('review');
    expect(deferredCommandOf(['help', 'review'])).toBe('review');
    expect(deferredCommandOf(['--version'])).toBeUndefined();
    expect(deferredCommandOf([])).toBeUndefined();
    // A property an object inherits is not a command of the CLI.
    expect(deferredCommandOf(['toString'])).toBeUndefined();
    expect(deferredCommandOf(['constructor'])).toBeUndefined();
    expect(deferredCommandOf(['help', 'toString'])).toBeUndefined();
  });

  it('keeps the help of a deferred command whole', async () => {
    // A placeholder prints a usage line and nothing else: the options of a
    // command are the command, so `help <command>` loads it.
    const direct = await runCli(['review', '--help']);
    const throughHelp = await runCli(['help', 'review']);
    expect(throughHelp.code).toBe(0);
    expect(throughHelp.output).toContain('--pr <number>');
    expect(throughHelp.output).toContain('Run a review pipeline');
    // The same help, however it was asked for.
    expect(throughHelp.output).toContain('review [options] [command]');
    expect(direct.output).toContain('review [options] [command]');
  });

  it('lists every command in the help of the CLI', async () => {
    // The commands that are not loaded are still named: the help of the CLI
    // is not the work of the pipeline.
    const result = await runCli(['--help']);
    expect(result.code).toBe(0);
    for (const name of ['review', 'workflow', 'knowledge', 'skill']) {
      expect(result.output, name).toContain(name);
    }
  });
});
