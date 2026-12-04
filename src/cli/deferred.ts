/**
 * The commands the CLI imports on demand, and the one an argument list names.
 *
 * The review command is the whole review pipeline — the catalog, the schema
 * library, the JSON Schema of every stage — and the entry point used to import
 * it before it knew which command was asked for. The commands live here, in a
 * module with no side effects, so that the decision is a value a test can
 * check and the entry point stays the only place that registers a command.
 *
 * One registry holds the three things a deferred command needs — its name, the
 * summary the help prints and the module that implements it. They used to be
 * two tables, and a command added to one and not the other was either a command
 * the help never named or a name the entry point could not load; there is no
 * way to say one of the three and not the others now.
 */

import type { Command } from 'commander';

/** A command of the CLI that is imported when it is the one that runs. */
export interface DeferredCommand {
  /** The name of the command on the command line. */
  readonly name: string;
  /** The one line the help of the CLI prints for it. */
  readonly summary: string;
  /** Load the command. */
  readonly load: () => Promise<Command>;
}

/**
 * The commands of the CLI that are imported on demand.
 *
 * The `load` of every entry is a dynamic import of the module that owns the
 * command: the module is read when the command runs, and a run that never
 * touches one of these commands never pays for it.
 */
export const DEFERRED_COMMANDS: readonly DeferredCommand[] = Object.freeze([
  {
    name: 'review',
    summary: 'Review a change: the reviewers, the verification and the report',
    load: async () => (await import('./review.js')).createReviewCommand(),
  },
  {
    name: 'workflow',
    summary: 'Run the development workflow of a GitHub Issue',
    load: async () => (await import('./workflow.js')).createWorkflowCommand(),
  },
  {
    name: 'knowledge',
    summary: 'Ask a question over the user notebooks',
    load: async () => (await import('./knowledge.js')).createKnowledgeCommand(),
  },
  {
    name: 'skill',
    summary: 'Manage the skills of the repository',
    load: async () => (await import('./skill.js')).createSkillCommand(),
  },
]);

/**
 * The name of the deferred command an argument list asks for.
 *
 * The lookup holds the names of the registry alone: a name the registry does
 * not declare is no command of the CLI, and a property an object inherits
 * (`toString`, `constructor`) is not a name.
 */
export function deferredCommandOf(argv: ReadonlyArray<string>): string | undefined {
  // After the built-in `help` the command is the second argument:
  // `help <command>` asks for the help of the command it names, and a
  // placeholder would print a usage line without its options.
  const [first, second] = argv;
  const name = first === 'help' ? second : first;
  return name !== undefined && deferredCommandNamed(name) !== undefined ? name : undefined;
}

/**
 * The deferred command of a name — or nothing.
 *
 * A name is matched as a key of the registry and not as a key of an object:
 * `toString` is a name nobody declared, and it is not a command.
 */
export function deferredCommandNamed(name: string): DeferredCommand | undefined {
  return DEFERRED_COMMANDS.find((command) => command.name === name);
}
