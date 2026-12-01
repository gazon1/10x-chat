import chalk from 'chalk';
import { Command } from 'commander';
import { getBackend, listBackends, providerOfBackend } from '../backend/index.js';
import { loadConfig } from '../config.js';
import { interruptExitCode, setInterruptHandler } from '../core/interrupt.js';
import { inspectReviewCatalog, ReviewCatalogError } from '../pipeline/catalog.js';
import { DEFAULT_REVIEW_PROFILE, gateOf, resolveCatalogProfile } from '../pipeline/profiles.js';
import { runReviewPipeline } from '../pipeline/review.js';
import { unfinishedSteps } from '../pipeline/stages.js';
import {
  createReviewInitCommand,
  createReviewProfilesCommand,
  createReviewPromptsCommand,
} from './review-catalog.js';

/**
 * A positive integer of the command line — the whole argument, or nothing.
 *
 * `parseInt('42garbage')` is 42: a mistake of the caller would then review
 * another pull request than the one that was named.
 */
function positiveInteger(raw: string): number | undefined {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function createReviewCommand(): Command {
  const cmd = new Command('review')
    // The options of the command itself belong to it and to nothing else: the
    // subcommands carry options of the same name (`--project-config` is one of
    // them), and without this rule the option of the parent would swallow the
    // flag of the subcommand.
    .enablePositionalOptions()
    .description(
      'Run a review pipeline over a pull request or a branch — the reviewers read the change on GitHub, and the pipeline never publishes to GitHub',
    )
    .option('--pr <number>', 'The pull request to review (the metadata comes from the gh CLI)')
    .option(
      '--issue <number>',
      'The Issue that governs the change (with --pr: its requirements are read from the gh CLI)',
    )
    .option('--base <ref>', 'The base of the comparison (default: the default branch of origin)')
    .option('--head <ref>', 'The head of the comparison (default: HEAD)')
    .option('--backend <name>', 'The backend that answers (default: chatgpt-use)')
    .option('--model <name>', 'The model the reviewers use')
    .option(
      '--profile <name>',
      `The cost/coverage profile: quick (correctness pass only — no verification, ` +
        `no advisory assessment, so it can never approve), standard (the full review, default), ` +
        `deep (full review, every unverified finding asks for changes), ` +
        `critical (deep, and --issue is required) — or the id of a profile of yours ` +
        `(~/.10x-chat/review/profiles) — default: ${DEFAULT_REVIEW_PROFILE}`,
    )
    .option(
      '--chatgpt-session <id>',
      'Explicit ChatGPT session override for this review run (not a review profile). ' +
        'When absent, a review with --issue uses one stable generated session per Issue.',
    )
    .option('--timeout <ms>', 'The timeout of a request, in milliseconds')
    .option(
      '--project-config',
      'Also read the definitions of the repository (.agents) — they may add profiles and prompts, never replace the trusted ones',
    )
    .option('--out <file>', 'Write the report to a file as well')
    .action(async (options) => {
      const backendName = (options.backend as string | undefined) ?? 'chatgpt-use';
      const available = listBackends().filter((name) => !getBackend(name).testDouble);
      if (!available.includes(backendName)) {
        console.error(
          chalk.red(
            `Unknown backend: ${backendName}. Available: ${available.join(', ') || 'none'}`,
          ),
        );
        process.exit(1);
      }

      const timeoutMs = (() => {
        if (options.timeout === undefined) return undefined;
        const value = positiveInteger(options.timeout as string);
        if (value === undefined) {
          console.error(
            chalk.red(`Invalid --timeout value: ${options.timeout} (expected a positive integer)`),
          );
          process.exit(1);
        }
        return value;
      })();

      const pr = (() => {
        if (options.pr === undefined) return undefined;
        const value = positiveInteger(options.pr as string);
        if (value === undefined) {
          console.error(chalk.red(`Invalid --pr value: ${options.pr} (expected a number)`));
          process.exit(1);
        }
        return value;
      })();

      const backend = getBackend(backendName);
      const provider = providerOfBackend(backendName);

      const issue = (() => {
        if (options.issue === undefined) return undefined;
        const value = positiveInteger(options.issue as string);
        if (value === undefined) {
          console.error(chalk.red(`Invalid --issue value: ${options.issue} (expected a number)`));
          process.exit(1);
        }
        // The Issue is the requirements of a pull request: without a pull
        // request there is nothing for it to govern.
        if (pr === undefined) {
          console.error(chalk.red('The --issue option is supported together with --pr.'));
          process.exit(1);
        }
        return value;
      })();

      // The catalog is read before anything is asked: a profile that does not
      // exist and a definition that cannot be parsed are mistakes of the
      // caller, and a review of them would be expensive and useless. The
      // profile the run asked for is checked strictly — every reference of
      // it, every stage it runs and its gate — and it is refused here, before
      // the repository is read. A definition of the user that is broken and
      // that this run does not use does not break the run: the validator
      // (`review profiles validate`) is where every problem is named. A broken
      // packaged definition is a broken installation, and it refuses the run.
      //
      // The definitions of the repository are read only when the user asks for
      // them: the code that is reviewed must not be able to change the
      // instructions of the reviewers or the gate of the verdict.
      const projectConfig = options.projectConfig === true;
      const { catalog, errors } = (() => {
        try {
          return inspectReviewCatalog(projectConfig ? { includeProject: true } : {});
        } catch (error) {
          console.error(
            chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`),
          );
          process.exit(1);
        }
      })();

      const profile = (() => {
        const value =
          options.profile === undefined
            ? DEFAULT_REVIEW_PROFILE
            : String(options.profile).trim().toLowerCase();
        const definition = (() => {
          try {
            return resolveCatalogProfile(catalog, value, errors);
          } catch (error) {
            // The two mistakes are told apart: an id nobody defined names the
            // profiles the catalog knows, and a definition that could not be
            // read names the file and the problem of it.
            const detail =
              error instanceof ReviewCatalogError
                ? error.message
                : `available: ${Object.keys(catalog.profiles).join(', ')}`;
            console.error(
              chalk.red(`Invalid --profile value: ${options.profile ?? value} (${detail})`),
            );
            process.exit(1);
          }
        })();
        // The critical profile judges the requirements of the change: without
        // the Issue that governs it there is nothing to judge it against, and
        // a run that would silently judge less is refused here. The rule is
        // the one of the coverage, so a profile of the user that demands the
        // Issue is refused the same way.
        if (gateOf(definition.coverage).requiresIssue && issue === undefined) {
          console.error(
            chalk.red(
              `The --profile ${value} option needs --pr and --issue — it judges the change against its Issue.`,
            ),
          );
          process.exit(1);
        }
        return value;
      })();

      // A Ctrl+C must cancel the request of the backend: the external CLI
      // would keep it running and hold the account of ChatGPT against every
      // other run.
      const interrupt = new AbortController();
      // The end of the run: the interrupt waits for it, so the cancel of the
      // request reaches the CLI before the process leaves. The backend waits
      // for the cancel before it reports the outcome of the request — the
      // run cannot end before the cancel is over.
      let settled: Promise<void> = Promise.resolve();
      const disposeInterrupt = setInterruptHandler(async () => {
        interrupt.abort();
        await settled;
      });

      try {
        const config = await loadConfig();
        const chatgptProject = provider === 'chatgpt' ? config.chatgptProject : undefined;
        const chatgptSession =
          options.chatgptSession === undefined ? undefined : String(options.chatgptSession);
        if (chatgptSession !== undefined && chatgptSession.trim() === '') {
          console.error(chalk.red('Invalid --chatgpt-session value: expected a non-empty string'));
          process.exit(1);
        }
        const runPromise = runReviewPipeline({
          backend,
          target: {
            cwd: process.cwd(),
            ...(pr !== undefined ? { pr } : {}),
            ...(issue !== undefined ? { issue } : {}),
            ...(options.base ? { base: options.base as string } : {}),
            ...(options.head ? { head: options.head as string } : {}),
          },
          ...(options.model ? { model: options.model as string } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(chatgptProject ? { chatgptProject } : {}),
          ...(chatgptSession ? { chatgptSession } : {}),
          ...(provider ? { provider } : {}),
          profile,
          catalog,
          backendLabel: provider ? `${backendName} (${provider})` : backendName,
          signal: interrupt.signal,
        });
        settled = runPromise.then(
          () => undefined,
          () => undefined,
        );
        const run = await runPromise;

        console.log(run.report);
        console.log(chalk.dim(`Run: ${run.id}`));

        if (options.out) {
          const { writeFile } = await import('node:fs/promises');
          await writeFile(options.out as string, run.report, 'utf-8');
          console.log(chalk.dim(`Report: ${options.out}`));
        }

        // An interrupted review leaves with the code of the signal: it was
        // stopped, not judged. The cancel of the request is over by now — the
        // backend waits for it before it reports the outcome.
        if (interrupt.signal.aborted) {
          console.error(chalk.red('The review was interrupted.'));
          process.exit(interruptExitCode() ?? 130);
        }

        // A review that could not collect its context, or whose reviewer or
        // verification did not run, is a failed review — not a review with
        // nothing to say. A stage the profile omits is its coverage and not
        // a failure of the run.
        const incomplete = unfinishedSteps(run.steps).find((step) => step.id !== 'render-report');
        if (incomplete) {
          console.error(
            chalk.red(
              `The review is incomplete: ${incomplete.id} — ${incomplete.detail ?? incomplete.status}`,
            ),
          );
          process.exit(1);
        }

        // A review that asks for changes says so in its exit code too: the
        // caller of the command must not read a clean exit as an approval.
        if (run.verdict !== 'APPROVE') {
          console.error(chalk.red(`${run.verdict} — ${run.verdictReason}`));
          process.exit(1);
        }
      } catch (error) {
        if (interrupt.signal.aborted) {
          console.error(chalk.red('The review was interrupted.'));
          process.exit(interruptExitCode() ?? 130);
        }
        console.error(
          chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`),
        );
        process.exit(1);
      } finally {
        disposeInterrupt();
      }
    });

  // The catalog of the review definitions — the profiles and the prompts, the
  // packaged ones and the ones of the user. They are read-only, and they
  // never start a browser.
  cmd.addCommand(createReviewInitCommand());
  cmd.addCommand(createReviewProfilesCommand());
  cmd.addCommand(createReviewPromptsCommand());

  return cmd;
}
