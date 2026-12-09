import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AIMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';
import { createAgentAccountRunner } from '../../src/backend/agent-account-runner.js';
import { createAgentAccountScopes } from '../../src/backend/agent-account-scopes.js';
import { probeAgentAccount } from '../../src/backend/launcher-client.js';
import type { CodingAgentOutcome } from '../../src/coding-agent/contract.js';
import {
  createDeepAgentsCodingAgent,
  DEEPAGENTS_RUNTIME,
} from '../../src/coding-agent/deepagents.js';
import {
  createWorkflowContext,
  resumeWorkflow,
  stopWorkflow,
} from '../../src/workflow/orchestrator.js';
import { loadWorkflow, saveWorkflow, WorkflowNotFoundError } from '../../src/workflow/store.js';
import type { WorkflowRecord } from '../../src/workflow/types.js';
import { REPO_ROOT } from './helpers.js';
import { ScriptedModel } from './scripted-model.js';

/**
 * The lifecycle of a run of the agent, with the REAL launcher.
 *
 * The pieces of the protocol of a run only work TOGETHER: the runtime of
 * DeepAgents builds the sandbox, the launcher runs the commands of the model
 * under the account of the agent and publishes the scope of the run, the
 * scope is written down WHILE the turn runs, the checkpointer of LangGraph
 * keeps the thread in SQLite, the recovery of an interrupted turn has to find
 * that turn, and a stop has to confirm the end of every scope.
 *
 * A unit test with a fake for every piece proves that every piece works
 * ALONE. This scenario runs the real runtime, the real checkpointer, the
 * real launcher, the real sandbox and the real git of the worktree — with a
 * deterministic model, so that the scenario needs no LLM and no network.
 *
 * It runs on Node and not on Bun: the checkpointer is over SQLite, and
 * SQLite is a native module that Bun cannot load. The machine of the
 * scenarios is the one of the job of the account of the agent: the launcher
 * is installed there, and the policy of the project is applied to it. The
 * suite does not skip itself when the machine cannot provide it: the job
 * wants the guarantee, not the attempt.
 */

/** The launcher of the account, when the machine has one. */
const probe = process.platform === 'linux' ? await probeAgentAccount() : undefined;
const launcher = probe?.installed === true ? probe.path : undefined;

/** Whether the scenarios of the lifecycle are REQUIRED. */
const required = (process.env.TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE_E2E ?? '') === '1';

/**
 * The CHECKOUT of the user of the scenarios — the repository that owns the
 * worktree of the workflow.
 *
 * The workflow of an Issue never works in the checkout of the user: it works
 * in a worktree of it. The two trees are provisioned by the job — the
 * operator authorizes the worktree, because the launcher approves a worktree
 * it has prepared for the account of the agent.
 */
const checkout = (process.env.TEN_X_CHAT_LIFECYCLE_E2E_CHECKOUT ?? '').trim();

/** The WORKTREE of the workflow of the scenarios — a linked worktree of it. */
const worktree = (process.env.TEN_X_CHAT_LIFECYCLE_E2E_WORKTREE ?? '').trim();

/** The runner of the account with the policy of a project — the production one. */
const projectRunner =
  launcher === undefined
    ? undefined
    : createAgentAccountRunner({ command: launcher, isolation: 'project', lifecycle: 'session' });

// The home of the workflows of the scenarios — the store of the records.
//
// It is made in the suite and not in the module: a suite that is skipped
// makes no directory and changes no environment of the process. The value of
// the variable before the suite is restored after it.
let home = '';

/** The home of the process before the suite — it is restored after it. */
const originalHome = process.env.TEN_X_CHAT_HOME;

/** The id of the workflow of the scenarios. */
const workflowId = 'issue-59-lifecycle';

/** The id of the workflow whose CLI died while the agent was working. */
const crashId = 'issue-59-lifecycle-crash';

/** The id of the workflow whose scope nobody can answer about. */
const unknownId = 'issue-59-lifecycle-unknown';

/** The id of the workflow whose interrupted turn wrote no scope down. */
const noScopeId = 'issue-59-lifecycle-no-scope';

/** The id of the workflow whose turn is in doubt and wrote no scope down. */
const doubtId = 'issue-59-lifecycle-doubt';

/** The id of the workflow whose CLI died in the handoff of the scope. */
const lostScopeId = 'issue-59-lifecycle-lost-scope';

/** The id of the workflow of the stop. */
const stopId = 'issue-59-lifecycle-stop';

/** The id of the workflow of the cleanup. */
const cleanupId = 'issue-59-lifecycle-cleanup';

/** The id of every workflow of the scenarios — the ledgers of the cleanup. */
const workflowIds = [
  workflowId,
  crashId,
  unknownId,
  noScopeId,
  doubtId,
  lostScopeId,
  stopId,
  cleanupId,
];

/**
 * The scope that the scenario made up — there is no such session in the
 * launcher, and there is nothing to stop.
 */
const madeUpScope = 'a-scope-nobody-can-answer-about';

/**
 * The residue of the turn of the scenario — a directory of THIS run.
 *
 * The suite never removes a directory it did not create: the worktree of the
 * scenarios is a tree of the user, and a `build/` that was there before the
 * suite is not its own to delete. The directory is named after the run, and
 * the git ignores it (the `build/` of the fixture), so the residue of the
 * turn is still a residue the git does not see.
 */
const residueName = `lifecycle-${process.pid}-${Date.now()}`;

/** The residue of the turn of the scenario — the file the model leaves. */
const residueDir = path.join(worktree, 'build', residueName);

/** The repository of the Issue — the remote of the checkout of the user. */
const repository = 'gazon1/10x-chat';

const exec = promisify(execFile);

/** Run git in a checkout and return what it says. */
async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

/** The text of a message — the history of the thread is read through it. */
function textOf(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  return typeof content === 'string' ? content : JSON.stringify(content);
}

/**
 * The coordinator of a run — the CLI of the workflow, as a process of its own.
 *
 * It runs the PRODUCTION workflow: the runtime of DeepAgents, the sandbox,
 * the launcher, the checkpointer of SQLite and the workflow itself. It is
 * spawned on Node — the checkpointer is over SQLite, and SQLite is a native
 * module that Bun cannot load.
 */
const coordinatorScript = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'the-coordinator.ts',
);

/** The loader of TypeScript — the same one the CLI of the scenarios runs on. */
const tsxLoader = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');

/** What the coordinator of a run tells the scenario. */
interface CoordinatorReport {
  /** The state of the workflow after the coordinator was done. */
  state?: string;
  /** The reason the workflow is blocked, when it is. */
  blocked?: string;
  /** The state of the scope of the dead run at the moment of every call. */
  observed: string[];
  /** The number of the calls of the model. */
  calls: number;
  /** The reason why the coordinator could not do its work. */
  error?: string;
}

/** The answer of a turn that ended — the words of its outcome. */
function wordsOf(outcome: CodingAgentOutcome): string {
  return `${outcome.kind}${outcome.message === undefined ? '' : `: ${outcome.message}`}`;
}

describe.skipIf(!required || process.platform !== 'linux')(
  'the lifecycle of a run of the agent (the real launcher)',
  () => {
    /** The commit the work of the workflow started at. */
    let baseSha = '';
    /** The branch of the worktree of the workflow. */
    let branch = '';
    /** The directory of the checkpoints of the runtime. */
    let checkpointDir = '';
    /** The thread of the workflow — the id of the checkpoint. */
    let threadId = '';
    /** The scope of the interrupted run — the unit of the cleanup. */
    let scopeId = '';
    /** The file the scope was written down to — the proof of the handoff. */
    let scopeFile = '';

    beforeAll(async () => {
      // The home of the scenarios is made HERE and not when the module is
      // read: a suite that is skipped makes no directory and changes no
      // environment of the process. The value before the suite is restored
      // after it.
      home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-lifecycle-'));
      process.env.TEN_X_CHAT_HOME = home;

      expect(
        projectRunner,
        'the machine has no launcher of the agent account with the policy of a project',
      ).toBeDefined();
      expect(checkout, 'the suite has no checkout of its own').not.toBe('');
      expect(worktree, 'the suite has no worktree of its own').not.toBe('');
      expect(existsSync(worktree), `the worktree ${worktree} is not there`).toBe(true);
      expect(probe?.sessionApi, probe?.problems.join('; ')).toBe(true);
      expect(probe?.hardStop, probe?.problems.join('; ')).toBe(true);

      // The remote of the checkout of the user: the workflow proves the
      // worktree with it, and the repository of the Issue is the remote.
      const remotes = await git(['remote'], checkout);
      if (!remotes.split('\n').includes('origin')) {
        await git(['remote', 'add', 'origin', `https://github.com/${repository}.git`], checkout);
      }

      // The worktree of the workflow is a LINKED worktree of the checkout of
      // the user: the workflow of an Issue never works in the checkout of the
      // user itself, and the git of the repository owns the worktrees.
      baseSha = await git(['rev-parse', 'HEAD'], worktree);
      branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], worktree);
      checkpointDir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-checkpoints-'));
      scopeFile = path.join(home, 'the-scope-of-the-run.json');

      // The `build/` of a previous run of the suite is an EMPTY directory
      // when the suite cleaned up after itself: it goes away here, so that
      // the worktree of the scenario is clean at its start. A `build/` that
      // holds anything else is the data of the user, and it stays.
      await rmdir(path.join(worktree, 'build')).catch(() => undefined);
    }, 120_000);

    afterAll(async () => {
      const cleanup = await cleanupOfTheSuite();
      const problems = [...cleanup.problems];

      // The residue of the interrupted turn is removed — the directory of
      // THIS run, and nothing else. A `build/` that holds something else is
      // the data of the user, and the suite does not touch it.
      //
      // The directories of the suite go away ONLY when the cleanup proved
      // that every run of the agent is over: a tree of processes that nobody
      // stopped may be writing in them, and the ledger of the workflows is
      // what a human needs to reach it.
      if (cleanup.known) {
        await rm(residueDir, { recursive: true, force: true });
        await rmdir(path.join(worktree, 'build')).catch(() => undefined);
        await rm(home, { recursive: true, force: true });
        await rm(checkpointDir, { recursive: true, force: true });
      } else {
        problems.push(
          'the runs of the agent could not be confirmed stopped — the home of the scenarios, the checkpoints of the runtime and the residue of the turn are left in place',
        );
      }

      // The environment of the process is the one of before the suite.
      if (originalHome === undefined) delete process.env.TEN_X_CHAT_HOME;
      else process.env.TEN_X_CHAT_HOME = originalHome;

      // A cleanup that failed is a failure of the suite: it is said here,
      // and not hidden behind a teardown that looks whole.
      if (problems.length > 0) {
        throw new Error(`the cleanup of the scenarios failed: ${problems.join('; ')}`);
      }
    });

    /** The number of the coordinators of the scenarios. */
    let coordinators = 0;

    /** The coordinators that were spawned — the registry of the cleanup. */
    const running = new Set<ChildProcess>();

    /**
     * The scopes that the ledgers do not hold — the runs whose scope was
     * published by the launcher and never written down.
     *
     * A scope that nobody wrote down is a tree of processes that the
     * workflow cannot reach: the recovery of the workflow asks no second
     * turn because of it. The suite knows that it is there, and the cleanup
     * asks the launcher about it — a human stops it the same way.
     */
    const lostScopes = new Set<string>();

    /**
     * Spawn the coordinator of a run — the CLI of the workflow, as a process
     * of its own.
     *
     * The coordinator runs the PRODUCTION workflow, and the scenario never
     * writes a scope of its own: the workflow writes the scope of its run
     * down, in the ledger of its operations. A scope that the scenario wrote
     * would prove nothing about the handoff of the real one.
     */
    function spawnCoordinator(config: Record<string, unknown>): {
      child: ChildProcess;
      /** What the coordinator said — the reason of a failure of the scenario. */
      noise: () => string;
      /** The report of the coordinator — it is written when the coordinator is done. */
      report: () => Promise<CoordinatorReport>;
    } {
      const index = coordinators++;
      const configPath = path.join(home, `the-coordinator-${index}.config.json`);
      const reportPath = path.join(home, `the-coordinator-${index}.report.json`);
      writeFileSync(configPath, `${JSON.stringify({ ...config, report: reportPath })}\n`, 'utf-8');
      const child = spawn(process.execPath, ['--import', tsxLoader, coordinatorScript], {
        cwd: REPO_ROOT,
        env: { ...process.env, TEN_X_CHAT_COORDINATOR_CONFIG: configPath },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      running.add(child);
      child.on('exit', () => running.delete(child));
      let noise = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        noise += chunk.toString();
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        noise += chunk.toString();
      });
      return {
        child,
        noise: () => noise,
        report: async () => {
          await ended(child);
          return JSON.parse(await readFile(reportPath, 'utf-8')) as CoordinatorReport;
        },
      };
    }

    /** Wait for a process to be gone. */
    function ended(child: ChildProcess): Promise<void> {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      return new Promise((resolve) => {
        child.on('exit', () => resolve());
      });
    }

    /**
     * The cleanup of the suite — the coordinators and the scopes of the runs.
     *
     * A scenario that failed leaves the CLI of the workflow behind, and it
     * holds a turn of the agent: the tree of the agent belongs to the
     * launcher, and the launcher is the only thing that can stop it. The
     * scopes are read out of the LEDGER of the workflows of the suite — the
     * scope of a run is written down by the workflow itself — and the state
     * AFTER the stop is the evidence of it.
     *
     * The problems are returned and not thrown: the caller says them in the
     * result of the suite, and a cleanup that failed is never hidden behind a
     * teardown that looks whole.
     */
    async function cleanupOfTheSuite(): Promise<{ problems: string[]; known: boolean }> {
      const problems: string[] = [];
      // Whether the scopes of the runs of the agent are KNOWN: a ledger that
      // cannot be read leaves a tree of processes that nobody may stop, and
      // the cleanup cannot claim that everything is over.
      let known = true;

      // The coordinators that are still alive.
      for (const child of running) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
      for (const child of running) {
        await ended(child).catch(() => undefined);
      }
      running.clear();

      if (launcher === undefined) return { problems, known };

      const scopes = createAgentAccountScopes({ command: launcher });
      const ids = new Set<string>();
      for (const id of workflowIds) {
        let stored: WorkflowRecord;
        try {
          stored = await loadWorkflow(id);
        } catch (error) {
          // A workflow that is not there is not a failure: the scenario that
          // writes it never ran. Any OTHER error is a failure of the
          // cleanup — the scopes of the workflow are unknown, and the tree of
          // the agent may be there.
          if (error instanceof WorkflowNotFoundError) continue;
          known = false;
          problems.push(
            `the ledger of the workflow ${id} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        for (const operation of stored.operations ?? []) {
          for (const scope of operation.scopes ?? []) ids.add(scope);
        }
      }
      for (const id of lostScopes) ids.add(id);
      // The scope of the run that was lost in the handoff: the ledger of
      // the workflow does not hold it, and the file of the scenario does.
      const lost = await readFile(path.join(home, 'the-scope-of-the-lost-run.txt'), 'utf-8')
        .then((text) => text.trim())
        .catch(() => '');
      if (lost !== '') ids.add(lost);
      for (const id of ids) {
        // A scope the scenario made up is a scope that is not there: there
        // is nothing to stop, and nobody is to blame for it.
        if (id === madeUpScope) continue;
        // A scope that is over is not a tree of the agent: `stopped` is
        // over. A scope in an UNKNOWN state is another thing: the launcher
        // could not say, and nobody may treat that as the end of a tree of
        // processes. The cleanup fails then — and the directories of the
        // suite stay in place, because a tree that nobody stopped may be
        // writing in them.
        const state = await scopes.state(id);
        if (state === 'stopped') continue;
        if (state === 'unknown') {
          known = false;
          problems.push(`the scope ${id} of a run of the agent is in an unknown state`);
          continue;
        }
        const stopped = await scopes.stop(id);
        if (stopped !== 'stopped') {
          known = false;
          problems.push(`the scope ${id} of a run of the agent is still '${stopped}'`);
        }
      }
      return { problems, known };
    }

    /**
     * Wait for a value to appear — the patience of the scenario.
     *
     * A coordinator that died before the value appeared is a failure of the
     * scenario, and not a value that never came.
     */
    async function waitFor(
      read: () => Promise<string>,
      what: string,
      child: ChildProcess,
    ): Promise<string> {
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const value = await read();
        if (value !== '') return value;
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(
            `${what} — the coordinator is gone (${child.exitCode ?? child.signalCode})`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`${what} — the deadline of the scenario passed`);
    }

    it('recovers a workflow whose CLI died while the agent was working', async () => {
      // The DANGEROUS case: the CLI of the workflow dies while the agent of
      // the account works, and the tree of the agent is still there. The
      // scope belongs to the launcher, and the launcher is the only thing
      // that can stop it now — the recovery of the workflow has to find the
      // scope, stop it, and only THEN look at the worktree.
      //
      // The CLI is a process of its own (`the-coordinator.ts`): it runs the
      // PRODUCTION workflow — the runtime of DeepAgents, the sandbox, the
      // launcher, the checkpointer of SQLite and the workflow itself — and
      // it is killed, not asked to stop. A scenario that stops the agent
      // itself before the recovery proves nothing: the scope would be over
      // before the workflow looks at it.
      //
      // The scope of the run is written down by the WORKFLOW: the launcher
      // publishes it, the runtime hands it over, and the workflow writes it
      // in the ledger of its operations. The scenario reads that ledger and
      // writes no scope of its own.
      const id = crashId;
      const now = new Date().toISOString();
      const record: WorkflowRecord = {
        version: 2,
        id,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${id}-i1`,
          },
        ],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            // The turn is an INTENT: the CLI is about to ask the agent. The
            // scope of the run is not there yet — the workflow writes it
            // down while the turn runs.
            state: 'intent',
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      // The CLI of the workflow starts the turn and works.
      const cli = spawnCoordinator({
        mode: 'run',
        home,
        launcher: launcher as string,
        checkout,
        worktree,
        checkpoints: checkpointDir,
        workflow: id,
        repository,
        baseSha,
        branch,
      });

      // The scope of the run is in the LEDGER of the operations, on the disk:
      // the handoff of the scope is DURABLE, and the ledger is where the
      // recovery of the workflow will look for it.
      const scopeOfTheDeadCli = await waitFor(
        async () => {
          const stored = await loadWorkflow(id).catch(() => undefined);
          const scopes = (stored?.operations ?? []).flatMap((operation) => operation.scopes ?? []);
          return scopes[0] ?? '';
        },
        `the workflow ${id} wrote no scope down`,
        cli.child,
      );
      expect(scopeOfTheDeadCli).not.toBe('');

      // The CLI DIES: the signal is not a request, and the process is gone
      // before it can stop anything.
      cli.child.kill('SIGKILL');
      await ended(cli.child);

      const scopes = createAgentAccountScopes({ command: launcher });

      // The scope of the dead CLI is ALIVE: the tree of the agent is still
      // there, and the launcher is the only thing that can stop it.
      const alive = Date.now() + 30_000;
      let state = await scopes.state(scopeOfTheDeadCli);
      while (state !== 'running' && Date.now() < alive) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        state = await scopes.state(scopeOfTheDeadCli);
      }
      expect(state, 'the scope of the dead CLI is not running').toBe('running');

      // The worktree is CLEAN: this scenario proves the order of the
      // recovery (stop → confirm → inspect → retry), and not the residue of
      // a turn — the residue has a scenario of its own.
      const residue = await exec('git', ['status', '--porcelain', '--ignored', '-z'], {
        cwd: worktree,
        maxBuffer: 8 * 1024 * 1024,
      });
      expect(residue.stdout, 'the worktree of the scenario is not clean').toBe('');

      // The recovery is a NEW process: it opens the same workflow of the same
      // store, and it knows nothing of the process that died.
      const resume = spawnCoordinator({
        mode: 'resume',
        home,
        launcher: launcher as string,
        checkout,
        worktree,
        checkpoints: checkpointDir,
        workflow: id,
        repository,
        baseSha,
        branch,
        scope: scopeOfTheDeadCli,
      });
      const report = await resume.report();
      expect(report.error ?? '', `the coordinator said: ${resume.noise()}`).toBe('');

      // The recovery goes THROUGH the gate of the scope and stops there. The
      // command of the interrupted turn started and did not end, and a
      // command that nobody can account for may have had an effect outside
      // of the worktree: the turn is NOT asked again — the workflow does not
      // repeat a command that nobody can account for — and a human decides
      // what the command did. The words of the block are the proof that the
      // recovery went through the gate of the scope AND read the ledger of
      // the commands: a workflow that could not stop the scope never gets
      // that far, and a workflow that does not know what its commands did
      // never asks the turn again.
      expect(report.state).toBe('blocked');
      expect(report.blocked ?? '').toMatch(/interrupted in the middle of a command/);
      expect(report.blocked ?? '').not.toMatch(/scope/);

      // The scope of the dead CLI is stopped: the launcher says so, and the
      // tree of the agent is not there any more.
      expect(await scopes.state(scopeOfTheDeadCli)).toBe('stopped');

      // And NO second agent started: the model was never called, so the
      // workflow did not ask the turn again beside a command it cannot
      // account for.
      expect(report.calls).toBe(0);
      expect(report.observed).toEqual([]);
    }, 300_000);

    it('blocks the recovery when the launcher cannot confirm the scope', async () => {
      // `unknown` is never `stopped`: a scope that nobody can ask about leaves
      // the workflow in doubt, and a workflow in doubt does not start a
      // second agent in a worktree that another agent may still work in.
      //
      // The launcher of this scenario is not there: the answer of the
      // launcher is the only evidence that the tree of the agent is gone,
      // and a launcher that cannot answer proves nothing.
      const id = unknownId;
      const now = new Date().toISOString();
      const unknownScope = madeUpScope;
      const record: WorkflowRecord = {
        version: 2,
        id,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${id}-i1`,
          },
        ],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'started',
            scopes: [unknownScope],
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      const resume = spawnCoordinator({
        mode: 'resume',
        home,
        // The launcher of the account is not there: the scopes cannot be
        // asked, and nobody can say that the agent is stopped.
        launcher: path.join(home, 'there-is-no-launcher-here'),
        checkout,
        worktree,
        checkpoints: checkpointDir,
        workflow: id,
        repository,
        baseSha,
        branch,
        scope: unknownScope,
      });
      const report = await resume.report();
      expect(report.error ?? '', `the coordinator said: ${resume.noise()}`).toBe('');

      // The workflow is blocked: the scope of the interrupted turn is in a
      // state that nobody can confirm.
      expect(report.state).toBe('blocked');
      expect(report.blocked ?? '').toMatch(/unknown state/);

      // The SECOND AGENT DID NOT START: the model of the resume was never
      // called. The workflow reconciled the scope of the interrupted turn
      // first, and the scope it could not confirm is what stops it.
      expect(report.calls).toBe(0);
      expect(report.observed).toEqual([]);
    }, 300_000);

    it('does not start a second agent when the interrupted turn wrote no scope down', async () => {
      // The WINDOW between the side effect and its receipt: the CLI of the
      // workflow died after the turn started and before the scope of the run
      // was written down. The launcher may have started a command whose
      // scope nobody holds, and the ABSENCE of a scope is not a proof that
      // the agent is stopped — the recovery asks no second turn.
      const id = noScopeId;
      const now = new Date().toISOString();
      const record: WorkflowRecord = {
        version: 2,
        id,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${id}-i1`,
          },
        ],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            // The turn NEVER ENDED, and it wrote no scope down: nobody may
            // say that the agent of the workflow is stopped.
            state: 'started',
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      const resume = spawnCoordinator({
        mode: 'resume',
        home,
        launcher: launcher as string,
        checkout,
        worktree,
        checkpoints: checkpointDir,
        workflow: id,
        repository,
        baseSha,
        branch,
      });
      const report = await resume.report();
      expect(report.error ?? '', `the coordinator said: ${resume.noise()}`).toBe('');

      // The workflow is blocked: it cannot prove that the agent of the
      // interrupted turn is stopped.
      expect(report.state).toBe('blocked');
      expect(report.blocked ?? '').toMatch(/no scope down/);

      // The SECOND AGENT DID NOT START: the model of the recovery was never
      // called. A second agent never works in a worktree that another agent
      // may still work in.
      expect(report.calls).toBe(0);
      expect(report.observed).toEqual([]);
    }, 300_000);

    it('does not start a second agent when the turn in doubt wrote no scope down', async () => {
      // The turn that nobody can say anything about: it may have reached the
      // model, and nobody can say that the agent of the workflow is stopped.
      // The ABSENCE of a scope is not a proof — the launcher may have
      // started a command whose scope nobody holds.
      const id = doubtId;
      const now = new Date().toISOString();
      const record: WorkflowRecord = {
        version: 2,
        id,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${id}-i1`,
          },
        ],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            // The turn is in doubt: nobody can say how far it got, and it
            // wrote no scope down.
            state: 'unknown',
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      const resume = spawnCoordinator({
        mode: 'resume',
        home,
        launcher: launcher as string,
        checkout,
        worktree,
        checkpoints: checkpointDir,
        workflow: id,
        repository,
        baseSha,
        branch,
      });
      const report = await resume.report();
      expect(report.error ?? '', `the coordinator said: ${resume.noise()}`).toBe('');

      // The workflow is blocked: it cannot prove that the agent of the turn
      // in doubt is stopped.
      expect(report.state).toBe('blocked');
      expect(report.blocked ?? '').toMatch(/no scope down/);

      // The SECOND AGENT DID NOT START: the model of the recovery was never
      // called.
      expect(report.calls).toBe(0);
      expect(report.observed).toEqual([]);
    }, 300_000);

    it('does not start a second agent when the scope of the run was never written down', async () => {
      // The WINDOW between the side effect and its receipt: the launcher
      // created the scope of the run and published its id, and the CLI of the
      // workflow died BEFORE the durable write of the record. The scope is
      // REAL — the launcher holds it — and the ledger of the workflow holds
      // no scope: the recovery has nothing to stop, and it asks no second
      // turn.
      //
      // The scope comes from the REAL launcher and the handoff is the
      // PRODUCTION one: the workflow hands its own `onScope` to the runtime,
      // and the coordinator dies in it. The scenario writes no record of its
      // own — it reads the ledger of the workflow.
      const id = lostScopeId;
      const now = new Date().toISOString();
      const record: WorkflowRecord = {
        version: 2,
        id,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${id}-i1`,
          },
        ],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            // The turn is an INTENT: the CLI is about to ask the agent.
            state: 'intent',
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      // The file where the coordinator writes the id of the scope before it
      // dies: the scenario reads it there, and the launcher is asked about
      // that scope.
      const scopeFile = path.join(home, 'the-scope-of-the-lost-run.txt');
      const cli = spawnCoordinator({
        mode: 'run',
        home,
        launcher: launcher as string,
        checkout,
        worktree,
        checkpoints: checkpointDir,
        workflow: id,
        repository,
        baseSha,
        branch,
        crashOnScope: scopeFile,
      });

      // The launcher published the scope of the run, and the CLI of the
      // workflow died in the handoff of it.
      const lostScope = await waitFor(
        async () => readFile(scopeFile, 'utf-8').catch(() => ''),
        `the workflow ${id} published no scope`,
        cli.child,
      );
      expect(lostScope).not.toBe('');
      await ended(cli.child);
      // The scope is registered in the cleanup of the suite: the ledger of
      // the workflow does not hold it, and the suite knows that it is there.
      lostScopes.add(lostScope.trim());

      // The LEDGER holds no scope: the durable write never happened.
      const stored = await loadWorkflow(id);
      const scopes = (stored.operations ?? []).flatMap((operation) => operation.scopes ?? []);
      expect(scopes).toEqual([]);

      // The scope of the lost run is ALIVE: the launcher started the command
      // of the agent, and nobody wrote the id of its scope down. The
      // protocol of the launcher has no handshake for this — the launcher
      // starts the program right after it publishes the id — so the tree of
      // the agent is out of the reach of the workflow.
      const scopesOfTheLauncher = createAgentAccountScopes({ command: launcher });
      expect(await scopesOfTheLauncher.state(lostScope.trim())).toBe('running');

      // The recovery is a NEW process: it opens the same workflow of the
      // same store, and it knows nothing of the process that died.
      const resume = spawnCoordinator({
        mode: 'resume',
        home,
        launcher: launcher as string,
        checkout,
        worktree,
        checkpoints: checkpointDir,
        workflow: id,
        repository,
        baseSha,
        branch,
      });
      const report = await resume.report();
      expect(report.error ?? '', `the coordinator said: ${resume.noise()}`).toBe('');

      // The workflow is BLOCKED: the turn may still be running, and nobody
      // wrote its scope down.
      expect(report.state).toBe('blocked');
      expect(report.blocked ?? '').toMatch(/no scope down/);

      // The SECOND AGENT DID NOT START: nobody may ask a second turn while
      // the fate of the first one is unknown.
      expect(report.calls).toBe(0);
      expect(report.observed).toEqual([]);

      // The tree of the agent is stopped by HAND: the workflow cannot reach
      // it — nobody wrote its scope down. The launcher is the only thing
      // that can stop it, and a human asks it.
      expect(await scopesOfTheLauncher.stop(lostScope.trim())).toBe('stopped');
    }, 300_000);

    it('cleans a run of the agent that is still working', async () => {
      // The cleanup of the suite is the last thing that stands between a
      // scenario that failed and a background agent: the CLI of the workflow
      // is killed and the scope of its run is stopped through the launcher.
      // A teardown that only removes the files of the scenario leaves a tree
      // of the agent running in a tree that is gone.
      const id = cleanupId;
      const now = new Date().toISOString();
      const record: WorkflowRecord = {
        version: 2,
        id,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: `https://github.com/${repository}/issues/59`,
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${id}-i1`,
          },
        ],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'intent',
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      const cli = spawnCoordinator({
        mode: 'run',
        home,
        launcher: launcher as string,
        checkout,
        worktree,
        checkpoints: checkpointDir,
        workflow: id,
        repository,
        baseSha,
        branch,
      });

      // The scope of the run is in the LEDGER of the workflow: the workflow
      // wrote it down, and the cleanup reads it there.
      const scope = await waitFor(
        async () => {
          const stored = await loadWorkflow(id).catch(() => undefined);
          const scopes = (stored?.operations ?? []).flatMap((operation) => operation.scopes ?? []);
          return scopes[0] ?? '';
        },
        `the workflow ${id} wrote no scope down`,
        cli.child,
      );
      expect(scope).not.toBe('');

      const scopes = createAgentAccountScopes({ command: launcher });
      expect(await scopes.state(scope)).toBe('running');

      // The cleanup: the CLI of the workflow is gone, and the scope of its
      // run is stopped — the state AFTER the stop is the evidence.
      const cleanup = await cleanupOfTheSuite();
      expect(cleanup.problems).toEqual([]);
      // The scopes of the runs of the agent are known, and every one of them
      // is over: the cleanup may say so.
      expect(cleanup.known).toBe(true);
      expect(await scopes.state(scope)).toBe('stopped');
      await ended(cli.child);
      expect(cli.child.exitCode !== null || cli.child.signalCode !== null).toBe(true);
    }, 300_000);

    it('runs a turn in the sandbox and hands the scope of the run over', async () => {
      const model = new ScriptedModel((call) => {
        if (call !== 1) return new AIMessage({ content: 'the work is done' });
        // The command of the model: it leaves a residue that the git ignores
        // and waits, so that the turn is interrupted while it runs.
        return new AIMessage({
          content: '',
          tool_calls: [
            {
              name: 'execute',
              args: {
                // The paths are absolute: the PATH of the agent is the one
                // of the launcher, and a scenario that depends on the PATH
                // of a machine is a scenario that fails for the wrong reason.
                command: `/bin/mkdir -p build/${residueName} && echo residue > build/${residueName}/residue.txt && /bin/sleep 300`,
              },
              id: 'call-of-the-scenario',
            },
          ],
        });
      });
      const runtime = await createDeepAgentsCodingAgent({
        model,
        runner: projectRunner as NonNullable<typeof projectRunner>,
        checkpointDir,
      });
      const session = await runtime.start(
        {
          workflowId,
          repository,
          worktree,
          baseCommit: baseSha,
          runtimeVersion: DEEPAGENTS_RUNTIME,
        },
        'the task of the run',
      );
      threadId = session.threadId;

      // The DURABLE handoff of the scope: the runtime waits for the answer
      // of the write — a scope that nobody holds is a tree nobody could stop.
      let arrived: (id: string) => void = () => undefined;
      const scopeArrived = new Promise<string>((resolve) => {
        arrived = resolve;
      });
      const controller = new AbortController();
      const turn = session.run({
        invocationId: `${threadId}-i1`,
        prompt: 'leave the residue of the turn',
        signal: controller.signal,
        onScope: async (id: string): Promise<void> => {
          await writeFile(scopeFile, id, 'utf-8');
          arrived(id);
        },
      });

      // The turn is read in the background: the end of it is the answer of the
      // scenario when the scope never comes.
      const iterator = turn[Symbol.asyncIterator]();
      const ended = (async (): Promise<CodingAgentOutcome> => {
        for (;;) {
          const step = await iterator.next();
          if (step.done) return step.value as CodingAgentOutcome;
        }
      })();

      // The scope of the run is published by the launcher BEFORE the command
      // of the model starts. A turn that ends before it is a turn that never
      // reached the launcher — and the words of its outcome say why.
      const first = await Promise.race([
        scopeArrived.then((id) => ({ scope: id })),
        ended.then((outcome) => ({ outcome })),
      ]);
      if ('outcome' in first) {
        throw new Error(
          `the turn ended before the scope of the run arrived: ${wordsOf(first.outcome)}`,
        );
      }
      scopeId = first.scope;
      expect(scopeId).not.toBe('');
      expect((await readFile(scopeFile, 'utf-8')).trim()).toBe(scopeId);

      // The residue of the turn is on the disk before the turn is cut off:
      // the turn is interrupted WHILE it works, not before it starts.
      const residue = path.join(residueDir, 'residue.txt');
      const deadline = Date.now() + 60_000;
      while (!existsSync(residue) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(existsSync(residue), 'the command of the model did not leave its residue').toBe(true);

      // The interruption: the turn is cut off while its command runs, and
      // the runtime is closed — the checkpointer of the thread is released.
      controller.abort();
      await ended;
      await runtime.close();
    }, 300_000);

    it('does the work: a real edit and a real test command in the worktree', async () => {
      // The two things a coding agent does: it WRITES a file and it RUNS a
      // command. Both go through the sandbox of the account of the agent (the
      // filesystem tools of the runtime and the shell of the launcher), so the
      // scenario proves that the work of the model is really done in the
      // worktree of the workflow and not in the process that asked for it.
      const dir = `the-work-of-${Date.now()}`;
      const script = path.join(worktree, dir, 'check.mjs');
      const model = new ScriptedModel((call) => {
        if (call === 1) {
          return new AIMessage({
            content: '',
            tool_calls: [
              {
                name: 'write_file',
                args: {
                  file_path: script,
                  content:
                    "import { readFileSync } from 'node:fs';\n" +
                    "const text = readFileSync(new URL('./answer.txt', import.meta.url), 'utf-8');\n" +
                    "if (text.trim() !== '42') throw new Error(`the answer is ${text}`);\n" +
                    "console.log('the check passed');\n",
                },
                id: 'write-of-the-scenario',
              },
            ],
          });
        }
        if (call === 2) {
          return new AIMessage({
            content: '',
            tool_calls: [
              {
                name: 'execute',
                args: {
                  // A real test command: it reads the file the model wrote and
                  // fails when it is not the one it meant to write. Only the
                  // builtins of the shell are used, so the command does not
                  // depend on the PATH of the machine of the scenario.
                  command: `/bin/sh -c "cd ${dir} && test -f check.mjs && printf '42\\n' > answer.txt && read answer < answer.txt && test \\"$answer\\" = 42 && echo 'the check passed'"`,
                },
                id: 'run-of-the-scenario',
              },
            ],
          });
        }
        return new AIMessage({ content: 'the work is done' });
      });
      const runtime = await createDeepAgentsCodingAgent({
        model,
        runner: projectRunner as NonNullable<typeof projectRunner>,
        checkpointDir,
      });
      const id = `issue-59-work-${Date.now()}`;
      const session = await runtime.start(
        {
          workflowId: id,
          repository,
          worktree,
          baseCommit: baseSha,
          runtimeVersion: DEEPAGENTS_RUNTIME,
        },
        'write a check and run it',
      );
      const turn = session.run({ invocationId: `${id}-i1`, prompt: 'write a check and run it' });
      const iterator = turn[Symbol.asyncIterator]();
      const texts: string[] = [];
      let outcome: CodingAgentOutcome | undefined;
      for (;;) {
        const step = await iterator.next();
        if (step.done) {
          outcome = step.value;
          break;
        }
        if (step.value.kind === 'text') texts.push(step.value.text);
      }
      await runtime.close();

      // The turn ended with the work of the model, and the command it ran
      // was a success: the check passed.
      expect(wordsOf(outcome as CodingAgentOutcome)).toMatch(/^completed/);
      expect(texts.join('\n')).toContain('the check passed');
      // The file the model wrote is in the WORKTREE, written by the sandbox.
      const written = await readFile(script, 'utf-8');
      expect(written).toContain('the answer');
      // The command of the model wrote beside it: the shell really ran.
      expect((await readFile(path.join(worktree, dir, 'answer.txt'), 'utf-8')).trim()).toBe('42');
    }, 300_000);

    it('reopens the checkpoint of the thread and finds its history', async () => {
      const model = new ScriptedModel(() => new AIMessage({ content: 'the second turn is done' }));
      const runtime = await createDeepAgentsCodingAgent({
        model,
        runner: projectRunner as NonNullable<typeof projectRunner>,
        checkpointDir,
      });
      const session = await runtime.resume(threadId, {
        workflowId,
        repository,
        worktree,
        baseCommit: baseSha,
        runtimeVersion: DEEPAGENTS_RUNTIME,
      });
      const turn = session.run({ invocationId: `${threadId}-i2`, prompt: 'the second task' });
      const iterator = turn[Symbol.asyncIterator]();
      for (;;) {
        const step = await iterator.next();
        if (step.done) break;
      }
      await runtime.close();

      // The model of the second turn saw the messages of the first one: the
      // history of the thread came out of the checkpoint of SQLite, and not
      // out of the memory of the process.
      const seen = (model.calls[0] ?? []).map(textOf).join('\n');
      expect(seen).toContain('leave the residue of the turn');
    }, 300_000);

    it('never starts a second agent before the first one is confirmed stopped', async () => {
      // The record of a workflow whose CLI died while the agent was working:
      // the turn is `started`, and the scope of its run is on the disk.
      const now = new Date().toISOString();
      const record: WorkflowRecord = {
        version: 2,
        id: workflowId,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        threadId,
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${workflowId}-i1`,
          },
        ],
        operations: [
          {
            id: `${workflowId}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'started',
            scopes: [scopeId],
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      // The agent of the resume — the REAL runtime over the real launcher.
      // Its model counts its calls: a second agent shows here.
      const model = new ScriptedModel(() => new AIMessage({ content: 'the work is done' }));
      const runtime = await createDeepAgentsCodingAgent({
        model,
        runner: projectRunner as NonNullable<typeof projectRunner>,
        checkpointDir,
      });
      const scopes = createAgentAccountScopes({ command: launcher });
      const ctx = createWorkflowContext({
        agent: runtime,
        cwd: checkout,
        scopes,
        runtimeVersion: DEEPAGENTS_RUNTIME,
      });

      const resumed = await resumeWorkflow(workflowId, ctx);

      // The workflow is blocked: the residue of the interrupted turn is in
      // the worktree, and it is a file that the git IGNORES — no review reads
      // it, and a retry beside it inherits a state nobody judged.
      expect(resumed.state).toBe('blocked');
      expect(resumed.blocked ?? '').toMatch(/ignores/);

      // The SECOND AGENT DID NOT START: the model of the resume was never
      // called. The workflow reconciled the scope of the interrupted turn
      // first, and the residue of that turn is what stops it.
      expect(model.calls).toHaveLength(0);

      // The scope of the interrupted turn is over: the launcher says so, and
      // the workflow asked it BEFORE it went on.
      expect(await scopes.state(scopeId)).toBe('stopped');

      await runtime.close();
    }, 300_000);

    it('stops a workflow and confirms the stop of every scope', async () => {
      // A second workflow with the same scope: the stop of a workflow that
      // nobody works on reaches the tree of the agent through the scopes.
      const now = new Date().toISOString();
      const id = stopId;
      const record: WorkflowRecord = {
        version: 2,
        id,
        state: 'implementation-running',
        repository,
        issue: {
          number: 59,
          url: 'https://github.com/gazon1/10x-chat/issues/59',
          title: 'The issue of the workflow',
          body: 'The body of the issue.',
          hash: 'hash-of-the-issue',
          observedAt: now,
        },
        worktree: { path: worktree, branch, baseRef: branch, baseSha },
        threadId,
        agent: DEEPAGENTS_RUNTIME,
        backend: 'fake',
        backendName: 'fake',
        maxIterations: 3,
        iterations: [
          {
            index: 1,
            startedAt: now,
            baseSha,
            invocationId: `${id}-i1`,
          },
        ],
        operations: [
          {
            id: `${id}:agent-turn:1:1`,
            kind: 'agent-turn',
            iteration: 1,
            sequence: 1,
            state: 'started',
            scopes: [scopeId],
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveWorkflow(record);

      const scopes = createAgentAccountScopes({ command: launcher });
      const ctx = createWorkflowContext({ cwd: checkout, scopes });

      const stopped = await stopWorkflow(id, ctx);

      // The workflow is cancelled: the stop of the scope was CONFIRMED, and a
      // workflow that cannot confirm it is blocked instead of cancelled.
      expect(stopped.state).toBe('cancelled');
      expect(await scopes.state(scopeId)).toBe('stopped');
    }, 300_000);
  },
);
