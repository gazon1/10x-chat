/**
 * The catalog commands of the review — `review profiles` and `review prompts`.
 *
 * They are read-only: they list what the catalog knows, they show one
 * definition, and they check every definition of it. None of them starts a
 * browser, asks a model anything or writes a file — a user wants to know
 * whether their YAML is understood before an expensive review starts, not
 * after it.
 */

import chalk from 'chalk';
import { Command } from 'commander';
import {
  inspectReviewCatalog,
  type ReviewCatalog,
  type ReviewCatalogError,
  type ReviewCatalogInspection,
} from '../pipeline/catalog.js';
import { gateOf } from '../pipeline/profiles.js';
import { omittedStepIds, resolveReviewProfile } from '../pipeline/stages.js';

/** Where a definition came from — the packaged one or the one of the user. */
function sourceOf(builtin: boolean): string {
  return builtin ? 'built-in' : 'user';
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
 */
function inspectionOrExit(): ReviewCatalogInspection {
  try {
    return inspectReviewCatalog();
  } catch (error) {
    console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
    process.exit(1);
  }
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
    .action(() => {
      const { catalog, errors } = inspectionOrExit();
      const rows: string[][] = [['ID', 'SOURCE', 'APPROVES', 'STAGES']];
      for (const profile of Object.values(catalog.profiles)) {
        if (!profile) continue;
        const plan = resolveReviewProfile(catalog, profile.id);
        rows.push([
          profile.id,
          sourceOf(profile.builtin),
          gateOf(profile.coverage).mayApprove ? 'yes' : 'no',
          plan.stages.map((stage) => stage.id).join(', '),
        ]);
      }
      console.log(table(rows).join('\n'));
      warnAbout(errors);
    });

  profiles
    .command('show <id>')
    .description('Show the effective stages, the prompts and the gate of a profile')
    .action((id: string) => {
      const { catalog } = inspectionOrExit();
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
      console.log(`Profile: ${profile.id} (${sourceOf(profile.builtin)})`);
      console.log(`Summary: ${profile.summary}`);
      console.log(`Source: ${profile.source}`);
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
            `  ${promptId} — stage ${stage} (${prompt ? sourceOf(prompt.builtin) : 'unknown'})`,
          );
        }
      }
    });

  profiles
    .command('validate')
    .description('Check every definition of the catalog and report every problem')
    .action(() => {
      const { catalog, errors } = inspectionOrExit();
      const profiles = Object.values(catalog.profiles).filter(
        (profile): profile is NonNullable<typeof profile> => Boolean(profile),
      );
      const prompts = Object.values(catalog.prompts).filter(
        (prompt): prompt is NonNullable<typeof prompt> => Boolean(prompt),
      );
      console.log(
        `The catalog holds ${profiles.length} profile(s) and ${prompts.length} prompt(s) — ${profiles.filter((profile) => profile.builtin).length} and ${prompts.filter((prompt) => prompt.builtin).length} of them are built-in.`,
      );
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
    .action(() => {
      const { catalog, errors } = inspectionOrExit();
      const rows: string[][] = [['ID', 'SOURCE', 'STAGE']];
      for (const prompt of Object.values(catalog.prompts)) {
        if (!prompt) continue;
        rows.push([prompt.id, sourceOf(prompt.builtin), prompt.stage]);
      }
      console.log(table(rows).join('\n'));
      warnAbout(errors);
    });

  prompts
    .command('show <id>')
    .description('Show the instructions of a prompt')
    .action((id: string) => {
      const { catalog } = inspectionOrExit();
      const prompt = catalog.prompts[id];
      if (!prompt) {
        console.error(
          chalk.red(
            `Unknown review prompt: ${JSON.stringify(id)} (available: ${Object.keys(catalog.prompts).join(', ')})`,
          ),
        );
        process.exit(1);
      }
      console.log(`Prompt: ${prompt.id} (${sourceOf(prompt.builtin)})`);
      console.log(`Stage: ${prompt.stage}`);
      console.log(`Source: ${prompt.source}`);
      console.log('Instructions:');
      console.log(prompt.instructions);
    });

  return prompts;
}
