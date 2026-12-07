import path from 'node:path';
import {
  AGENT_ACCOUNT_BIN_ENV,
  checkEnded,
  diagnoseWorktree,
  groupAlive,
  hardStopIn,
  KILL_SIGNAL,
  killSession,
  PROBE_TIMEOUT_MS,
  resolveLauncher,
  STOP_TIMEOUT_MS,
  sessionIdIn,
  stateOfSession,
  stopSession,
  waitForStoppedSession,
} from './launcher-client.js';
import {
  nodeProcessRunner,
  type ProcessLifecycle,
  type ProcessRunner,
  type SessionState,
} from './process-runner.js';
import { type ProjectIsolation, projectIsolationOf } from './project-context.js';

/**
 * The environment variable that turns the agent account off.
 *
 * It is the explicit opt-out of a developer who runs the CLI outside of
 * the isolation. There is no silent fallback: a launcher that is missing is a
 * failure of the run, not a run of the program as the developer.
 *
 * It is inherited by the children of the shell that exports it — never set
 * it in a service environment.
 */
export const AGENT_ACCOUNT_ENV = 'TEN_X_CHAT_AGENT_ACCOUNT';

/** The value of the variable that turns the agent account off. */
const OFF = 'off';

/**
 * The environment variable that names the isolation a run must have.
 *
 * `project` (the default) is the fail-closed mode: the run needs the
 * manifest of its project, the policy of that manifest in force and a
 * worktree the launcher approves. `uid-only` is the explicit mode
 * without the policy of a project: the account holds, the agent is not
 * limited to the tree of a project, and every run says so out loud.
 */
export const AGENT_ACCOUNT_ISOLATION_ENV = 'TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION';

/**
 * The environment variable that names the lifecycle a run must have.
 *
 * `session` (the default) binds the run to the scope of the session of the
 * launcher: the stop of the run reaches the whole tree of it, and a
 * descendant that left the group of the processes is in that scope.
 * `group` is the explicit mode of a developer whose launcher predates the
 * session API: the stop of the run reaches the group of the processes
 * only. It is loud, and every run says which lifecycle it had.
 */
export const AGENT_ACCOUNT_LIFECYCLE_ENV = 'TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE';

/**
 * The isolation a run must have.
 *
 * - `project` — a program that an agent controls: the policy of the project
 *   of the run is in force, and the run needs the directory of that project.
 * - `uid-only` — the explicit opt-out of a developer: the account holds and
 *   nothing else does. It is loud.
 * - `maintenance` — a fixed command that no model composes: the login of a
 *   provider, the version of a CLI, the help of a flag, the cancel of a
 *   request of ours. It runs under the account of the agent, but without the
 *   policy of a project: it needs no directory and no approved worktree.
 */
export type AgentAccountIsolation = 'project' | 'uid-only' | 'maintenance';

/**
 * The lifecycle a run must have.
 *
 * - `session` — the run is bound to the scope of the session of the
 *   launcher. The scope holds the whole tree of the run, so the stop of
 *   the run reaches a descendant that left the group of the processes.
 * - `group` — the stop of the run reaches the group of the processes
 *   only. It is the explicit mode of a developer whose launcher has no
 *   session API, it is loud, and it is NOT the same thing as `uid-only`:
 *   the isolation says what the agent may reach, the lifecycle says what
 *   the stop of a run reaches.
 */
export type AgentAccountLifecycle = 'session' | 'group';

/**
 * What the launcher of the session can do — measured, never declared.
 *
 * - `api` — the launcher answers the verb of the session: the scope of a
 *   run can be asked about and stopped.
 * - `hardStop` — the launcher offers the HARD stop of a scope: the whole
 *   tree of the run goes with it, the descendants that left the group of
 *   the processes included. The graceful stop of a scope waits for the
 *   unit's own timeout, so a program that ignores the SIGTERM keeps the
 *   scope alive for that whole timeout.
 */
export interface SessionCapability {
  /** The launcher answers the verb of the session. */
  api: boolean;
  /** The launcher offers the hard stop of a scope. */
  hardStop: boolean;
}

/**
 * The state of the scope of the session — the lifecycle of a run.
 *
 * It is a state machine, and the transitions are the lifecycle of a run:
 *
 * - `starting` — the launcher has not published the id of the scope yet,
 *   and there is no scope to name.
 * - `running` — the scope is alive and holds the tree of the run, and
 *   no stop was asked for it.
 * - `stopping` — a stop was asked for and the scope is still there: the
 *   state after the stop is not known yet.
 * - `stopped` — the scope is stopped, and the state AFTER the stop says
 *   so. The state is final: a scope that was stopped stays stopped.
 * - `unknown` — the scope could not be asked, and nothing is confirmed.
 *
 * The rule the states exist for: the scope is the unit of the cleanup and
 * the group of the processes is not. A descendant that left the group is
 * still in the scope, so the death of the group moves this machine not at
 * all.
 */
export type ScopeState = 'starting' | 'running' | 'stopping' | 'stopped' | 'unknown';

/**
 * The state of the launch of a run.
 *
 * The launch and the scope of a session are two different things, and the
 * stop of a run depends on which one it is:
 *
 * - `starting` — the launcher has not published the id of its scope yet:
 *   the launch has not reached a scope, and there is no scope to name.
 *   The launcher itself is stopped — it is a host-side program of the
 *   developer — and the scope, if there is one, is not confirmed.
 * - `running` — the scope exists: the id of the session is known, and the
 *   stop of the run goes through the scope of the session.
 */
export type LaunchState = { kind: 'starting' } | { kind: 'running'; sessionId: string };

/**
 * How long the id of the scope of a launch is waited for BEFORE the
 * launcher is signalled.
 *
 * The launcher publishes the id of its scope before it starts the program
 * of the agent, and it may be one step away from that. It is given this
 * moment WITHOUT a signal: a launcher that is killed before it publishes
 * its id leaves a scope that nobody can name, and the cleanup of the run
 * is unconfirmed.
 */
const LAUNCH_WAIT_MS = 700;

/**
 * How long the id of the scope of a launch is waited for AFTER the launcher
 * was signalled — a launcher that publishes the id while it is on its way
 * out is still heard.
 */
const LAUNCH_AFTER_WAIT_MS = 700;

/** How often the id of the scope of a launch is polled while it is waited for. */
const LAUNCH_POLL_MS = 50;

/** The options of the runner of the agent account. */
export interface AgentAccountRunnerOptions {
  /**
   * The absolute path of the launcher of the account.
   *
   * A name is refused: the launcher is the boundary, and the boundary is
   * not looked up in the PATH of the project.
   */
  command?: string;
  /**
   * The runner that starts the launcher — the native one by default.
   *
   * The launcher is the boundary itself and runs as the developer: it is
   * trusted host-side. The program it starts runs as the agent.
   */
  hostRunner?: ProcessRunner;
  /**
   * The isolation the run must have.
   *
   * `project` (the default) is fail-closed: the run needs a directory,
   * the manifest of that project, the policy of the manifest in force and a
   * worktree the launcher approves. A run that cannot have one of them is
   * refused — a program of an agent that runs without the policy of its
   * project runs everywhere the account may reach.
   *
   * `uid-only` is the explicit mode without the policy of a project: the
   * account holds, the agent is not limited to the tree of a project, and
   * every run says so out loud.
   *
   * `maintenance` is the mode of a fixed command that no model composes —
   * the login of a provider, the version of a CLI, the help of a flag, the
   * cancel of a request of ours. It runs under the account of the agent, but
   * without the policy of a project: it needs no directory and no worktree
   * that the launcher approves, and it is not an opt-out of the boundary —
   * it is a boundary of its own, documented in docs/agent-account-runner.md.
   */
  isolation?: AgentAccountIsolation;
  /**
   * The lifecycle the run must have.
   *
   * `session` (the default) binds the run to the scope of the session of
   * the launcher. A launcher that has no session API cannot bind a run to
   * a scope, and the run is REFUSED: the group of the processes is not a
   * substitute for the scope, because a descendant that left the group
   * outlives the stop of the group.
   *
   * `group` is the explicit mode of a developer whose launcher predates
   * the session API. It is loud, it is a mode of its own, and every run
   * says which lifecycle it had.
   */
  lifecycle?: AgentAccountLifecycle;
}

/**
 * The runner of the agent-controlled processes.
 *
 * Every program runs under the account of the agent:
 *
 * - the launcher is named by an absolute path and is checked before it is
 *   run — a launcher of the PATH of a project may be a program of a
 *   repository, and the boundary may not be that;
 * - the lifecycle of the run belongs to the launcher: the stop of the
 *   invocation goes through the account, because the developer may not
 *   signal the processes of the account;
 * - a launcher that is not there is a failure — the program is never
 *   started as the developer.
 *
 * Nothing of the stop is taken from the output of the program that runs
 * under the account: a program that an agent controls may write anything to
 * its stderr, and a command that 10x-chat would run on the word of such a
 * program is a command of that program.
 *
 * The descriptor of a program does not survive the handover to the account,
 * so a program is started by its path there: the guarantee of the file that
 * answers is the one of the shared toolchain, and the caller checks the
 * contents of the file around the run.
 */
export function createAgentAccountRunner(options: AgentAccountRunnerOptions = {}): ProcessRunner {
  const host = options.hostRunner ?? nodeProcessRunner;
  /** The launcher that was resolved and checked — the program that opens the account. */
  let launcher: string | undefined;
  /** The isolation every run of this runner must have. */
  const isolation = options.isolation ?? 'project';
  /** Whether the runs of this runner are the fixed commands of the operator. */
  const maintenance = isolation === 'maintenance';
  /** The lifecycle every run of this runner must have. */
  const lifecycle = options.lifecycle ?? lifecycleFromEnv();
  /** The warnings that were already printed. */
  const warned = new Set<string>();

  /**
   * The launcher of the account, resolved and checked once.
   *
   * A launcher that is not there — or that may not be run — is a failure of
   * the run: the process is not started at all, so nothing runs as the
   * developer by accident.
   */
  const resolveLauncherPath = async (): Promise<string> => {
    if (launcher !== undefined) return launcher;
    const trust = await resolveLauncher(options.command);
    if (!trust.trusted) {
      throw new Error(
        `The launcher of the agent account is not usable — ${trust.problems.join('; ')}. ` +
          `Install it (or point ${AGENT_ACCOUNT_BIN_ENV} at it), or set ${AGENT_ACCOUNT_ENV}=${OFF} to run the agent-controlled programs as the developer.`,
      );
    }
    launcher = trust.path;
    return launcher;
  };

  /**
   * Whether the launcher answers the session API.
   *
   * The session API is the lifecycle of the scope that owns a run: the
   * scope holds the whole tree of the invocation, and the group of the
   * processes does not hold a descendant that left it. A launcher
   * without the verb has no scope to stop, and the group is the only
   * handle there is — the limit is measured, never hidden.
   *
   * The answer is a property of the PROGRAM, so it is asked once per
   * launcher and not once per run.
   */
  let sessions: Promise<SessionCapability> | undefined;
  const sessionCapabilityOf = (program: string): Promise<SessionCapability> => {
    sessions ??= (async (): Promise<SessionCapability> => {
      try {
        const help = await host.run(program, ['session', '--help'], {
          timeoutMs: PROBE_TIMEOUT_MS,
        });
        if (!checkEnded(help) || help.code !== 0) return { api: false, hardStop: false };
        // The help of the verb is the contract the launcher offers: the
        // hard stop of a scope is a flag of it, and a launcher that does
        // not advertise it has none.
        return { api: true, hardStop: hardStopIn(`${help.stdout}\n${help.stderr}`) };
      } catch {
        return { api: false, hardStop: false };
      }
    })();
    return sessions;
  };

  /**
   * The state of the project isolation of a run — measured for every run.
   *
   * The state is not cached: a manifest that appears, disappears or is
   * replaced while the runner lives must not decide the next run, and a
   * security decision of an earlier run is not a decision about this one.
   */
  const projectOf = async (program: string, cwd: string | undefined): Promise<ProjectIsolation> => {
    if (cwd === undefined) return { state: 'none', reason: 'the run has no directory' };
    return projectIsolationOf(program, cwd, host);
  };

  /**
   * Say it out loud: the run is under the account alone.
   *
   * The policy of the project is not in force, and the agent is not limited
   * to the tree of the project. A run that says nothing about it would
   * promise a boundary that is not there.
   */
  const warnAboutProject = (project: ProjectIsolation): void => {
    const key = project.project ?? 'the run';
    if (warned.has(key)) return;
    warned.add(key);
    console.error(
      `WARNING: the run is UID-only — ${project.reason} The agent is not limited to the tree of the project.`,
    );
  };

  /**
   * Say it out loud: the stop of the run reaches the group of the processes.
   *
   * The group of the processes does not hold a descendant that left it, so
   * the stop of the run does not reach the whole tree of it. A run that
   * says nothing about it would promise a cleanup that is not there.
   */
  const warnAboutLifecycle = (reason: string): void => {
    if (warned.has('lifecycle')) return;
    warned.add('lifecycle');
    console.error(
      'WARNING: the stop of a run reaches the group of the processes only — ' +
        'a descendant that left the group outlives it. ' +
        reason,
    );
  };

  return {
    // The descriptor of the program does not survive the handover: the
    // program is started by its path under the account.
    descriptorExecution: false,
    run(command, args, runOptions = {}) {
      return (async () => {
        const program = await resolveLauncherPath();
        // The lifecycle of the run: the scope of the session of the
        // launcher, or the group of the processes. The two are different
        // guarantees, and the run says which one it had.
        const capability =
          lifecycle === 'session'
            ? await sessionCapabilityOf(program)
            : { api: false, hardStop: false };
        const sessionApi = capability.api;
        const scope = sessionApi;
        // The hard stop of a scope is the business of the launcher: it
        // kills the tree of the run itself, and 10x-chat never names a
        // unit of systemd of its own. A launcher that does not offer it
        // has only the graceful stop — and a descendant that ignores the
        // SIGTERM outlives it. The limit is measured, never hidden.
        const hardStop = capability.hardStop;
        if (!scope) {
          if (lifecycle === 'group') {
            // The explicit mode of a developer whose launcher has no session
            // API. It is loud, and it is a mode of its own.
            warnAboutLifecycle(
              `The lifecycle of the run is set to 'group' by ${AGENT_ACCOUNT_LIFECYCLE_ENV}.`,
            );
          } else if (maintenance) {
            // A fixed command of the operator is not agent-controlled: it
            // takes no argument of a model, and it needs no scope of its
            // own to be stopped. It says out loud that its stop reaches the
            // group of the processes.
            warnAboutLifecycle('The launcher of the agent account has no session API.');
          } else {
            // The fail-closed mode: a run of an agent-controlled program
            // whose lifecycle cannot be bound to a scope is refused. The
            // group of the processes is NOT a substitute for the scope — a
            // descendant that left the group outlives the stop of it, and a
            // run that hid that behind a silent fallback would promise a
            // cleanup it does not have.
            throw new Error(
              'The launcher of the agent account has no session API — the lifecycle of a run cannot be bound to a scope of the launcher. ' +
                'The run is refused: the group of the processes does not hold a descendant that left it, so the stop of the run would not reach the whole tree of it. ' +
                `Install a launcher of the agent isolation that has the session API, or set ${AGENT_ACCOUNT_LIFECYCLE_ENV}=group to run with the group of the processes only — it says so out loud, and every run says which lifecycle it had.`,
            );
          }
        }
        // A maintenance command belongs to no project: it has no directory
        // and no worktree, and the launcher is told nothing about one.
        //
        // The UID-only mode is an opt-OUT of the policy of a project: it
        // does not look for one and it does not pass one. A run that was
        // told "uid-only" and that runs with the policy of a project is a
        // run whose configuration says something else than what it does.
        const project = maintenance
          ? {
              state: 'none' as const,
              reason: 'a maintenance command runs without the policy of a project',
            }
          : isolation === 'uid-only'
            ? {
                state: 'none' as const,
                reason: 'the run is UID-only by the explicit choice of the operator',
              }
            : await projectOf(program, runOptions.cwd);
        // The session of the run: the launcher mints it and publishes it
        // from inside the scope it created. The stop of the invocation
        // uses it — the scope holds the whole tree of the run, the group of
        // the processes does not.
        let sessionId: string | undefined;
        // The lifecycle of the run — the scope of the session of the
        // launcher. It is a state machine, and the rule that matters is
        // one: the scope is the unit of the cleanup, and the group of the
        // processes is not. The death of the group moves this machine not
        // at all.
        let scopeState: ScopeState = 'starting';
        /**
         * Record the state the launcher answered with.
         *
         * The scope is the evidence of the cleanup: `stopped` is a cleanup,
         * and `running` and `unknown` are not. The transition is one way —
         * a scope that was stopped stays stopped, and a stop that is late
         * cannot un-stop a scope that another stop already stopped.
         */
        const scopeIs = (state: SessionState): void => {
          // A scope that was stopped stays stopped: the cleanup is
          // confirmed, and no later answer takes it away.
          if (scopeState === 'stopped') return;
          if (state === 'stopped') {
            scopeState = 'stopped';
            return;
          }
          if (state === 'unknown') {
            scopeState = 'unknown';
            return;
          }
          // A scope that is being stopped and is still there is still being
          // stopped: the stop is on its way, and the state of the scope is
          // the only evidence of the cleanup.
          if (scopeState !== 'stopping') scopeState = 'running';
        };
        /**
         * The scope exists: the launcher published its id.
         *
         * A scope that is being stopped stays in that state: the id of a
         * scope that is on its way out is not the beginning of a new
         * lifecycle.
         */
        const scopeStarted = (): void => {
          if (scopeState === 'stopped' || scopeState === 'stopping') return;
          scopeState = 'running';
        };
        /**
         * A stop of the scope was asked for.
         *
         * The state after it is not known yet: a scope that is being
         * stopped is not a scope that is stopped. A scope that was
         * stopped stays stopped — a stop that is late cannot un-stop a
         * scope that another stop already stopped.
         */
        const scopeStopping = (): void => {
          if (scopeState === 'stopped') return;
          scopeState = 'stopping';
        };
        /**
         * The state the report of the run carries.
         *
         * A scope that is being stopped is not a scope that is stopped:
         * only the state AFTER a stop is the evidence of the cleanup.
         */
        const publicState = (): SessionState =>
          scopeState === 'stopped' ? 'stopped' : scopeState === 'unknown' ? 'unknown' : 'running';
        /**
         * The state of the scope as it is NOW.
         *
         * The read goes through a function: the state is written by the
         * hooks of the lifecycle, and a read that the compiler could
         * narrow would believe a state that the hooks have already
         * moved on from.
         */
        const currentScope = (): ScopeState => scopeState;
        const sessionIdOf = (): string | undefined => sessionId;
        /**
         * The state of the launch, as it is NOW.
         *
         * The id of the session is published by the launcher while the run
         * is alive, and the read goes through a function: a read that the
         * compiler could narrow would believe a state that the run has
         * already moved on from.
         */
        const launchState = (): LaunchState =>
          sessionId === undefined ? { kind: 'starting' } : { kind: 'running', sessionId };
        /**
         * The state of the launch, waited for a moment.
         *
         * The launcher publishes the id of its scope before it starts the
         * program of the agent, and a launch that is slow to publish it
         * can still be stopped through its scope. The wait is bounded: a
         * launcher that never publishes the id does not hold the stop of
         * the run for ever.
         */
        const waitForLaunch = async (ms: number): Promise<LaunchState> => {
          const deadline = Date.now() + ms;
          while (sessionId === undefined && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_MS));
          }
          return launchState();
        };
        // The lines of the stderr that are not a whole line yet: the id
        // of the session is published on a line of its own, and a chunk
        // of a stream may cut it in half.
        let pending = '';
        const observer = (chunk: string): void => {
          if (sessionId !== undefined) return;
          pending += chunk;
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            const id = sessionIdIn(line);
            if (id !== undefined) {
              sessionId = id;
              // The scope exists: the lifecycle of the run is bound to it.
              scopeStarted();
              return;
            }
          }
        };
        if (isolation === 'project') {
          // The fail-closed mode: the run needs the policy of its project,
          // and every part of it is checked before the program is started.
          if (runOptions.cwd === undefined) {
            throw new Error(
              'The run has no directory — the policy of a project cannot be in force. ' +
                'The run is refused: a program of an agent runs under the policy of its project.',
            );
          }
          if (project.state !== 'active') {
            throw new Error(
              `The policy of the project is not in force — ${project.reason}. ` +
                `The run is refused: a program of an agent does not run without the policy of its project.`,
            );
          }
          // The worktree of the run has to be one the launcher approves: an
          // agent that cannot reach the tree of the project cannot work in
          // it, and a tree the launcher does not approve is a tree nobody
          // prepared for the account.
          const verdict = await diagnoseWorktree(runOptions.cwd, {
            ...(options.command ? { command: options.command } : {}),
            runner: host,
          });
          if (!verdict.approved) {
            throw new Error(
              `The worktree ${runOptions.cwd} is not approved — ${verdict.failures.join('; ')}. ` +
                `The run is refused: the operator approves the worktree with 'agent-account apply ${runOptions.cwd}'.`,
            );
          }
        } else if (isolation === 'uid-only') {
          // The explicit mode without the policy of a project: the account
          // holds, and the run says out loud that nothing else does. The
          // policy of a project is NOT looked for and NOT passed — the
          // choice of the operator is the choice of the run. The
          // maintenance mode is not that: it is the documented mode of the
          // fixed commands, and it is not a warning.
          warnAboutProject(project);
        }
        // The project of the run, when there is one: the launch of the
        // program and the launch that stops it are the same kind of
        // launch, and a stop that goes outside the policy of the project
        // is a launch outside it.
        const projectArgs: string[] =
          project.state === 'active' && project.project !== undefined
            ? ['--project', project.project]
            : [];
        const launchArgs = ['run', ...projectArgs];
        // The argv of the agent program is handed over as it is: the
        // launcher runs it without a shell, so a prompt or a path is never
        // interpolated into a command line.
        launchArgs.push('--', command, ...args);

        // The signals that were sent to the invocation: a signal is sent
        // once, and a different signal is a different transition of the
        // lifecycle — the SIGKILL that follows the SIGTERM is a stop of its
        // own, not a repetition of the first one.
        const sent = new Set<string>();
        const lifecycleHook: ProcessLifecycle = {
          // The child of the runner is the launcher of the account: a
          // host-side program of the developer, and the only handle of a
          // launch that is still going on. The runner may stop it — a
          // launch that is not stopped never ends — while the tree of the
          // run stays the business of the scope of the session.
          stopTheChild: true,
          stop: async (invocation): Promise<void> => {
            const name = KILL_SIGNAL[invocation.signal];
            if (name === undefined) {
              throw new Error(`the signal ${invocation.signal} is not one the account can send.`);
            }
            if (sent.has(name)) return;
            sent.add(name);
            /**
             * Stop the LAUNCH — the launcher of the account.
             *
             * The runner holds the handle of the child and signals it here:
             * the launcher is a host-side program of the developer, and the
             * developer may signal it. The group of the invocation is never
             * signalled — it may hold the processes of the account, and the
             * developer may not signal those.
             */
            const stopLaunch = (): void => {
              invocation.stopChild?.();
            };
            if (scope) {
              // The scope of the session owns the whole tree of the
              // invocation: the stop goes through it, and the state AFTER
              // the stop is the evidence — `unknown` is never a cleanup.
              let launch = launchState();
              if (launch.kind === 'starting') {
                // The launch has NOT handed over yet: the launcher
                // publishes the id of its scope before it starts the
                // program of the agent, and it may be one step away from
                // that. The graceful stop gives it a moment FIRST — and
                // WITHOUT a signal: a launcher that is killed before it
                // publishes its id leaves a scope that nobody can name,
                // and the cleanup of a launch that was one moment away
                // from a confirmed one is reported as unconfirmed. The
                // hard stop does not wait at all — the launcher is about
                // to be killed, and nothing it publishes after that is
                // worth waiting for.
                if (name === 'TERM') launch = await waitForLaunch(LAUNCH_WAIT_MS);
                if (launch.kind === 'starting') {
                  // The handover did not happen: the launcher is stopped —
                  // it is ours — and a launcher that publishes the id while
                  // it is on its way out is still heard.
                  stopLaunch();
                  if (name === 'TERM') launch = await waitForLaunch(LAUNCH_AFTER_WAIT_MS);
                }
              }
              if (launch.kind === 'starting') {
                // The launch has NOT reached a scope yet: the launcher
                // publishes the id of the session before it starts the
                // program of the agent, so there is no scope to name and
                // nothing to stop through the session API. The launcher
                // itself is stopped — it is a host-side program of the
                // developer — and the scope, if the launcher created one
                // before it hung, is NOT confirmed: nobody can name it.
                // The run says so instead of pretending the cleanup
                // happened.
                stopLaunch();
                throw new Error(
                  'the launch of the run has not reached a scope of the launcher yet — the launcher published no session id, so the scope of the session is not confirmed and the cleanup of the invocation is not confirmed',
                );
              }
              const id = launch.sessionId;
              if (name === 'TERM') {
                // The launch is over: the launcher is stopped, and the
                // scope of the session owns the tree of the run from now
                // on.
                stopLaunch();
                // The SIGTERM is the graceful stop of the scope. The stop of
                // a scope waits for the unit's own timeout before the
                // kernel kills what is left, so a program that ignores the
                // SIGTERM keeps the scope alive for that whole timeout —
                // and the hard stop of a scope is the business of the
                // launcher, not of this adapter.
                //
                // The state of the scope moves to 'stopping': a stop was
                // asked for, and the state AFTER it is not known yet. A
                // scope that was stopped stays stopped — a late answer
                // cannot un-stop a scope that another stop already
                // stopped.
                scopeStopping();
                const state = await stopSession(host, program, id);
                scopeIs(state);
                if (currentScope() === 'stopped') return;
                if (hardStop) {
                  // The launcher offers the hard stop of a scope: the
                  // escalation (the SIGKILL) asks for it, and the whole
                  // tree of the run goes with the scope — the descendants
                  // that left the group of the processes included. The
                  // graceful stop that did not finish is not a failed
                  // cleanup here: the scope is still there, and the
                  // launcher is asked to end it.
                  return;
                }
                throw new Error(
                  `the session ${id} is ${state} — the cleanup of the invocation is not confirmed`,
                );
              }
              // The SIGKILL is the hard stop of the scope: the launcher
              // kills the tree of the run itself — the descendants that
              // left the group of the processes included. 10x-chat asks
              // for it and never names a unit of systemd of its own.
              stopLaunch();
              if (hardStop) {
                scopeStopping();
                const killed = await killSession(host, program, id);
                scopeIs(killed);
                // A scope that was stopped before this kill is gone: the
                // kill of it confirms nothing, but it fails nothing
                // either — the cleanup is already confirmed, and the
                // 'stopped' of a scope is final.
                if (currentScope() === 'stopped') return;
                throw new Error(
                  `the session ${id} is ${publicState()} — the cleanup of the invocation is not confirmed`,
                );
              }
              // The escalation is the group of the invocation, and it is
              // only that: a descendant that left the group is in the
              // scope, and the scope is not killed by a signal to the
              // group. The scope is the launcher's business.
            }
            // The stop of the invocation goes through the account: the
            // developer may not signal the processes of the account. The
            // argv is built here — the program under the account never names
            // a command that 10x-chat runs.
            //
            // The launcher is stopped first: it is a host-side program of
            // the developer, and the kill of the group below may not reach
            // it — the account may not signal a process of the developer.
            stopLaunch();
            //
            // The stop does not depend on the directory of the invocation:
            // the tree may be gone by the time the cleanup runs, and a
            // cleanup that needs it fails exactly when it is needed.
            const killed = await host.run(
              program,
              ['run', ...projectArgs, '--', '/bin/kill', `-${name}`, `-${invocation.pgid}`],
              {
                timeoutMs: STOP_TIMEOUT_MS,
                cwd: path.dirname(program),
              },
            );
            if (killed.code === 0) return;
            // A group that is gone is not a failure of the cleanup: the stop
            // of a group that is not there any more is a stop that is done.
            if (!groupAlive(invocation.pgid)) return;
            // The answer of the launcher is in the message: a kill that
            // failed has a reason, and the reason is the only thing that
            // tells a failed cleanup from a refused one.
            const said = killed.stderr.trim().split('\n')[0] ?? '';
            throw new Error(
              `the group of the invocation did not take the signal ${name} (the launcher answered ${killed.code}${said ? `: ${said}` : ''})`,
            );
          },
        };
        const result = await host.run(program, launchArgs, {
          ...(runOptions.timeoutMs !== undefined ? { timeoutMs: runOptions.timeoutMs } : {}),
          ...(runOptions.input !== undefined ? { input: runOptions.input } : {}),
          ...(runOptions.signal ? { signal: runOptions.signal } : {}),
          // A maintenance command runs in the directory of the program: it is
          // a command of the toolchain, not of the tree of the developer.
          ...(runOptions.cwd
            ? { cwd: runOptions.cwd }
            : maintenance
              ? { cwd: path.dirname(program) }
              : {}),
          ...(runOptions.keepGroup ? { keepGroup: true } : {}),
          ...(scope ? { stderrObserver: observer } : {}),
          lifecycle: lifecycleHook,
        });
        // The scope of the session owns the whole tree of the run, and the
        // group of the processes of the launcher does not: a run that
        // ended on its own leaves its scope behind — a descendant that
        // left the group of the processes is still in it — so the scope
        // is stopped here, and the state after the stop is the evidence.
        // A run that asked to keep its group keeps its scope: the CLI of
        // the backend owns the session of the browser.
        let cleanup: string | undefined;
        const id = sessionIdOf();
        if (scope && !runOptions.keepGroup) {
          if (id === undefined) {
            // The launcher has the verb of the session but published no id:
            // the protocol of the launcher is broken, and the lifecycle of
            // the run was never bound to a scope. The cleanup is not
            // confirmed — and it is not confirmed to the group of the
            // processes either.
            scopeIs('unknown');
            cleanup =
              'the launcher published no session id — the launch never reached a scope of the launcher, so the cleanup of the invocation is not confirmed';
          } else {
            // A scope that was stopped is deactivating for a moment: it
            // is waited for, because a scope that is reported as running
            // right after the stop is a scope that has not finished
            // stopping — not one that never stops.
            //
            // The state of the scope says what is owed: a scope that is
            // being stopped has a stop on its way, and a scope that is
            // running was never stopped at all.
            if (currentScope() !== 'stopped') {
              const stopping = currentScope() === 'stopping';
              const state = stopping
                ? await waitForStoppedSession(host, program, id)
                : await stateOfSession(host, program, id);
              scopeIs(state);
              if (currentScope() !== 'stopped' && !stopping) {
                // The scope was never stopped: it is stopped now, and the
                // state after the stop is the evidence.
                scopeStopping();
                const stopped = await stopSession(host, program, id);
                scopeIs(stopped);
              }
              if (currentScope() !== 'stopped') {
                cleanup = `the session ${id} is ${publicState()} — the cleanup of the invocation is not confirmed`;
              }
            }
            // The hard stop of a scope: the launcher kills the tree of the
            // run itself, so a descendant that left the group of the
            // processes and ignores the SIGTERM goes with it. The state
            // AFTER the kill is the evidence — an unknown state is never a
            // cleanup, and a scope that is still there confirms nothing.
            if (currentScope() !== 'stopped' && hardStop) {
              const killed = await killSession(host, program, id);
              scopeIs(killed);
              if (currentScope() !== 'stopped') {
                cleanup = `the session ${id} is ${publicState()} — the cleanup of the invocation is not confirmed`;
              }
            }
          }
        }
        // The protocol of the launcher is broken: it has the verb of the
        // session, but it published no id on a run that otherwise
        // succeeded. The lifecycle of the run was never bound to a scope,
        // and the group of the processes is NOT a substitute for one — so
        // the run is not a success.
        //
        // A run that FAILED is another case, and the launcher is right
        // about it: a program that could not be started never reaches the
        // scope, and no id is published for it ("a launch that never
        // reached the scope leaves it none"). Such a run keeps its
        // failure — the group is never used as a fallback — and the
        // cleanup is reported as not confirmed.
        const succeeded = result.code === 0 && !result.timedOut && result.cancelled !== true;
        if (scope && id === undefined && succeeded && result.cleanupError === undefined) {
          throw new Error(
            'The launcher of the agent account published no session id — the protocol of the launcher is broken, ' +
              'and the lifecycle of the run could not be bound to a scope of the launcher. ' +
              'The group of the processes is not a substitute for that scope: a descendant that left the group outlives the stop of it.',
          );
        }
        // The SCOPE is the evidence of the cleanup. A scope that is stopped
        // holds no tree of the run, so the cleanup is confirmed — whatever
        // the intermediate stops of the group said: a group holds the
        // launcher of the run itself, a process of the DEVELOPER, which
        // the account may not signal, so the kill of the group answers
        // with a failure even when it took the whole tree down. A scope
        // that is still there — or that could not be asked — confirms
        // nothing.
        const confirmed = scope && currentScope() === 'stopped';
        const cleanupError = confirmed ? undefined : (result.cleanupError ?? cleanup);
        // A cleanup that could not be confirmed leaves the tree of the run
        // unconfirmed: the caller is told that a process of it may still
        // be there.
        const orphaned = !confirmed && (cleanup !== undefined || result.orphaned === true);
        const { cleanupError: _groupError, orphaned: _groupOrphaned, ...rest } = result;
        return {
          ...rest,
          // The level of the isolation the run really had — never a promise
          // that the policy of the project is in force when it is not.
          isolationLevel: project.state === 'active' ? ('project' as const) : ('uid-only' as const),
          // The lifecycle the run really had: the scope of the session of
          // the launcher, or the group of the processes. A run that reached
          // only the group says so — the group is not the scope.
          lifecycleLevel: scope ? ('session' as const) : ('group' as const),
          // The session that owned the run and the state it was left in:
          // the cleanup of a run is confirmed by the scope, not by the
          // group of the processes.
          ...(id !== undefined ? { sessionId: id } : {}),
          ...(scope ? { sessionState: publicState() } : {}),
          ...(cleanupError !== undefined ? { cleanupError } : {}),
          ...(orphaned ? { orphaned: true } : {}),
        };
      })();
    },
  };
}

/** Whether the agent account is turned off — the explicit opt-out. */
export function agentAccountDisabled(): boolean {
  return (process.env[AGENT_ACCOUNT_ENV] ?? '').trim().toLowerCase() === OFF;
}

/** Whether the warning about the disabled account was already printed. */
let accountWarningPrinted = false;

/**
 * Say it out loud: the agent-controlled programs run as the developer.
 *
 * The opt-out changes the boundary of the whole process, and it is
 * inherited by every child of the shell that exports it — a warning that
 * nobody reads is not a warning.
 */
export function warnAboutDisabledAccount(): void {
  if (accountWarningPrinted) return;
  accountWarningPrinted = true;
  console.error(
    `WARNING: the account of the agent is off (${AGENT_ACCOUNT_ENV}=${OFF}) — the agent-controlled programs run as the developer.`,
  );
}

/**
 * The runner of the agent-controlled programs.
 *
 * The agent account is the default: a program that an agent controls runs as
 * the account, never as the developer. `${AGENT_ACCOUNT_ENV}=${OFF}` is the
 * explicit opt-out of a developer — a launcher that is missing is a failure
 * of the run, not a silent fallback to the host runner.
 */
export function defaultProcessRunner(): ProcessRunner {
  if (agentAccountDisabled()) {
    warnAboutDisabledAccount();
    return nodeProcessRunner;
  }
  return createAgentAccountRunner({ isolation: isolationFromEnv() });
}

/**
 * The runner of the maintenance commands of the operator.
 *
 * A maintenance command is a fixed command that no model composes: the login
 * of a provider, the version of a CLI, the help of a flag, the cancel of a
 * request of ours. It runs under the account of the agent — the token belongs
 * to the home of that account — but without the policy of a project: it needs
 * no directory of the project and no worktree that the launcher approves.
 *
 * The boundary of the agent-controlled programs is not touched by it: those
 * run through `defaultProcessRunner()`, where the policy of the project is
 * mandatory and the lifecycle of the run is bound to a scope of the
 * launcher.
 */
export function maintenanceProcessRunner(): ProcessRunner {
  if (agentAccountDisabled()) {
    warnAboutDisabledAccount();
    return nodeProcessRunner;
  }
  return createAgentAccountRunner({ isolation: 'maintenance' });
}

/**
 * The isolation a run must have — the environment names it.
 *
 * The default is the fail-closed mode: a program of an agent runs under
 * the policy of its project, and a run that cannot have it is refused.
 * `uid-only` is the explicit opt-out of that policy, and it is loud: the
 * runner warns about every run that has no project policy.
 */
export function isolationFromEnv(): AgentAccountIsolation {
  const named = (process.env[AGENT_ACCOUNT_ISOLATION_ENV] ?? '').trim().toLowerCase();
  return named === 'uid-only' ? 'uid-only' : 'project';
}

/**
 * The lifecycle a run must have — the environment names it.
 *
 * The default binds the run to the scope of the session of the launcher: a
 * launcher without the session API refuses the run. `group` is the explicit
 * opt-out of a developer whose launcher predates the session API, and it is
 * loud: the runner warns about it, and every run says which lifecycle it
 * had.
 */
export function lifecycleFromEnv(): AgentAccountLifecycle {
  const named = (process.env[AGENT_ACCOUNT_LIFECYCLE_ENV] ?? '').trim().toLowerCase();
  return named === 'group' ? 'group' : 'session';
}
