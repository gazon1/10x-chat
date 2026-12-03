/**
 * The commands the CLI imports on demand, and the one an argument list names.
 *
 * The review command is the whole review pipeline — the catalog, the schema
 * library, the JSON Schema of every stage — and the entry point used to import
 * it before it knew which command was asked for. The names live here, in a
 * module with no side effects, so that the decision is a value a test can
 * check and the entry point stays the only place that registers a command.
 */

/** A command of the CLI that is imported when it is the one that runs. */
export interface DeferredCommand {
  /** The name of the command on the command line. */
  readonly name: string;
  /** The one line the help of the CLI prints for it. */
  readonly summary: string;
  /** Load the command. */
  readonly load: () => Promise<unknown>;
}

/**
 * The names of the deferred commands, and the factory of each one.
 *
 * The lookup holds the keys of this table alone: a name the table does not
 * declare is no command of the CLI, and a property an object inherits
 * (`toString`, `constructor`) is not a key.
 */
export function deferredCommandOf(argv: ReadonlyArray<string>): string | undefined {
  // After the built-in `help` the command is the second argument:
  // `help <command>` asks for the help of the command it names, and a
  // placeholder would print a usage line without its options.
  const [first, second] = argv;
  const name = first === 'help' ? second : first;
  return name !== undefined && Object.hasOwn(DEFERRED_SUMMARIES, name) ? name : undefined;
}

/** The summary the help of the CLI prints for a deferred command. */
export const DEFERRED_SUMMARIES: Readonly<Record<string, string>> = Object.freeze({
  review: 'Review a change: the reviewers, the verification and the report',
  workflow: 'Run the development workflow of a GitHub Issue',
  knowledge: 'Ask a question over the user notebooks',
  skill: 'Manage the skills of the repository',
});
