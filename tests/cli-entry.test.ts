import { describe, expect, it } from 'vitest';
import { DEFERRED_COMMANDS, deferredCommandNamed, deferredCommandOf } from '../src/cli/deferred.js';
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

  it('keeps one registry of the name, the summary and the loader of a command', () => {
    // The three things a deferred command needs live in one entry. They were
    // two tables, and a command added to one of them and not the other was a
    // command the help never named or a name the entry point could not load.
    const names = DEFERRED_COMMANDS.map((command) => command.name);
    expect(new Set(names).size).toBe(names.length);
    for (const command of DEFERRED_COMMANDS) {
      expect(command.summary, command.name).not.toBe('');
      expect(typeof command.load, command.name).toBe('function');
      // The name a caller asks for is the one the registry holds, and the
      // loader it gets is the entry of that name.
      expect(deferredCommandOf([command.name])).toBe(command.name);
      expect(deferredCommandOf(['help', command.name])).toBe(command.name);
      expect(deferredCommandNamed(command.name)).toBe(command);
    }
    expect(deferredCommandNamed('toString')).toBeUndefined();
    expect(DEFERRED_COMMANDS.length).toBeGreaterThan(0);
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
