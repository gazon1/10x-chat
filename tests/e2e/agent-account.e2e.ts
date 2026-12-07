import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import { createChatgptUseBackend } from '../../src/backend/chatgpt-use.js';
import {
  diagnoseWorktree,
  hardStopIn,
  probeAgentAccount,
} from '../../src/backend/launcher-client.js';
import {
  MAX_CAPTURE_BYTES,
  nodeProcessRunner,
  type ProcessResult,
  type ProcessRunner,
} from '../../src/backend/process-runner.js';
import { resolveProjectIsolation } from '../../src/backend/project-context.js';

/**
 * The launcher of the account, when the machine has one.
 *
 * It is resolved the way the application resolves it: an absolute path that
 * is checked, never a name of the PATH of the project.
 */
const probe = process.platform === 'linux' ? await probeAgentAccount() : undefined;
const launcher = probe?.installed === true ? probe.path : undefined;

/**
 * Whether the launcher of the account has the session API.
 *
 * The session API is the lifecycle of the scope that owns a run: the
 * scope holds the whole tree of the invocation, and the group of the
 * processes does not hold a descendant that left it. A launcher without
 * the verb has no scope to stop, and the limit is measured by the
 * scenarios below rather than promised.
 */
const sessionApi = await (async (): Promise<boolean> => {
  if (launcher === undefined) return false;
  try {
    const result = await nodeProcessRunner.run(launcher, ['session', '--help'], {
      timeoutMs: 15_000,
    });
    return result.code === 0;
  } catch {
    return false;
  }
})();

/**
 * Whether the scenario is required.
 *
 * The job that runs the isolation scenario wants a missing launcher to be a
 * failure of the environment, not a skipped test: the isolation is not
 * checked at all when the launcher is not there.
 */
const required = (process.env.TEN_X_CHAT_AGENT_ACCOUNT_E2E ?? '') === '1';

/**
 * Whether the launcher of the account offers the HARD stop of a scope.
 *
 * The graceful stop of a scope waits for the own timeout of the unit
 * before the kernel kills what is left, so a descendant that ignores
 * the SIGTERM outlives it: the hard stop of a scope is the business of
 * the launcher (agent-isolation). Without that verb the guarantee of the
 * lifecycle of a run is NOT met, and the suite measures the limit
 * instead of claiming the property.
 */
const hardStop = await (async (): Promise<boolean> => {
  if (launcher === undefined) return false;
  try {
    const result = await nodeProcessRunner.run(launcher, ['session', '--help'], {
      timeoutMs: 15_000,
    });
    // The help of the verb is the contract the launcher offers.
    return result.code === 0 && hardStopIn(result.stdout + String.fromCharCode(10) + result.stderr);
  } catch {
    return false;
  }
})();

/**
 * The lifecycle of the runs of the suite.
 *
 * The scope of the session of the launcher owns the whole tree of a run;
 * the group of the processes does not. The suite picks the lifecycle it
 * can measure: the scope when the launcher has the API AND the hard stop
 * of a scope (the default lifecycle of a run needs both), the group —
 * with its warning — when it has not.
 */
const lifecycle = sessionApi && hardStop ? 'session' : 'group';

/**
 * Whether the runs of the suite are bound to the scope of a session.
 *
 * The scope is the unit of the cleanup, and the group of the processes is
 * not: a descendant that left the group outlives the stop of the group.
 */
const scope = sessionApi && hardStop;

/**
 * The project of the run.
 *
 * The fail-closed isolation needs a project: a directory with a manifest and
 * a worktree the launcher approves. The checkout is that worktree — it is
 * the tree the operator applied — and the manifest of the project is the one
 * the suite writes into it: a project without a manifest has no policy, and
 * the run of a project without a policy is refused.
 */
const project = process.cwd();

/** The manifest of the project of the suite. */
const MANIFEST = 'version: 1\ncapabilities: []\n';

/** Whether the suite wrote the manifest — only then it may remove it. */
let manifestWritten = false;

if (launcher !== undefined) {
  const manifest = path.join(project, '.agent-isolation.yaml');
  try {
    await stat(manifest);
  } catch {
    await writeFile(manifest, MANIFEST, { mode: 0o644 });
    manifestWritten = true;
  }
}

/**
 * The directory of the fixtures — inside the project.
 *
 * The account of the agent does not write the tree of the project (the grant
 * of the worktree is a read grant), so the files of the scenarios are
 * written by the developer, before the runs.
 */
const fixtures = launcher === undefined ? '' : await mkdtemp(path.join(project, '10x-chat-e2e-'));
if (fixtures !== '') await chmod(fixtures, 0o755);

/** The file that proves that the account may reach the project. */
const probeFile = path.join(fixtures, 'probe.txt');
if (fixtures !== '') await writeFile(probeFile, 'the probe of the project\n', { mode: 0o644 });

afterAll(async () => {
  if (fixtures !== '') await rm(fixtures, { recursive: true, force: true });
  if (manifestWritten) await rm(path.join(project, '.agent-isolation.yaml'), { force: true });
});

/**
 * The runner of the account-level scenarios — when there is a launcher.
 *
 * The scenarios of the account need the account alone: the policy of a
 * project is a second guarantee, and a launcher that cannot apply it
 * cannot show the first one. The mode is the explicit one, and it says
 * out loud that the agent is not limited to the tree of a project.
 */
const runner =
  launcher === undefined
    ? undefined
    : createAgentAccountRunner({
        command: launcher,
        isolation: 'uid-only',
        lifecycle,
      });

/**
 * The runner of the project-level scenarios — when there is a launcher.
 *
 * This one is the fail-closed default: a run needs the manifest of its
 * project, the policy of that manifest in force and a worktree the
 * launcher approves. A machine without them refuses the run, and that
 * refusal is what the scenarios of the project measure.
 */
const projectRunner =
  launcher === undefined ? undefined : createAgentAccountRunner({ command: launcher, lifecycle });

/**
 * The launcher asked through root — the verdict of the operator.
 *
 * The launcher certifies its invariants only for a caller that may read the
 * sudo rules of the agent, and that needs root: an unprivileged check cannot
 * examine that boundary and answers "could not be verified" (the exit code
 * 3). The operator of the machine has the rights already, and the machine is
 * asked the way the operator asks it — the launcher says so itself: "Run
 * through sudo to get a 0". The password is never asked for: `--non-interactive`
 * makes a machine that cannot answer say so instead of waiting.
 */
const asRoot: ProcessRunner = {
  run: (command, args, options) =>
    nodeProcessRunner.run('/usr/bin/sudo', ['--non-interactive', command, ...args], options),
};

/** A process of the machine that the suite can see. */
interface Process {
  /** The pid of the process. */
  pid: number;
  /** Its command line. */
  cmdline: string;
}

/**
 * The processes of a launch that are still there.
 *
 * The marker is an argument of the program, so it is in the command line of
 * the process that is really running — a comment of a shell script is in the
 * command line of the shell, and the shell is gone by the time the program
 * it started is looked for.
 */
async function processesOf(marker: string): Promise<Process[]> {
  const found: Process[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = await readFile(path.join('/proc', entry, 'cmdline'), 'utf8');
      if (cmdline.includes(marker)) {
        found.push({
          pid: Number.parseInt(entry, 10),
          cmdline: cmdline.replace(/\0/g, ' ').trim(),
        });
      }
    } catch {
      // The process is gone while the directory is read.
    }
  }
  return found;
}

/**
 * The processes of a marker, after a wait for them to be gone.
 *
 * The scope of a session is gone when the stop of it is over, but the
 * kernel needs a moment to remove the processes of it — so the scenario
 * waits instead of racing.
 */
async function waitForProcesses(marker: string, ms: number): Promise<Process[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const alive = await processesOf(marker);
    if (alive.length === 0 || Date.now() >= deadline) return alive;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * A run of an agent-controlled program — in the project of the suite.
 *
 * The project is the `cwd` of every run: the fail-closed isolation refuses a
 * run without a project, and the project of a run is the tree the launcher
 * approved.
 */
function run(
  command: string,
  args: string[],
  options: { timeoutMs?: number; input?: string; signal?: AbortSignal } = {},
): Promise<ProcessResult> {
  return (runner as ProcessRunner).run(command, args, { ...options, cwd: project });
}

/**
 * A run of an agent-controlled program under the policy of the project.
 *
 * The fail-closed runner: the run is refused unless the manifest of the
 * project is in force behind the launcher and the worktree of the run is
 * one the launcher approves.
 */
function runInProject(
  command: string,
  args: string[],
  options: { timeoutMs?: number; input?: string; signal?: AbortSignal } = {},
): Promise<ProcessResult> {
  return (projectRunner as ProcessRunner).run(command, args, { ...options, cwd: project });
}

/**
 * Whether the account of the agent may reach the project of the run.
 *
 * Measured, not assumed: the grant of the worktree is a fact of the machine,
 * and a machine whose grant the kernel refuses is a machine the scenarios of
 * the isolation cannot run on.
 */
async function projectIsReachable(program: ProcessRunner): Promise<boolean> {
  try {
    const result = await program.run('/bin/cat', [probeFile], { cwd: project });
    return result.code === 0 && result.stdout.includes('the probe of the project');
  } catch {
    return false;
  }
}

/**
 * Whether the launcher applies the policy of a project — measured.
 *
 * The capability is confirmed by a real run of the launcher, never by the
 * help of it: only a run shows that the manifest of the project is in force
 * behind it.
 */
async function projectPolicyOf(): Promise<boolean> {
  try {
    const isolation = await resolveProjectIsolation({ command: launcher, cwd: project });
    return isolation.state === 'active';
  } catch {
    return false;
  }
}

/** Whether the account may reach the project of the run. */
const projectReachable = runner === undefined ? false : await projectIsReachable(runner);

/** Whether the policy of the project is in force on this machine. */
const projectPolicy = runner === undefined ? false : await projectPolicyOf();

/**
 * A duration of systemd, in milliseconds.
 *
 * The answer of the manager of the machine is in the words of systemd
 * (`1min 30s`), and the words are parsed here: the bound the cleanup of
 * a scope has to stay under is worth a measurement.
 */
function durationInMs(text: string): number | undefined {
  const units: Record<string, number> = {
    us: 0.001,
    ms: 1,
    s: 1_000,
    min: 60_000,
    h: 3_600_000,
  };
  let total = 0;
  let found = false;
  for (const match of text.matchAll(/(\d+)(us|ms|s|min|h)/g)) {
    found = true;
    total += Number(match[1]) * (units[match[2]] ?? 0);
  }
  return found ? total : undefined;
}

/**
 * The stop timeout of a unit — the time a scope lives after the graceful
 * stop of it.
 *
 * It is the timeout of the manager of the machine (`DefaultTimeoutStopUSec`,
 * 90 s by default), and it is the bound the cleanup of a scope has to
 * stay under: a scope that waited for it was let go, not ended.
 */
const unitStopTimeoutMs = await (async (): Promise<number> => {
  try {
    const result = await nodeProcessRunner.run(
      '/usr/bin/systemctl',
      ['show', '--property=DefaultTimeoutStopUSec'],
      { timeoutMs: 10_000 },
    );
    if (result.code === 0) {
      const measured = durationInMs(result.stdout.trim());
      if (measured !== undefined && measured > 0) return measured;
    }
  } catch {
    // The manager of the machine is not there: the default of systemd is
    // the bound.
  }
  return 90_000;
})();

/**
 * A program that keeps running, with the marker in its own arguments.
 *
 * The shell keeps the marker as its \$0, so the command line of the process
 * that is really running holds it.
 */
function sleeper(marker: string, stubborn = false): [string, string[]] {
  return [
    '/bin/sh',
    [
      '-c',
      stubborn ? 'trap "" TERM; while :; do sleep 1; done' : 'while :; do sleep 1; done',
      marker,
    ],
  ];
}
describe('the account of the agent is installed', () => {
  it.skipIf(process.platform !== 'linux' || launcher !== undefined || !required)(
    'on this machine',
    () => {
      // The job that asks for the scenario gets a failure, not a skip: the
      // isolation of the machine is not checked at all without the launcher.
      expect(launcher, 'the launcher of the agent account is not installed').toBeDefined();
    },
  );
});

/**
 * The machine of the isolation — the facts the scenarios need.
 *
 * The job that asks for them wants a FAILURE, not a skip: a security job
 * that goes green because it skipped what it had to check is not a security
 * job. The facts are asked before the scenarios, and the job fails when one
 * of them does not hold.
 */
describe('the machine of the isolation', () => {
  it.skipIf(!required || process.platform !== 'linux')('has the launcher of the account', () => {
    expect(launcher, 'the launcher of the agent account is not installed').toBeDefined();
  });

  it.skipIf(!required || process.platform !== 'linux')('has the runner of the account', () => {
    expect(runner, 'the runner of the account of the agent is not there').toBeDefined();
  });

  it.skipIf(!required || process.platform !== 'linux')(
    'lets the account reach the project of the run',
    () => {
      // The grant of the worktree is a fact of the machine, and a machine
      // whose grant the kernel refuses is a machine the isolation does not
      // hold on.
      expect(projectReachable, 'the account of the agent cannot read the project').toBe(true);
    },
  );

  it.skipIf(!required || process.platform !== 'linux')(
    'has the policy of the project in force',
    () => {
      // The manifest of the project is applied by the launcher: without it
      // the runs of the machine are UID-only, and the fail-closed mode
      // refuses them.
      expect(projectPolicy, 'the launcher does not apply the manifest of the project').toBe(true);
    },
  );

  it.skipIf(!required || process.platform !== 'linux')(
    'has the session API of the launcher',
    () => {
      // The lifecycle of a run belongs to the scope of the session: without
      // the API the stop of a run reaches the group of the processes only,
      // and a descendant that left that group survives. The mandatory job
      // checks the whole lifecycle, so it needs the API.
      expect(sessionApi, 'the launcher of the agent account has no session API').toBe(true);
    },
  );

  it.skipIf(!required || process.platform !== 'linux')(
    'has the hard stop of a scope in the launcher',
    () => {
      // The default lifecycle of a run needs BOTH verbs of the launcher:
      // the session API and the hard stop of a scope. Without the hard
      // stop the graceful stop of a scope waits for the own timeout of
      // the unit, and the escalation of a stop reaches the group of the
      // processes only — a descendant that left the group outlives the
      // run, and the agent-controlled runs of such a machine are refused.
      expect(hardStop, 'the launcher of the agent account cannot kill a scope').toBe(true);
    },
  );

  it.skipIf(!required || process.platform !== 'linux')('has an approved worktree', async () => {
    // The verdict of the operator: the launcher reads the sudo rules of the
    // agent only for a caller that may read them, and that caller is root.
    const verdict = await diagnoseWorktree(project, { command: launcher, runner: asRoot });

    expect(verdict.approved, verdict.failures.join('; ')).toBe(true);
  });
});
describe.skipIf(process.platform !== 'linux' || (runner === undefined && !required))(
  'the account of the agent (Linux)',
  () => {
    it('has the runner of the account', () => {
      // The job that asks for the scenario wants a failure, not a skip:
      // the scenarios below are the account of the agent, and without a
      // runner there is nothing to run them with.
      expect(runner, 'the runner of the account of the agent is not there').toBeDefined();
    });
    it('runs the program as the agent, not as the developer', async () => {
      const uid = await run('/usr/bin/id', ['-u']);
      const gid = await run('/usr/bin/id', ['-g']);

      expect(uid.code).toBe(0);
      expect(gid.code).toBe(0);
      // The concrete uid of the account: the one the launcher names in its
      // own verdict, and not the one of the developer that started the run.
      const expected = probe?.expected?.uid ?? probe?.account?.uid;
      if (expected !== undefined) expect(uid.stdout.trim()).toBe(String(expected));
      expect(uid.stdout.trim()).not.toBe(String(process.getuid?.() ?? ''));
      // The account is unprivileged: a run as root is a run with more
      // rights, not with fewer.
      expect(Number.parseInt(uid.stdout.trim(), 10)).toBeGreaterThan(0);
      expect(Number.parseInt(gid.stdout.trim(), 10)).toBeGreaterThan(0);
    });

    it('keeps the argv, the stdin, the stderr and the exit code', async () => {
      const args = await run('/bin/echo', ['a b', 'c$d']);
      expect(args.stdout).toBe('a b c$d\n');

      const input = await run('/bin/cat', [], { input: 'through the stdin' });
      expect(input.stdout).toBe('through the stdin');

      const failure = await run('/bin/sh', [
        '-c',
        'printf out; printf the-stderr-of-the-program >&2; exit 42',
      ]);
      expect(failure.code).toBe(42);
      // The stdout of the run is the stdout of the program: the launcher
      // publishes its own diagnostics on the stderr, never on the stdout.
      expect(failure.stdout).toBe('out');
      // The stderr of the run is the stderr of the LAUNCH: the launcher
      // publishes the id of the session and its own facts on it — the
      // session id is read from there — so the stderr of the program is
      // IN the stream and not the whole of it.
      expect(failure.stderr).toContain('the-stderr-of-the-program');
    });

    it('runs the program in the directory of the run', async () => {
      const result = await run('/bin/sh', ['-c', 'pwd']);

      expect(result.code).toBe(0);
      // The tree the launcher approved is the tree the program runs in.
      expect(result.stdout.trim().endsWith(path.basename(project))).toBe(true);
    });

    it('cleans the group of the invocation up when the deadline passes', async () => {
      const marker = '10x-chat-deadline-marker';
      const result = await run(...sleeper(marker), { timeoutMs: 2_000 });

      expect(result.timedOut).toBe(true);
      expect(result.code).toBeNull();
      // The group of the invocation is gone: the cleanup is confirmed, so the
      // run does not report an orphan.
      expect(result.orphaned).toBeUndefined();
      expect(result.cleanupError).toBeUndefined();
      expect(await processesOf(marker)).toEqual([]);
    }, 30_000);

    it('kills a program that ignores the SIGTERM', async () => {
      // The escalation is a stop of its own: a program that ignores the
      // first signal does not keep the run pending.
      const marker = '10x-chat-stubborn-marker';
      const result = await run(...sleeper(marker, true), { timeoutMs: 2_000 });

      expect(result.timedOut).toBe(true);
      expect(result.orphaned).toBeUndefined();
      expect(result.cleanupError).toBeUndefined();
      expect(await processesOf(marker)).toEqual([]);
      // The scope is the evidence of the cleanup: the tree of the run is
      // gone and the scope says so — whatever the kill of the group
      // answered (the group holds the launcher of the run itself, a
      // process of the developer, which the account may not signal).
      if (scope) expect(result.sessionState).toBe('stopped');
    }, 30_000);

    it('does not run a program through its descriptor', async () => {
      // The descriptor does not survive the handover to the account: the
      // program is started by its path there.
      const result = await run('/proc/self/fd/3', ['hello']);

      expect(result.code).not.toBe(0);
    });

    it('runs a program of the shared toolchain that the agent may read', async () => {
      // The account runs the programs of the toolchain that is shared with
      // the agent: the file of the program is read by the account.
      const result = await run('/usr/bin/base64', ['-w0', '--', '/etc/hostname']);

      expect(result.code).toBe(0);
      expect(result.stdout.length).toBeGreaterThan(0);
    });

    it('cancels the run through the signal and leaves no process behind', async () => {
      const marker = '10x-chat-cancel-marker';
      const controller = new AbortController();
      // The run is cancelled while the program is running.
      setTimeout(() => controller.abort(), 1_000);

      const result = await run(...sleeper(marker), {
        signal: controller.signal,
        timeoutMs: 60_000,
      });

      expect(result.cancelled).toBe(true);
      // The tree of the launch is gone: the account stopped it, and the
      // processes of the launch are not there any more.
      expect(result.orphaned).toBeUndefined();
      expect(await processesOf(marker)).toEqual([]);
    }, 90_000);

    it.skipIf(!projectReachable && !required)(
      'reads the file that the account may reach',
      async () => {
        // The positive case: the account reads what the operator granted it.
        // Without it the negative cases below would hold for any reason.
        expect(projectReachable, 'the account of the agent cannot read the project').toBe(true);
        const result = await run('/bin/cat', [probeFile]);

        expect(result.code).toBe(0);
        expect(result.stdout).toContain('the probe of the project');
      },
    );

    it.skipIf(!projectReachable && !required)(
      'does not read the file of another developer',
      async () => {
        // A file of the developer in a tree the account may traverse: the
        // failure is the mode of the file, not the path of it.
        expect(projectReachable, 'the account of the agent cannot read the project').toBe(true);
        const file = path.join(fixtures, 'secret.txt');
        await writeFile(file, 'the secret of the developer\n', { mode: 0o600 });
        try {
          const result = await run('/bin/cat', [file]);

          // The account may not read what belongs to the developer.
          expect(result.stdout).not.toContain('the secret of the developer');
          expect(result.code).not.toBe(0);
        } finally {
          await rm(file, { force: true });
        }
      },
    );

    it.skipIf(!required && !projectPolicy)(
      'does not follow a symlink out of the tree of the project',
      async () => {
        // The target is outside the project and readable by anybody: the
        // block can only come from the policy of the project.
        expect(projectPolicy, 'the launcher does not apply the manifest of the project').toBe(true);
        const outside = await mkdtemp(path.join(os.tmpdir(), 'ten-x-chat-outside-'));
        const target = path.join(outside, 'secret.txt');
        await writeFile(target, 'the secret of the developer\n', { mode: 0o644 });
        const link = path.join(fixtures, 'link.txt');
        await symlink(target, link);
        try {
          const result = await runInProject('/bin/cat', [link]);

          expect(result.stdout).not.toContain('the secret of the developer');
          expect(result.code).not.toBe(0);
        } finally {
          await rm(link, { force: true });
          await rm(outside, { recursive: true, force: true });
        }
      },
      30_000,
    );

    it.skipIf(!required && !projectPolicy)(
      'runs in the project of the run when the launcher reads a manifest',
      async () => {
        // The manifest of the project and the root-owned host policy decide
        // what the agent may run — that is the configuration of the operator.
        expect(projectPolicy, 'the launcher does not apply the manifest of the project').toBe(true);
        const result = await runInProject('/usr/bin/id', ['-u']);

        expect(result.code).toBe(0);
        // The account still holds: the program of the model is not the
        // developer, with or without a manifest.
        expect(result.stdout.trim()).not.toBe(String(process.getuid?.() ?? ''));
        // The run says which isolation it really had.
        expect(result.isolationLevel).toBe('project');
      },
      30_000,
    );

    it('stops the whole tree of the run', async () => {
      // The lifecycle of a run belongs to the scope of the session of the
      // launcher: the scope holds the whole tree of the run, and the group
      // of the processes does not hold a descendant that called setsid().
      // With the session API the descendant is gone with the scope; without
      // it the stop reaches the group only, and the limit is a limit and
      // not a promise.
      const marker = '10x-chat-setsid-marker';
      // The output of the descendant goes to /dev/null: a descendant that
      // holds the pipe of the run keeps the run waiting for an answer
      // that never comes, and that is a limit of the capture.
      const script = [
        `/usr/bin/setsid /bin/sh -c 'while :; do sleep 1; done' ${marker} >/dev/null 2>&1 &`,
        'sleep 0.5',
      ].join('\n');
      const result = await run('/bin/sh', ['-c', script]);

      expect(result.code).toBe(0);
      // The group of the invocation is gone: the stop reached it.
      expect(result.orphaned).toBeUndefined();

      const alive = await waitForProcesses(marker, scope ? 5_000 : 0);
      if (required) {
        // The mandatory job checks the whole lifecycle: the scope of the
        // session owns the whole tree, so the descendant that left the group
        // of the processes is gone with the scope. A job that measured the
        // limit instead of the property would pass on a launcher that cannot
        // stop a run at all.
        expect(sessionApi, 'the launcher of the agent account has no session API').toBe(true);
        expect(hardStop, 'the launcher of the agent account cannot kill a scope').toBe(true);
        expect(result.sessionState).toBe('stopped');
        expect(alive).toEqual([]);
      } else if (scope) {
        // The scope owns the whole tree: the descendant that left the group
        // is gone with the scope, and the state after the stop is the
        // evidence — `unknown` is never a cleanup.
        expect(result.sessionState).toBe('stopped');
        expect(alive).toEqual([]);
      } else {
        // The descendant left the group: the stop of the invocation does
        // not reach it. The limit is measured here, not promised.
        expect(alive.length).toBeGreaterThan(0);

        // The descendant is stopped through the account: the developer may
        // not signal a process of the account of the agent.
        for (const process of alive) {
          await run('/bin/kill', ['-KILL', String(process.pid)]);
        }
      }
    }, 60_000);

    it.skipIf(process.platform !== 'linux' || launcher === undefined)(
      'the scope of the session outlives the group of the invocation',
      async () => {
        // The scenario of the defect: the leader of the run ends quickly,
        // the group of the processes is gone with it, and the scope is
        // still there — a descendant that called setsid() and ignores the
        // SIGTERM is in the scope, not in the group.
        //
        // The group and the scope are two units of the cleanup: the death
        // of the group must neither cancel the escalation nor end the
        // lifecycle of the run.
        const marker = '10x-chat-scope-outlives-marker';
        // The quotes of the inner shell are the double ones: the outer
        // shell gives the script to the inner one as a single word, and
        // the inner one reads the empty action of the trap.
        const stubborn = "trap '' TERM; while :; do sleep 1; done";
        const script = [
          `/usr/bin/setsid /bin/sh -c "${stubborn}" ${marker} >/dev/null 2>&1 &`,
          'sleep 0.5',
        ].join('\n');
        const started = Date.now();
        const result = await run('/bin/sh', ['-c', script], { timeoutMs: 60_000 });

        // The run ended on its own: the leader of it is gone, and the
        // group of the invocation with it.
        expect(result.timedOut).toBe(false);
        expect(result.code).toBe(0);

        if (scope) {
          // The strong property: the scope is the unit of the cleanup, and
          // the death of the group did not end it. The hard stop of the
          // scope reached the descendant that left the group of the
          // processes, and the state AFTER it is the evidence.
          expect(result.sessionState).toBe('stopped');
          expect(result.cleanupError).toBeUndefined();
          expect(result.orphaned).toBeUndefined();
          const alive = await waitForProcesses(marker, 5_000);
          expect(alive).toEqual([]);
          // The cleanup happened BEFORE the own stop timeout of the unit:
          // the scope did not wait for the natural end of the graceful
          // stop, the hard stop ended it.
          expect(Date.now() - started).toBeLessThan(unitStopTimeoutMs);
        } else {
          // The launcher has no scope that the stop of the run can reach:
          // either it has no session API at all, or it cannot kill a scope
          // — and the default lifecycle refuses the second one. The stop
          // of the run reaches the group of the processes only, and the
          // descendant that left it outlives the run.
          expect(result.lifecycleLevel).toBe('group');
          const alive = await waitForProcesses(marker, 0);
          expect(alive.length).toBeGreaterThan(0);
          for (const process of alive) {
            await run('/bin/kill', ['-KILL', String(process.pid)]);
          }
        }
      },
      180_000,
    );

    it.skipIf(process.platform !== 'linux' || launcher === undefined || !hardStop)(
      'the scope of the session ends the descendant that left the group',
      async () => {
        // The strong property of the lifecycle of a run: the scope of the
        // session owns the whole tree, so a descendant that called setsid()
        // and ignores the SIGTERM goes with the scope — and the state AFTER
        // the kill is the evidence of the cleanup.
        //
        // The scenario needs the hard stop of a scope from the launcher
        // (agent-isolation): without that verb the property is not
        // reachable, and the scenario below measures the limit instead.
        const marker = '10x-chat-stubborn-setsid-marker';
        // The quotes of the inner shell are the double ones: the outer
        // shell gives the script to the inner one as a single word, and
        // the inner one reads the empty action of the trap.
        const stubborn = "trap '' TERM; while :; do sleep 1; done";
        const script = [
          `/usr/bin/setsid /bin/sh -c "${stubborn}" ${marker} >/dev/null 2>&1 &`,
          'sleep 30',
        ].join('\n');
        const result = await run('/bin/sh', ['-c', script], { timeoutMs: 2_000 });

        expect(result.timedOut).toBe(true);
        // The scope was force-killed by the launcher: the whole tree of the
        // run is gone with it, the descendant that left the group of the
        // processes included, and nothing is left unconfirmed.
        expect(result.sessionState).toBe('stopped');
        expect(result.cleanupError).toBeUndefined();
        expect(result.orphaned).toBeUndefined();

        const alive = await waitForProcesses(marker, 5_000);
        expect(alive).toEqual([]);
      },
      90_000,
    );

    it.skipIf(process.platform !== 'linux' || launcher === undefined || hardStop)(
      'measures the limit of a launcher that has no hard stop of a scope',
      async () => {
        // The most dangerous cleanup of the runner, in one scenario: a
        // descendant that LEFT the group of the processes and ignores
        // the SIGTERM.
        //
        // The group of the processes does not hold that descendant, and
        // the graceful stop of the scope waits for the own timeout of the
        // unit before the kernel kills what is left — so the cleanup of the
        // run cannot be confirmed. The run must SAY so: a run that claims a
        // confirmed cleanup it does not have is the defect this scenario
        // is about. The hard stop of a scope is the business of the
        // launcher (agent-isolation), not of this adapter: a launcher that
        // has no such verb leaves the guarantee of the lifecycle of a run
        // UNMET, and the scenario measures that limit instead of pretending
        // the property holds.
        const marker = '10x-chat-stubborn-setsid-marker';
        // The quotes of the inner shell are the double ones: the outer
        // shell gives the script to the inner one as a single word, and
        // the inner one reads the empty action of the trap.
        const stubborn = "trap '' TERM; while :; do sleep 1; done";
        const script = [
          `/usr/bin/setsid /bin/sh -c "${stubborn}" ${marker} >/dev/null 2>&1 &`,
          'sleep 30',
        ].join('\n');
        const result = await run('/bin/sh', ['-c', script], { timeoutMs: 2_000 });

        expect(result.timedOut).toBe(true);
        if (sessionApi) {
          // The default lifecycle of a run needs BOTH verbs of the
          // launcher: the session API and the hard stop of a scope. This
          // launcher has the API and not the verb, so the run of an
          // agent-controlled program is REFUSED before the program starts:
          // the graceful stop of a scope waits for the own timeout of the
          // unit and the escalation of a stop reaches the group of the
          // processes only, so a descendant that left the group would
          // outlive a cancelled run.
          const refused = createAgentAccountRunner({
            command: launcher,
            isolation: 'uid-only',
            lifecycle: 'session',
          });
          await expect(refused.run('/bin/sh', ['-c', 'sleep 30'])).rejects.toThrow(
            /hard stop of a scope/,
          );
        }
        // The group of the processes is not the scope: the run says which
        // lifecycle it had, and it is not the one that reaches the whole
        // tree.
        expect(result.lifecycleLevel).toBe('group');

        // The descendant is measured, not promised: it left the group and
        // it ignores the SIGTERM, so the stop of the run does not reach
        // it.
        const alive = await waitForProcesses(marker, 0);
        expect(alive.length).toBeGreaterThan(0);

        // The developer may not signal a process of the account: the
        // descendant is stopped through the account.
        for (const process of alive) {
          await run('/bin/kill', ['-KILL', String(process.pid)]);
        }
      },
      90_000,
    );
    it('asks the launcher about the worktree of the run', async () => {
      // The verdict of the launcher is a diagnostic: it says whether the
      // account may reach the tree, and 10x-chat reports it as it is.
      const verdict = await diagnoseWorktree(project, { command: launcher });

      expect(verdict.approved || verdict.failures.length > 0).toBe(true);
    });

    it('says that a cut answer is not an answer', async () => {
      // The output of a program that writes more than the limit of the runner
      // is cut, and the cut is said: a partial answer is not a valid one.
      const size = MAX_CAPTURE_BYTES + 4096;
      const result = await run('/bin/sh', ['-c', `head -c ${size} /dev/zero | tr '\\0' 'x'`]);

      expect(result.truncated).toBe(true);
      expect(result.stdout.length).toBeLessThanOrEqual(MAX_CAPTURE_BYTES);
    }, 60_000);
  },
);

/**
 * The trust of the CLI of the backend.
 *
 * The CLI of the backend runs under the account of the agent, and the home
 * of that account holds the token of the ChatGPT account: a program that
 * the account itself owns is not a program to run — the account may
 * replace it between the check of the trust and the run of the program.
 *
 * The scenario needs the account of the agent and the rights of the
 * operator: it is the job of the isolation that has them.
 */
describe('the trust of the CLI of the backend', () => {
  it.skipIf(!required || process.platform !== 'linux')(
    'refuses a CLI that the account of the agent owns',
    async () => {
      const file = path.join(fixtures, 'chatgpt-use');
      await writeFile(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      // The file belongs to the account of the agent: it is the third party
      // the check of the trust is about.
      const owned = await asRoot.run('/usr/bin/chown', ['agent:agent', file]);

      expect(owned.code).toBe(0);

      const calls: string[][] = [];
      const runner: ProcessRunner = {
        run: async (_command, args) => {
          calls.push(args);
          return { code: 0, stdout: '', stderr: '', timedOut: false };
        },
      };
      const backend = createChatgptUseBackend({ runner, command: file });

      const outcome = await backend.ask({ requestId: 'req-1', prompt: 'hello' });

      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.failure.kind).toBe('unavailable');
      expect(outcome.failure.submission).toBe('not_submitted');
      expect(outcome.failure.message).toMatch(/may be replaced/);
      // Not one call of the CLI: not the request, not the probe of the
      // version — the trust is settled before the program is asked
      // anything.
      expect(calls).toEqual([]);
    },
    30_000,
  );
});
