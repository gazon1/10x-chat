/**
 * The catalog commands of the review — `review profiles` and `review prompts`.
 *
 * They are read-only: they list what the catalog knows, they show one
 * definition, and they check every definition of it. None of them starts a
 * browser, asks a model anything or writes a file — a user wants to know
 * whether their YAML is understood before an expensive review starts, not
 * after it.
 *
 * The exceptions are the commands of the lifecycle — `review init` and the
 * `reset` of a definition — and they touch nothing but the files of the home
 * of the application.
 */

import chalk from 'chalk';
import { Command } from 'commander';
import {
  inspectReviewCatalog,
  layerLabel,
  type ReviewCatalog,
  type ReviewCatalogError,
  type ReviewCatalogInspection,
  type ReviewCatalogLayer,
  type ReviewDefinitionKind,
} from '../pipeline/catalog.js';
import {
  materializeBuiltinDefinitions,
  resetBuiltinDefinition,
  resetBuiltinDefinitions,
} from '../pipeline/materialize.js';
import { gateOf } from '../pipeline/profiles.js';
import { omittedStepIds, resolveReviewProfile } from '../pipeline/stages.js';

/** Where a definition came from — the packaged one, the one of the user or the one of the repository. */
function sourceOf(layer: ReviewCatalogLayer): string {
  return layerLabel(layer);
}

/**
 * The option that lets the definitions of the repository into the catalog.
 *
 * The layer of a repository is the data of a repository nobody has vouched
 * for: a review does not read it unless the user says so, and even then it
 * only adds definitions — it never replaces one.
 */
const PROJECT_CONFIG_OPTION = [
  '--project-config',
  'Also read the definitions of the repository (.agents) — they may add profiles and prompts, never replace the trusted ones',
] as const;

/**
 * Say what the layer of the repository did — when it was read.
 *
 * A listing that shows the definitions of a repository says where they came
 * from and what they were not allowed to replace: the reader of the list must
 * know which definitions a review may use.
 */
function describeProjectLayer(catalog: ReviewCatalog): string[] {
  const project = catalog.project;
  if (!project) return [];
  const lines = [`The definitions of the repository are included (${project.root}).`];
  // The additions are named per kind: a profile and a prompt live in two
  // namespaces, and a repository may add both of the same id.
  const profiles = project.added.filter((addition) => addition.kind === 'profiles');
  const prompts = project.added.filter((addition) => addition.kind === 'prompts');
  if (profiles.length > 0) {
    lines.push(`They added profiles: ${profiles.map((addition) => addition.id).join(', ')}.`);
  }
  if (prompts.length > 0) {
    lines.push(`They added prompts: ${prompts.map((addition) => addition.id).join(', ')}.`);
  }
  if (project.refused.length > 0) {
    lines.push(
      `They were not allowed to add: ${project.refused
        .map((refusal) => `${refusal.id} (${refusal.kind}) — ${refusal.reason}`)
        .join('; ')}.`,
    );
  }
  return lines;
}

/** The padding of a column — the widest cell of it, plus two spaces. */
function column(rows: string[][], index: number): number {
  return Math.max(...rows.map((row) => (row[index] ?? '').length)) + 2;
}

/** The rows of a table, aligned. */
function table(rows: string[][]): string[] {
  if (rows.length === 0) return [];
  const widths = rows[0].map((_, index) => column(rows, index));
  return rows.map((row) =>
    row
      .map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index])))
      .join('')
      .trimEnd(),
  );
}

/**
 * The catalog of the review definitions — and every problem of it.
 *
 * A broken packaged definition is a broken installation: it is not a problem of
 * the catalog of the user, and the command refuses instead of listing what is
 * left of a catalog every review depends on.
 *
 * The definitions of the repository are read only when the caller asks for
 * them: they are the data of a repository that nobody trusts, and a listing
 * that showed them by default would hide the fact that a review does not use
 * them.
 */
function inspectionOrExit(projectConfig?: boolean): ReviewCatalogInspection {
  try {
    return inspectReviewCatalog(projectConfig === true ? { includeProject: true } : {});
  } catch (error) {
    console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
    process.exit(1);
  }
}

/**
 * Say which copies of a built-in definition an older format left behind.
 *
 * They are not a problem of the catalog — the packaged definition runs in
 * their place — but the reader sees those files in the directory, and a file
 * that is not the one that runs has to be named. The `reset` of that id
 * replaces the one nobody edited, and a copy the user edited is theirs to
 * migrate.
 */
function describeSuperseded(catalog: ReviewCatalog): string[] {
  const copies = catalog.superseded ?? [];
  if (copies.length === 0) return [];
  const lines = [
    `${copies.length === 1 ? '1 copy' : `${copies.length} copies`} of a built-in prompt definition ${copies.length === 1 ? 'carries' : 'carry'} a format this version does not read — the packaged ${copies.length === 1 ? 'definition runs' : 'definitions run'} in ${copies.length === 1 ? 'its' : 'their'} place:`,
  ];
  for (const copy of copies) {
    lines.push(
      `  ${copy.id} — ${copy.source} (format version ${copy.version}, this version reads ${copy.format})`,
    );
  }
  lines.push(
    'Run `10x-chat review prompts reset <id>` to bring a copy up to date. A copy you edited is kept: rewrite it as the current format (see docs/review-custom-pipelines.md).',
  );
  return lines;
}

/**
 * Say that the list above is not the whole catalog.
 *
 * A broken file of the user does not break a review of a profile that does not
 * use it — and it does not break the listing either. But a list that looks
 * complete when it is not is a lie, and the validator is where every problem of
 * the catalog is named.
 */
function warnAbout(errors: readonly ReviewCatalogError[]): void {
  if (errors.length === 0) return;
  console.error(
    chalk.yellow(
      `${errors.length} problem(s) in the catalog — the list above is not the whole catalog. Run \`10x-chat review profiles validate\` to see them.`,
    ),
  );
}

/**
 * The stages of a profile, as they run — and the ones it omits.
 *
 * The order is the order of the application: the reviewer passes of the
 * coverage, then the verification, then the merge, and last the assessment.
 */
function describeStages(catalog: ReviewCatalog, id: string): string[] {
  const plan = resolveReviewProfile(catalog, id);
  const lines: string[] = [];
  for (const stage of plan.stages) {
    const what =
      stage.kind === 'reviewer'
        ? `reviewer (${stage.role})`
        : stage.kind === 'verification'
          ? 'verification (owned by the application)'
          : stage.kind === 'normalize'
            ? 'normalize (owned by the application)'
            : 'assessment';
    const prompt =
      stage.kind === 'reviewer'
        ? catalog.profiles[id]?.prompts[stage.role]
        : stage.kind === 'assessment'
          ? catalog.profiles[id]?.prompts.assessment
          : undefined;
    lines.push(`  ${stage.id} — ${what}${prompt ? ` — prompt: ${prompt}` : ''}`);
  }
  const omitted = omittedStepIds(plan);
  if (!plan.stages.some((stage) => stage.kind === 'assessment')) {
    omitted.push('assessment');
  }
  if (omitted.length > 0) {
    lines.push(`Omitted stages: ${omitted.join(', ')}`);
  }
  return lines;
}

/** The `review profiles` commands — the profiles of the catalog. */
export function createReviewProfilesCommand(): Command {
  const profiles = new Command('profiles')
    .description('The review profiles of the catalog — the packaged ones and the ones of the user')
    .action(() => {
      profiles.outputHelp();
    });

  profiles
    .command('list')
    .description('List every profile the catalog knows')
    .option(...PROJECT_CONFIG_OPTION)
    .action((options: { projectConfig?: boolean }) => {
      const { catalog, errors } = inspectionOrExit(options.projectConfig === true);
      const rows: string[][] = [['ID', 'SOURCE', 'VERSION', 'APPROVES', 'STAGES', 'PATH']];
      for (const profile of Object.values(catalog.profiles)) {
        if (!profile) continue;
        const plan = resolveReviewProfile(catalog, profile.id);
        rows.push([
          profile.id,
          sourceOf(profile.layer),
          String(profile.version),
          gateOf(profile.coverage).mayApprove ? 'yes' : 'no',
          plan.stages.map((stage) => stage.id).join(', '),
          profile.source,
        ]);
      }
      console.log(table(rows).join('\n'));
      for (const line of describeProjectLayer(catalog)) console.log(line);
      warnAbout(errors);
    });

  profiles
    .command('show <id>')
    .description('Show the effective stages, the prompts and the gate of a profile')
    .option(...PROJECT_CONFIG_OPTION)
    .action((id: string, options: { projectConfig?: boolean }) => {
      const { catalog } = inspectionOrExit(options.projectConfig === true);
      const profile = catalog.profiles[id];
      if (!profile) {
        console.error(
          chalk.red(
            `Unknown review profile: ${JSON.stringify(id)} (available: ${Object.keys(catalog.profiles).join(', ')})`,
          ),
        );
        process.exit(1);
      }
      const gate = gateOf(profile.coverage);
      console.log(`Profile: ${profile.id} (${sourceOf(profile.layer)})`);
      console.log(`Summary: ${profile.summary}`);
      console.log(`Source: ${profile.source}`);
      console.log(`Format version: ${profile.version}`);
      console.log(
        `Gate: may approve — ${gate.mayApprove ? 'yes' : 'no'}; every unverified finding asks for changes — ${gate.settleEveryFinding ? 'yes' : 'no'}; the governing Issue is required — ${gate.requiresIssue ? 'yes' : 'no'}`,
      );
      console.log('Stages (in the order they run):');
      console.log(describeStages(catalog, profile.id).join('\n'));
      console.log(
        `Coverage: roles: ${profile.coverage.roles.join(', ') || 'none'}; verification: ${profile.coverage.verification ? 'yes' : 'no'}; assessment: ${profile.coverage.assessment ? 'yes' : 'no'}; settleEveryFinding: ${profile.coverage.settleEveryFinding ? 'yes' : 'no'}; requiresIssue: ${profile.coverage.requiresIssue ? 'yes' : 'no'}`,
      );
      const prompts = Object.entries(profile.prompts).filter(([, prompt]) => Boolean(prompt));
      if (prompts.length > 0) {
        console.log('Prompts:');
        for (const [stage, promptId] of prompts) {
          const prompt = promptId ? catalog.prompts[promptId] : undefined;
          console.log(
            `  ${promptId} — stage ${stage} (${prompt ? sourceOf(prompt.layer) : 'unknown'})`,
          );
        }
      }
    });

  profiles
    .command('validate')
    .description('Check every definition of the catalog and report every problem')
    .option(...PROJECT_CONFIG_OPTION)
    .action((options: { projectConfig?: boolean }) => {
      const { catalog, errors } = inspectionOrExit(options.projectConfig === true);
      const profiles = Object.values(catalog.profiles).filter(
        (profile): profile is NonNullable<typeof profile> => Boolean(profile),
      );
      const prompts = Object.values(catalog.prompts).filter(
        (prompt): prompt is NonNullable<typeof prompt> => Boolean(prompt),
      );
      console.log(
        `The catalog holds ${profiles.length} profile(s) and ${prompts.length} prompt(s) — ${profiles.filter((profile) => profile.builtin).length} and ${prompts.filter((prompt) => prompt.builtin).length} of them are built-in.`,
      );
      // A copy of a built-in definition of an older format is not a problem:
      // the packaged definition runs in its place, and `review init` brings the
      // copy up to date when nobody edited it. It is still named — a reader who
      // sees the file has to know which one runs.
      for (const line of describeSuperseded(catalog)) console.log(line);
      if (errors.length === 0) {
        console.log('No problem found.');
        return;
      }
      console.error(chalk.red(`${errors.length} problem(s) found:`));
      for (const error of errors) {
        console.error(chalk.red(`  - ${error.message}`));
      }
      process.exit(1);
    });

  profiles
    .command('reset [id]')
    .description('Restore a built-in profile from the packaged definition')
    .option('--all', 'Restore every built-in profile')
    .action((id: string | undefined, options: { all?: boolean }) => {
      resetDefinitions('profiles', id, options.all === true);
    });

  return profiles;
}

/** The `review prompts` commands — the prompts of the catalog. */
export function createReviewPromptsCommand(): Command {
  const prompts = new Command('prompts')
    .description("The review prompts of the catalog — the packaged ones and the user's")
    .action(() => {
      prompts.outputHelp();
    });

  prompts
    .command('list')
    .description('List every prompt the catalog knows')
    .option(...PROJECT_CONFIG_OPTION)
    .action((options: { projectConfig?: boolean }) => {
      const { catalog, errors } = inspectionOrExit(options.projectConfig === true);
      const rows: string[][] = [['ID', 'SOURCE', 'VERSION', 'STAGE', 'PATH']];
      for (const prompt of Object.values(catalog.prompts)) {
        if (!prompt) continue;
        rows.push([
          prompt.id,
          sourceOf(prompt.layer),
          String(prompt.version),
          prompt.stage,
          prompt.source,
        ]);
      }
      console.log(table(rows).join('\n'));
      for (const line of describeSuperseded(catalog)) console.log(line);
      for (const line of describeProjectLayer(catalog)) console.log(line);
      warnAbout(errors);
    });

  prompts
    .command('show <id>')
    .description('Show the instructions of a prompt')
    .option(...PROJECT_CONFIG_OPTION)
    .action((id: string, options: { projectConfig?: boolean }) => {
      const { catalog } = inspectionOrExit(options.projectConfig === true);
      const prompt = catalog.prompts[id];
      if (!prompt) {
        console.error(
          chalk.red(
            `Unknown review prompt: ${JSON.stringify(id)} (available: ${Object.keys(catalog.prompts).join(', ')})`,
          ),
        );
        process.exit(1);
      }
      console.log(`Prompt: ${prompt.id} (${sourceOf(prompt.layer)})`);
      console.log(`Stage: ${prompt.stage}`);
      console.log(`Source: ${prompt.source}`);
      console.log(`Format version: ${prompt.version}`);
      console.log('Instructions:');
      console.log(prompt.instructions);
    });

  prompts
    .command('validate')
    .description('Check every prompt and report every problem of the catalog')
    .option(...PROJECT_CONFIG_OPTION)
    .action((options: { projectConfig?: boolean }) => {
      // The command of the migration: the profiles command checks the whole
      // catalog, and a reader who is migrating a prompt asks about the
      // prompts. The problems are collected and never thrown, so every file
      // that has to be rewritten is named in one run — a reader who fixes one
      // file at a time would run the command once per file.
      const { catalog, errors } = inspectionOrExit(options.projectConfig === true);
      const prompts = Object.values(catalog.prompts).filter(
        (prompt): prompt is NonNullable<typeof prompt> => Boolean(prompt),
      );
      console.log(
        `The catalog holds ${prompts.length} prompt(s) — ${prompts.filter((prompt) => prompt.builtin).length} of them are built-in.`,
      );
      for (const line of describeSuperseded(catalog)) console.log(line);
      if (errors.length > 0) {
        console.error(chalk.red(`${errors.length} problem(s) found:`));
        for (const error of errors) console.error(chalk.red(`  - ${error.message}`));
        process.exit(1);
      }
      console.log('No problem found.');
    });

  prompts
    .command('reset [id]')
    .description('Restore a built-in prompt from the packaged definition')
    .option('--all', 'Restore every built-in prompt')
    .action((id: string | undefined, options: { all?: boolean }) => {
      resetDefinitions('prompts', id, options.all === true);
    });

  return prompts;
}

/**
 * The `reset` of a kind of definition.
 *
 * The id names one file, and only that file is replaced. The bulk reset is
 * explicit: it needs the `--all` flag, because it replaces every built-in
 * definition of the user at once.
 */
function resetDefinitions(kind: ReviewDefinitionKind, id: string | undefined, all: boolean): void {
  try {
    if (all) {
      const files = resetBuiltinDefinitions(kind);
      for (const file of files) console.log(`Restored ${file}`);
      console.log(`Restored ${files.length} built-in ${kind} definition(s) from the package.`);
      return;
    }
    if (!id) {
      console.error(
        chalk.red(
          `Name the id to reset, or pass --all to restore every built-in ${kind} definition.`,
        ),
      );
      process.exit(1);
    }
    const file = resetBuiltinDefinition(kind, id);
    console.log(`Restored ${file} from the packaged definition.`);
  } catch (error) {
    console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
    process.exit(1);
  }
}

/**
 * The `review init` command — the editable copies of the packaged definitions.
 *
 * The command is idempotent: it writes what is missing and leaves every file
 * that is already there alone. An edit is never overwritten by an
 * initialization.
 */
export function createReviewInitCommand(): Command {
  return new Command('init')
    .description(
      'Materialize the packaged review prompts and profiles into the home of the application — they become editable there',
    )
    .action(() => {
      try {
        const result = materializeBuiltinDefinitions();
        for (const file of result.written) console.log(`Wrote ${file}`);
        console.log(
          `Materialized ${result.written.length} definition(s); ${result.kept.length} were already there and were left alone`,
        );
        // The copies of a built-in definition of an older format are files that
        // are there: the command never replaces a file it finds, and the
        // packaged definition runs in their place. They are named, and the
        // reset of the id is the way to bring one up to date.
        for (const line of describeSuperseded(inspectionOrExit().catalog)) console.log(line);
      } catch (error) {
        console.error(
          chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`),
        );
        process.exit(1);
      }
    });
}
