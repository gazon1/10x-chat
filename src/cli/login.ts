import chalk from 'chalk';
import { Command } from 'commander';
import { maintenanceProcessRunner } from '../backend/agent-account-runner.js';
import { resolveTrustedToolchainProgram } from '../backend/chatgpt-use.js';
import { hostProcessRunner, type ProcessRunner } from '../backend/process-runner.js';
import { isValidProvider, listProviders } from '../provider-name.js';

/**
 * The login of the ChatGPT session.
 *
 * The browser belongs to `chatgpt-use` (and to `chrome-use` behind it): this
 * command does not open a browser of its own any more. It sets the token of
 * the CLI up and it tells the user where the sign-in happens — in the Chrome
 * profile that `chrome-use` drives.
 */

/** How long the call of a CLI may take. */
const DEFAULT_TIMEOUT_MS = 60_000;

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** The CLI is not installed. */
  missing: boolean;
}

async function callCli(
  runner: ProcessRunner,
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<CliResult> {
  try {
    const result = await runner.run(command, args, { timeoutMs });
    return { code: result.code, stdout: result.stdout, stderr: result.stderr, missing: false };
  } catch (error) {
    const details = error as { code?: unknown; syscall?: unknown } | null;
    const message = error instanceof Error ? error.message : String(error);
    const missing =
      details?.code === 'ENOENT' ||
      (typeof details?.syscall === 'string' && details.syscall.startsWith('spawn')) ||
      message.includes('ENOENT');
    return { code: null, stdout: '', stderr: message, missing };
  }
}

/**
 * The account of ChatGPT that a profile is signed in as.
 *
 * `chrome-use` can name it: the adapter `chatgpt/me` reads the session of the
 * profile. The cookies of a profile only prove that a session exists — the
 * account is what receives the requests.
 */
interface ChatgptAccount {
  email?: string;
  name?: string;
}

/** What the probe of the profiles found. */
type LoginProbe = 'confirmed' | 'none' | 'unknown';

/** What the adapter of one profile answered. */
type AccountProbe = 'confirmed' | 'signed-out' | 'unknown';

/** The answer of the probe of the profiles. */
interface LoginStatus {
  probe: LoginProbe;
  account?: ChatgptAccount;
  profile?: string;
}

export function createLoginCommand(
  options: {
    runner?: ProcessRunner;
    agentRunner?: ProcessRunner;
    /** The directories of the shared toolchain the CLI is looked for in. */
    toolchainDirs?: readonly string[];
  } = {},
): Command {
  const cmd = new Command('login')
    .description('Set up the login of a provider (the browser belongs to chatgpt-use)')
    .argument('[provider]', 'Provider to log in to (chatgpt)')
    .option('--status', 'Check the login status of the provider')
    .action(async (providerArg?: string, opts?: { status?: boolean }) => {
      if (providerArg && !isValidProvider(providerArg)) {
        console.error(chalk.red(`Unknown provider: ${providerArg}`));
        console.log(chalk.dim(`Available: ${listProviders().join(', ')}`));
        process.exit(1);
      }

      // Two sides, told apart: the browser of the developer belongs to the
      // host, and the token of the CLI belongs to the account of the agent —
      // the CLI runs as the agent, and it reads the token of its own home.
      // The setup of the token is a fixed command of the operator: it takes
      // no argument of a model, so it runs in the mode of the maintenance
      // commands — under the account of the agent, without the policy of a
      // project.
      const host = options.runner ?? hostProcessRunner;
      const agent = options.agentRunner ?? options.runner ?? maintenanceProcessRunner();

      if (opts?.status) {
        await checkLoginStatus(host);
        return;
      }

      await setupToken(agent, options.toolchainDirs);
    });

  return cmd;
}

/**
 * The one-time setup of the token of `chatgpt-use`.
 *
 * The CLI runs as the account of the agent: the token it writes belongs to
 * the home of that account, and the token of the developer is a token the
 * backend never reads.
 *
 * The CLI prints the next steps itself — its output is passed through, because
 * the token it prints belongs to the user.
 */
async function setupToken(runner: ProcessRunner, toolchainDirs?: readonly string[]): Promise<void> {
  console.log(chalk.bold('ChatGPT login\n'));
  // The executable is the one of the shared toolchain: the account of the
  // agent cannot reach the PATH of the developer.
  const program = await resolveTrustedToolchainProgram('chatgpt-use', toolchainDirs);
  if (program === undefined) {
    console.error(
      chalk.red(
        "'chatgpt-use' is not in the shared toolchain of the host — install it there and try again (see docs/external-clis.md).",
      ),
    );
    process.exit(1);
  }
  // The CLI runs under the account of the agent: a third party. A file that
  // another user may replace is not a boundary, and the login must not run
  // it — the doctor checks the same file with the same rule.
  if (!program.trusted) {
    console.error(chalk.red(`'chatgpt-use' may be replaced — ${program.problems.join('; ')}.`));
    process.exit(1);
  }
  const result = await callCli(runner, program.path, ['init'], DEFAULT_TIMEOUT_MS);

  if (result.missing) {
    console.error(
      chalk.red(
        "'chatgpt-use' could not be started — install it into the shared toolchain of the host and try again (see docs/external-clis.md).",
      ),
    );
    process.exit(1);
  }

  if (result.stdout.trim()) console.log(result.stdout.trim());
  if (result.stderr.trim()) console.log(chalk.dim(result.stderr.trim()));

  if (result.code !== 0) {
    console.error(chalk.red('The setup of chatgpt-use failed.'));
    process.exit(result.code ?? 1);
  }

  console.log();
  console.log(
    chalk.dim(
      'The sign-in itself happens in the Chrome profile that chrome-use drives: open chatgpt.com there and sign in.',
    ),
  );
  console.log(chalk.dim('Then run `10x-chat login --status` to see whether it worked.'));
}

/**
 * The status of the login.
 *
 * `chrome-use browsers --who chatgpt.com` lists the profiles of Chrome and
 * the cookies of ChatGPT it finds in them — the names of the cookies only,
 * never their values. The listing is a report for the user: the verdict does
 * not come from its text. The CLI explains its own columns in a legend that
 * always names "signed in" and "session cookies present", so a text that is
 * read as a proof proves nothing. The proof is the adapter `chatgpt/me`: it
 * answers whether the profile behind the cookies is signed in.
 */
async function checkLoginStatus(runner: ProcessRunner): Promise<void> {
  console.log(chalk.bold('Login Status\n'));

  const listing = await callCli(
    runner,
    'chrome-use',
    ['browsers', '--who', 'chatgpt.com'],
    DEFAULT_TIMEOUT_MS,
  );

  if (listing.missing) {
    console.error(
      chalk.red(
        "'chrome-use' is not on the PATH — install it and try again (see docs/external-clis.md).",
      ),
    );
    process.exit(1);
    return;
  }

  const report = `${listing.stdout}${listing.stderr}`.trim();
  if (report) console.log(report);

  console.log();
  if (listing.code !== 0) {
    // The check of the profiles did not finish: it neither proves a sign-in
    // nor proves its absence.
    console.log(
      chalk.red('✗ the login status could not be established: the check of the profiles failed'),
    );
    process.exit(1);
    return;
  }

  const status = await readAccount(runner);
  if (status.probe === 'confirmed') {
    const who = status.account?.email ?? status.account?.name;
    console.log(chalk.green(`✓ signed in to chatgpt.com${who ? ` as ${who}` : ''}`));
    if (status.profile) console.log(chalk.dim(`  The profile is '${status.profile}'.`));
    if (!who) console.log(chalk.dim('The account of the profile is not named.'));
    return;
  }

  if (status.probe === 'none') {
    console.log(chalk.red('✗ no Chrome profile is signed in to chatgpt.com'));
    process.exit(1);
    return;
  }

  console.log(
    chalk.red(
      '✗ the login status could not be established: the session of the profiles could not be read',
    ),
  );
  process.exit(1);
}

/**
 * The account of ChatGPT that a connected profile is signed in as.
 *
 * `chrome-use` reads it with the adapter `chatgpt/me`. Every answer is
 * checked: a profile that cannot be read is not a profile that is signed out.
 */
async function readAccount(runner: ProcessRunner): Promise<LoginStatus> {
  const browsers = await callCli(runner, 'chrome-use', ['browsers', '--json'], DEFAULT_TIMEOUT_MS);
  if (browsers.missing || browsers.code !== 0) return { probe: 'unknown' };
  const listed = connectedProfiles(browsers.stdout);
  // A listing that cannot be read is not a listing without profiles: an
  // unreadable answer and an empty one are two different verdicts.
  if (!listed) return { probe: 'unknown' };
  if (listed.profiles.length === 0) return { probe: 'none' };

  // Every connected profile has to be established as signed out before the
  // verdict is "none": a profile whose probe failed or stayed unknown may
  // still be signed in, so the whole answer stays unknown.
  let everySignedOut = true;
  let oneSignedOut = false;
  for (const profile of listed.profiles) {
    const probe = await callCli(
      runner,
      'chrome-use',
      ['--browser', profile, 'site', 'chatgpt/me', '--json'],
      DEFAULT_TIMEOUT_MS,
    );
    if (probe.missing || probe.code !== 0) {
      everySignedOut = false;
      continue;
    }
    const answer = accountOf(probe.stdout);
    if (answer.probe === 'confirmed') {
      return { probe: 'confirmed', account: answer.account, profile };
    }
    if (answer.probe === 'signed-out') {
      oneSignedOut = true;
      continue;
    }
    everySignedOut = false;
  }
  return { probe: everySignedOut && oneSignedOut ? 'none' : 'unknown' };
}

/**
 * The names of the profiles that are connected to Chrome.
 *
 * `null` means that the listing could not be read: the answer of the CLI was
 * not JSON, or it did not have the shape of a listing. An empty list means
 * that the listing was read and holds no connected profile.
 */
function connectedProfiles(stdout: string): { profiles: string[] } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const data = (parsed as { data?: unknown }).data;
  if (typeof data !== 'object' || data === null) return null;
  const browsers = (data as { browsers?: unknown }).browsers;
  if (!Array.isArray(browsers)) return null;
  const profiles: string[] = [];
  for (const browser of browsers) {
    if (typeof browser !== 'object' || browser === null) return null;
    const entry = browser as { name?: unknown; connected?: unknown };
    if (entry.connected !== true) continue;
    // A connected profile without a usable name is a listing of an unexpected
    // shape: it cannot be asked, and dropping it would claim that it does
    // not exist.
    if (typeof entry.name !== 'string' || entry.name === '') return null;
    profiles.push(entry.name);
  }
  return { profiles };
}

/** The answer of the envelope of the adapter `chatgpt/me`. */
function accountOf(stdout: string): { probe: AccountProbe; account?: ChatgptAccount } {
  try {
    const parsed = JSON.parse(stdout) as {
      data?: { result?: { email?: unknown; name?: unknown; signed_in?: unknown } };
    };
    const result = parsed.data?.result;
    if (!result) return { probe: 'unknown' };
    // A missing flag is not a sign-out: only a flag that says so is one.
    if (typeof result.signed_in !== 'boolean') return { probe: 'unknown' };
    if (result.signed_in !== true) return { probe: 'signed-out' };
    const email = typeof result.email === 'string' && result.email ? result.email : undefined;
    const name = typeof result.name === 'string' && result.name ? result.name : undefined;
    return {
      probe: 'confirmed',
      account: { ...(email ? { email } : {}), ...(name ? { name } : {}) },
    };
  } catch {
    return { probe: 'unknown' };
  }
}
