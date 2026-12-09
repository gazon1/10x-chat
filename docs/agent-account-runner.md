# The account of the agent

A program that an **agent** controls — a CLI whose arguments come from a model —
must not run as the developer. This document is the short contract of the
boundary that keeps it out. The detailed contract of the launcher belongs to
[agent-isolation](https://github.com/gazon1/agent-isolation), next to its
implementation — read the source, not this document, when the two disagree.

The issue is [#153](https://github.com/gazon1/10x-chat/issues/153).

The **invariants** of the boundary — what the account of the agent guarantees, what
it does not, and the test that proves each of them — are in
[docs/threat-model.md](threat-model.md).

### Where the boundary lives

The account of the agent is an **adapter of the one subprocess boundary**
(`src/backend/process-runner.ts`), not a second supervisor of the processes.
The responsibilities are split:

| Module | Responsibility |
| ------ | -------------- |
| `src/backend/process-runner.ts` | the processes, the streams, the timeout, the cancellation |
| `src/backend/launcher-client.ts` | the contract of the launcher and the calls of it |
| `src/backend/session-lifecycle.ts` | the handshake, the state of the launch, the stops of the scope, the evidence of the cleanup |
| `src/backend/project-preflight.ts` | the manifest of the project, the worktree, the refusal of a run that may not happen |
| `src/backend/agent-account-runner.ts` | the integration of the two with `process-runner.ts` |

The **state of a run is one state and one owner**: the launch (`starting`,
`running`, `failed`) and the scope (`starting`, `running`, `stopping`,
`stopped`, `unknown`) live in `session-lifecycle.ts`, and the runner reads them
through functions — a read that the compiler could narrow would believe a state
that the stops have already moved on from.

## Which programs are agent-controlled

Two kinds of programs, and the difference is **who decides the arguments**:

| Kind | Who decides | Runs as |
| ---- | ----------- | -------- |
| **Agent-controlled** | a model (a prompt, a tool call, a task of a sandbox) | the **account of the agent** |
| **Trusted host-side** | the developer (a command line, a login, a probe) | the **developer** |

The agent-controlled ones are the CLIs of the providers (`chatgpt-use`,
`notebooklm`) and every program a model can start. They go through
`defaultProcessRunner()`, which is the runner of the account.

### The fixed commands of the operator

Some programs of the account compose **no** model: the setup of the token of
`chatgpt-use`, the version of a CLI, the help of a flag, the status and the
cancel of a request of ours, the login of `notebooklm`. Their arguments are
ours — an id of a request, a subcommand, a flag — and no prompt ever reaches
them. They run through `maintenanceProcessRunner()`: under the **account of
the agent** (the token of the provider lives in the home of that account), but
**without the policy of a project**:

- they need **no directory** — the fail-closed default refuses a run without
  one, and these commands have no tree of their own;
- they name **no project** to the launcher, so no manifest and no approved
  worktree is required of them;
- they are **not** the UID-only opt-out: the mode is not reachable from the
  environment (`TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION` still honours `uid-only`
  only), and it is not loud — the loud warning belongs to the opt-out of a
  developer. The result of the run says `uid-only`: the account holds, the
  policy of a project does not.

The split is at the **runner**, not at the call: the agent-controlled backend
keeps the fail-closed default (`defaultProcessRunner()` — the policy of the
project and the directory of the request are mandatory), and the fixed
commands of the operator and of the adapter run through the maintenance
runner. The ChatGPT backend holds the two of them: the ask and the resume are
the programs of the model, the version, the help, the status and the cancel
are not.

## Which programs stay host-side

These run as the developer, on purpose — no model decides their arguments, and
some of them carry the credentials of the developer:

| Program | Where | Why |
| ------- | ----- | --- |
| `git`, `gh` | `src/pipeline/context.ts`, `src/pipeline/requirements.ts`, `src/workflow/git.ts`, `src/pipeline/review.ts` | the context of a review, the Issue of a run and the worktrees are the work of the developer; `gh` carries its credentials |
| `chrome-use` and the connection to Chrome | `src/core/doctor.ts` | the browser is the one of the developer |
| the status of the login | `src/cli/login.ts` | the status is asked in the home of the developer |
| the orchestration of the worktrees | `src/workflow/worktree.ts` | the worktrees are the workspace of the developer |

The doctor and the login are **split**: the part that touches the state of
the account runs under the account, and the part that belongs to the machine
of the developer runs as the developer.

| Program | Where | Why |
| ------- | ----- | --- |
| `chatgpt-use` — the version, the flags, the token | `src/core/doctor.ts`, `src/cli/login.ts` | the token of the account lives in the home of the account; a token in the home of the developer is not the token of the account |
| `notebooklm` — the version, the flags, the login | `src/core/doctor.ts` | the login of the account lives in the home of the account |

Everything else that starts a program goes through the account.

## Which launcher, and what it must offer

The launcher is a **trusted host-side program**: it drops the program it starts
to the account of the agent and hands back its exit status.

- The launcher is resolved from an **absolute path only** — `TEN_X_CHAT_AGENT_ACCOUNT_BIN`,
  then `/usr/local/bin/agent-account`, then `/usr/bin/agent-account`. The `PATH`
  of the project is never searched: a repository with a shim of its own would
  otherwise replace the boundary itself.
- The path must pass a **trust check**: a regular file, owned by root or by the
  developer, not writable by the group or by others, with the whole chain of
  its directories held the same way.
- The handover is `agent-account run -- <program> <args...>`.
- **The account is the minimum**: a launcher that is not there, that is not
  trusted or that does not run is a **failure of the run** — never a silent
  start of the program as the developer.

The launcher publishes no version, so its contract is **what it does**, and it
is measured, not declared: `probeAgentAccount()` asks the launcher alone (no
program under the account takes part in it) and `10x-chat doctor` reports the
answer. The doctor never reports `ok` for a guarantee it could not verify.

### The two levels of the isolation

The **account of the agent** (a separate uid) and the **policy of the project**
(the manifest of the project, applied by the launcher) are two different
guarantees, and they are told apart everywhere — in the probe, in the doctor
(`agent-account` and `agent-account:project`), in the result of a run
(`isolationLevel`: `uid-only` or `project`) and in the tests:

| Level | What it is | How it is confirmed |
| ----- | ---------- | ------------------- |
| **the account** | the program runs as the uid of the agent, not as the developer | a trivial run, compared with the identity the launcher names in its own verdict |
| **the policy of the project** | the agent may run only what the manifest of the project allows | a **real run** of the launcher with the project named — never the help text |

- The capability of `--project` is confirmed by a **real run**: a help text
  names a flag, and only a run shows that the policy of the project is in
  force behind it.
- The manifest of the project is found by walking up from the directory of the
  run. The three states are told apart: `none` (the project holds no
  manifest), `active` (the launcher applies it) and `unavailable` (the
  manifest could not be read, or the launcher could not apply it). A manifest
  that is there and cannot be applied is **not** the absence of a project.
- The policy of the project is **required by default**: a run whose project
  policy is not in force is **refused** — a program of an agent that runs
  without the policy of its project runs everywhere the account may reach.
  The explicit UID-only mode is `TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION=uid-only`
  (`isolation: 'uid-only'` in the runner): it warns loudly, and the result of
  the run says `uid-only`. It is a **real opt-out**: the policy of a project is
  **not looked for and not passed** — the launcher is never asked about a
  project, the run carries no `--project`, and the level of the run is
  `uid-only`. A run whose configuration says one thing and that does another is
  a run that lies about its own boundary, so the choice of the operator is the
  choice of the run. There is no fallback — a machine that cannot apply
  the policy refuses the run. The **maintenance** mode of the fixed commands
  of the operator is a third mode, but it is not an opt-out and it is not
  reachable from the environment: see the section above.
- The **chat path carries the project**: the request of the backend names the
  directory of the run (`cwd`), because the fail-closed default refuses a run
  without a project.
- The **sandbox of a coding agent** (`src/coding-agent/sandbox.ts`) needs the
  **policy of a project** and the **lifecycle of a session**, and it refuses
  both without them: a runner that declares another isolation is refused
  before anything runs, and every answer is checked against the level the run
  really had (`isolationLevel`, `lifecycleLevel`). The account of the agent is
  not enough for a coding agent — a command of the model is a shell, and the
  checks of the paths of the adapter do not confine a shell. See
  [docs/coding-agent.md](coding-agent.md).

### What a check of the launcher must be

A check counts **only when it ended normally**. A verdict that timed out, was
cancelled, left a process behind, failed its cleanup or was cut off is not a
check that passed — it is a check that could not be made, and the doctor says
`unreachable` instead of `ok`.

- `accountEnforced` compares the uid of a trivial run with the identity the
  launcher names itself, and rules out **root** and the uid of the developer.
  A different uid is not enough: a run as root is a run with more rights, not
  with fewer.
- The verdict on the worktree (`diagnoseWorktree()`) is a **diagnostic**: the
  approval of a tree is the state of the launcher — the operator grants it
  with `agent-account apply` — and 10x-chat never grants it and never
  enforces it. An unknown verdict is never `ok`.

### The doctor reports the configuration of the runner

The doctor answers one question: **can 10x-chat do its ordinary work on this
machine?** The answer is the configuration of the runner, not a wish — a check
that says `ok` for a machine whose runs are refused hides the refusal.

| situation | the doctor says |
|-----------|----------------|
| the launcher has no session API, the lifecycle is `session` (the default) | `unsupported` — the runs of an agent-controlled program are **refused** |
| the launcher has the session API but **not** the hard stop of a scope, the lifecycle is `session` (the default) | `unsupported` — the runs of an agent-controlled program are **refused**: the graceful stop of a scope waits for the timeout of the unit, and the escalation would reach the group of the processes only |
| the launcher has no session API, the lifecycle is `group` (the explicit opt-out) | `ok`, with the **degraded** mode named: the stop of a run reaches the group of the processes only |
| the project has no manifest, the isolation is `project` (the default) | `unsupported` — the runs of that directory are **refused** |
| the project has no manifest, the isolation is `uid-only` (the explicit opt-out) | `ok`, with the **UID-only** warning of the mode |
| the manifest is in force and the worktree is approved | `ok` |
| a check of the launcher did not end normally | `unreachable` — a check that did not end is not a check that passed |

The two opt-outs are told apart: the isolation says what the agent may reach,
the lifecycle says what the stop of a run reaches, and a machine that has
neither says both out loud.

### The session of the launcher, and the lifecycle of a run

The **session API** of the launcher is the handle of the lifecycle of a run:

```
agent-account run --project DIR -- PROGRAM [ARGS...]
agent-account: session: <id>        ← published on stderr, before the program starts
agent-account session <id>           → running | stopped | unknown
agent-account session <id> --stop    → the state AFTER the graceful stop
agent-account session <id> --kill    → the state AFTER the hard stop (the launcher that offers it)
```

- The launcher mints the id of the session and publishes it **from inside
  the scope it created**, on a line of its own, **before** the program of
  the agent starts. 10x-chat takes the **first** line of that shape — the
  one of the launcher. A program that an agent controls may write anything
  later, and a line that comes later is never taken.
- The **scope** holds the whole tree of the invocation, so the stop of a run
  reaches a descendant that left the group of the processes.
- The stop is **verified**: after `--stop` the state is asked again, and
  only the state after the stop counts. `unknown` is never `stopped` — a
  cleanup that could not be confirmed is reported as `cleanupError`, never
  swallowed.
- The **state is an answer only when the answer ended**: the verb has to
  exit normally, with the code 0, and to print exactly `running` or
  `stopped`. A launcher that hung, that was cancelled, that left a process
  behind, whose answer was cut off or that failed did not report the state
  of the scope — whatever it wrote before it died. Such an answer is
  `unknown`, and the exit code of the `--stop` is a **verdict**, not an
  answer: the launcher exits 3 when the scope is not stopped.
- The **argv of the stop is built by 10x-chat**; nothing of the stop is
  taken from the output of a program under the account.
- The **hard stop of a scope is asked for, and only of a launcher that offers
  it**: the help of the verb is the contract the launcher publishes
  (`hardStopIn()`), and a launcher that advertises `--kill` is asked
  `agent-account session <id> --kill` — the launcher kills the tree of the
  run itself, the descendants that left the group of the processes included.
  The state AFTER the kill is the evidence, exactly as after the graceful
  stop. A launcher that does not advertise the verb has only the graceful
  stop, and the limit stays: the run reports the cleanup as not confirmed.
  The **default lifecycle of a run needs both verbs**: a launcher that can
  stop a scope but cannot end it refuses the run of an agent-controlled
  program (see the next section).
- A launcher **without** the API is measured, not assumed:
  `probeAgentAccount()` asks `agent-account session --help` and reports
  `sessionApi` and `hardStop` — the help of the verb is the contract of
  the launcher, and `--kill` is a flag of it. Without the API the group of
  the processes is the only handle there is — and it is **not** a substitute
  for the scope: the run of an agent-controlled program is **refused** (see
  the next section).

- The capabilities of the launcher are measured **once, by one owner**:
  `launcherSessionCapability()` of `src/backend/launcher-client.ts` asks
  `agent-account session --help` and answers `{ api, hardStop }`. The run of
  an agent, the probe of the launcher and the recovery of a scope read that
  one answer — the launcher is never understood in two ways, and a change of
  its contract cannot be reflected in the runner and forgotten in the
  recovery.

### The launch and the scope: two units of the cleanup

The **launch** is the launcher of the account — a host-side program of the
developer — and the **scope** is the unit of the session that owns the tree of
the run. They are two different things, and the id of the session is published
**between** them: the launcher creates the scope and publishes its id before
the program of the agent starts.

So a run has three states of the launch (`LaunchState` in
`src/backend/session-lifecycle.ts` — the one owner of the handshake, of the
state of the launch and of the stops of the scope):

| state | what it is | how a stop reaches it |
|-------|------------|---------------------|
| `starting` | the launcher has not published the id of its scope yet — the launch has **not** reached a scope | the **launcher** is stopped: it is a program of the developer, and the developer may signal it |
| `running` | the scope exists — the id of the session is known | the stop goes through the **scope**, through the session API of the launcher |
| `failed` | the launch is over and it **never reached a scope** — the launcher ended without publishing an id | there is nothing to stop, and the scope of such a launch — if the launcher created one and never named it — is not confirmed. The state is not final in one case: a launcher that publishes the id **while it is on its way out** reaches its scope after all, and the state is `running` again |

- The lifecycle owns the **tree** of the run (the processes of the account),
  and the runner owns the **launch** (the program it started). The lifecycle
  says WHEN the launch is stopped: the runner hands it the handle of the
  child (`stopTheChild` and the `stopChild` of the stop request), and it
  signals the child at the end of the stop anyway — a launcher that is still
  alive would keep the promise of the run pending for ever.
- The **order is the order of the handover**: a launch that is `starting` is
  given a **bounded moment before the launcher is signalled** (700 ms). The
  launcher publishes the id of its scope before it starts the program of the
  agent, and it may be one step away from that — a launcher that is killed
  before it publishes leaves a scope that nobody can name, and the cleanup of
  a launch that was about to be confirmed would be reported as unconfirmed.
- Only the **launcher** is signalled — never the group: the group of the
  invocation may hold the processes of the account, and the developer may not
  signal those.
- The **cleanup of the scope is not confirmed** while the launch is still
  `starting`: a scope that the launcher created and never named is a scope
  nobody can stop. The run says so (`cleanupError` and `orphaned`) — it never
  claims a cleanup it could not confirm.
- When the handover did not happen, the launcher **is** signalled, and a
  **second bounded moment** (700 ms) waits for an id that is published while
  the launcher is on its way out — a scope that can be named is a scope that
  can be stopped. The hard stop (the SIGKILL) does not wait at all.
- The **observer stays alive** while the launch is `failed`: the id of a
  scope that is published after the launcher was given up on is still heard,
  and the scope of that id is stopped through the session API. A launch that
  was given up on is not a launch whose scope is lost — the scope is the
  truth, and a scope that is named can be stopped.

### The lifecycle of a run: the scope or the group

The **isolation** says what the agent may reach; the **lifecycle** says what the
stop of a run reaches. They are two axes, and they are told apart everywhere.

| lifecycle | what the stop of a run reaches | when |
|-----------|-------------------------------|------|
| `session` (the default) | the **scope of the session** of the launcher — the whole tree of the run | the launcher has the session API **and** the hard stop of a scope |
| `group` | the **group of the processes** only — a descendant that left the group outlives it | the explicit opt-out of a developer |
| `maintenance` (the fixed commands of the operator) | the scope when the launcher has the API, the **group of the processes** otherwise | not a lifecycle of its own — it is the path of the commands that compose no model |

The lifecycle is an **explicit mode**: it is not chosen by the launcher, and it
is not derived from what the launcher happens to offer. The session mode needs
**both** verbs of the launcher, the group mode uses the scope of the session
**not at all** — even when the launcher has it — and the maintenance path is
the one that tolerates the limited cleanup, with a warning about it.

- The default is **fail closed**: a launcher **without** the session API **refuses**
  the run of an agent-controlled program. The group of the processes is **not** a
  substitute for the scope: a descendant that called `setsid()` is in the scope and
  not in the group, so the stop of the group does not reach it. The refusal names
  the way out — a launcher with the API, or `TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE=group`.
- The default needs **both** verbs of the launcher: the session API **and** the hard
  stop of a scope (`agent-account session <id> --kill`). The graceful stop of a
  scope waits for the own timeout of the unit before the kernel kills what is
  left, and the escalation of a stop reaches the group of the processes only — a
  descendant that called `setsid()` and ignores the SIGTERM outlives a cancelled
  run. A launcher with the API and without that verb **refuses** the run of an
  agent-controlled program **before the program starts**: a refusal before the
  handover is the only refusal that leaves nothing behind.
- `TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE=group` is the explicit opt-out of a developer:
  the scope of the session is **not** used, whatever the launcher offers — a launcher
  that predates the API, or one that cannot kill a scope. It is **loud** (a warning on
  the first run), it is a mode of its own, and every run says which lifecycle it had:
  `lifecycleLevel: 'group'`. It is **not** the UID-only mode —
  `TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION=uid-only` says what the agent may reach, the
  lifecycle says what the stop of a run reaches.
- The **fixed commands of the operator** (`maintenanceProcessRunner()`) are not
  agent-controlled: they compose no model, so a launcher without the session API does
  not refuse them — they run with the group of the processes, and they say so out loud.
  The same is true of a launcher that has the session API but cannot kill a scope: the
  command runs with the graceful stop of the scope, and it says out loud that the
  escalation of its stop reaches the group of the processes only.
- A launcher that **has** the session API and publishes **no id** on a run that
  **succeeded** breaks its protocol: the lifecycle of the run cannot be bound to a
  scope, so the run **fails** and never falls back to the group. A run that **failed**
  keeps its failure — a program that could not be started never reaches the scope, and
  the launcher publishes no id for it ("a launch that never reached the scope leaves
  it none") — and its cleanup is reported as not confirmed.

### The two units of the cleanup: the group and the scope

The **group of the processes** and the **scope of the session** are two different
units of the cleanup, and the runner says which one it is:

  cleanup that is done, and the escalation is dropped with it.
  is still in the scope, so the death of the group says **nothing** about the
  lifecycle. The escalation is **not** dropped when the group disappears, the
  stop of the scope is asked for even when the group is already gone, and the
  report of the run is written only **after** the cleanup of the invocation is
  over — the escalation is a **promise**, not only a timer.
- **In the `group` mode the group is the unit**: a group that is gone is a
  cleanup that is done, and the escalation is dropped with it.
- **In the `session` mode the scope is the unit**: a descendant that left the
  group is still in the scope, so the death of the group says **nothing** about
  the lifecycle. The escalation is **not** dropped when the group disappears, the
  stop of the scope is asked for even when the group is already gone, and the
  report of the run is written only **after** the cleanup of the invocation is
  over — the escalation is a **promise**, not only a timer.

This is the defect the eleventh review named: the `close` of the run looked at
the group alone (`invocationAlive()`), so a leader that ended quickly dropped
the escalation while the scope was still alive — and the descendant that left
the group was still there. The fix is in the seam
(`src/backend/process-runner.ts`): the branch of the group that is gone has two
paths, and only the path **without** a lifecycle drops the escalation.

The lifecycle of a run is an **explicit state machine** and not a set of flags
(`ScopeState` in `src/backend/session-lifecycle.ts`):

    starting --the id of the scope is published--> running --a stop is asked--> stopping --the state AFTER the stop--> stopped
                                                 |                                  |
                                                 +----the scope cannot be asked-----> unknown

- `stopped` is **final**: a scope that was stopped stays stopped, and a stop
  that is late cannot un-stop a scope that another stop already stopped.
- A scope that is being stopped is **not** a scope that is stopped: the report
  of the run carries `running` while the stop is on its way, and only the state
  AFTER the stop is the evidence of the cleanup.
- `unknown` is never a cleanup — a scope that could not be asked confirms
  nothing, and the run says so (`cleanupError` and `orphaned`).

### A stop of a run is one stop

The **timeout** and the **cancellation** are two ways to ask for the same thing,
and the runner holds them in **one state of the requested stop**: the first
request wins, and the second one does not send a second signal. Before the
thirteenth review the two paths were apart — the cancellation remembered that
it had to wait for the pid, and the timeout did not — so a timeout and a
cancellation that met sent **two** SIGTERMs (a second stop of the scope), and a
stop that was asked for before the process had a pid could be delivered into the
void.

- The stop is **delivered when the process is there**: the event of the spawn
  asks for it, and the signal it carries reaches the group of the invocation.
- The first signal of the stop goes **once**: one SIGTERM, and one escalation.
- A stop that could **not** be delivered is **not** a confirmed cleanup: the
  report of the run says that the cleanup is not confirmed (`cleanupError`).

### What the launcher owes us (upstream)

Two gaps of the protocol of the launcher are **requests to agent-isolation**, not
problems of this adapter — 10x-chat does not build a protocol on top of a
human-readable one, and it does not implement a cgroup supervisor of its own. The
third gap of the last rounds — the **hard stop of a scope** — is **delivered**
(upstream pull request #78):

- **A versioned machine protocol.** The id of the session arrives as a line of text on
  the shared stderr of the run (`agent-account: session: <id>`), the identity of the
  account is read from a sentence of a verdict, and the verdict about a worktree is a
  set of `FAIL` lines. A boundary that speaks in text cannot be parsed safely by a
  client, and the id of the session must not share a channel with the output of a
  program that an agent controls. The launcher should answer with **JSON with explicit
  fields and stable error codes**, on a channel of its own (a pipe, a file descriptor,
  a field of an envelope).

  The naive forging of the id does **not** apply: the launcher publishes the id
  **before** the program of the agent starts, and only the first line of that shape
  is taken. What is left is the protocol itself — text without a version, without
  stable error codes and without a control channel of its own — and the answer to it
  is upstream, not a second parser in this repository: a better parser of a worse
  contract is not a fix. Until the protocol exists, the contract 10x-chat reads is
  the contract of the **pinned commit** of the launcher (see
  [docs/external-clis.md](external-clis.md)), so the text does not move under the run.
- **A hard stop of the scope.** `agent-account session <id> --stop` is a *graceful*
  stop: systemd waits for the unit's own timeout before the kernel kills what is
  left. A program that ignores the SIGTERM therefore keeps the scope alive for that
  whole timeout — 45 to 90 seconds on a default installation — and the stop of the
  scope does not end in the bound of the runner. The launcher should offer a hard stop
  of the scope — the verb we ask for is `agent-account session <id> --kill`, the
  `systemctl --user kill --kill-whom=all` of the scope `agent-session-<id>.scope` of
  the **user manager of the account** (the developer may not signal it), answered
  with the state of the scope afterwards — so that the cleanup of a run ends in the
  bound of the runner.

  **The client half of that verb is in place**: 10x-chat asks for it as soon as the
  launcher advertises it — the help of the verb is the contract (`hardStopIn()`),
  never a declaration — and the escalation of the SIGKILL carries it: the launcher
  kills the scope, the whole tree of the run goes with it, the descendants that left
  the group of the processes included, and the state AFTER the kill is the evidence.
  A launcher that does not advertise the verb is asked nothing it cannot answer.

  **The verb is DELIVERED** (upstream pull request
  [#78](https://github.com/gazon1/agent-isolation/pull/78), merged as
  `be286f923372c1dbd47d6ea4b03c47abf48a92b2`): the launcher kills every process
  the scope holds in one operation, through the cgroup, and answers with the state
  AFTER the kill — `running` or `unknown` is a failure (exit 3), never a success.
  The commit the CI job pins is that commit, and the job **FAILS** when the
  launcher of the pin does not offer the verb: the strong e2e is **mandatory**
  there, and the property is asserted, not measured as a limit.

  A launcher **without** the verb (the one on a machine that is not the CI) keeps
  the limit: an escaped descendant may outlive the timeout of the run. This is an
  **accepted limitation** of such a launcher, reported and not hidden — the scope
  is not `stopped`, the run carries `cleanupError` and `orphaned`, and the e2e
  scenario asserts the honest report instead of a cleanup that did not happen.
  **The guarantee of the lifecycle of a run is not met with that launcher**, and
  it is not counted as met.

- **A versioned contract of the capabilities.** The capability of the hard stop is
  measured by the **text of the help** of the verb (`hardStopIn()`) — the help
  proves that the verb is **advertised**, and not that the command really ends the
  whole scope. It is a **syntax pre-check**, not a proof of the guarantee. The
  launcher should publish its capabilities as a **versioned value** (a version and
  the list of the verbs it offers), so that the client does not have to read a help
  text to know what it may ask for. Until that exists, the guarantee itself is
  proven by the **integration test** of the e2e — the scenario that asserts the
  strong property — and the launcher of the CI job is the **pinned commit** that is
  audited there. The job **FAILS** when the pin does not offer the verb, so the
  guarantee is never measured as a limit by mistake.
- **A handshake of the scope.** The launcher publishes the id of the scope on the
  shared stderr **before** the program of the agent starts, and 10x-chat writes
  that id into the ledger of the workflow — but the two steps are apart: the
  publication is a line of text on a pipe, the write is a file, and a
  coordinator that dies between them leaves a scope that the workflow **cannot
  stop** — there is no id in the ledger and there is a running tree in the
  launcher. The launcher should close the window itself: it creates the scope,
  it publishes the id, it **waits for the confirmation of the host** (the write
  of the ledger, acknowledged over the control channel of the run), and only
  then it starts the program of the agent. The alternative is a launcher that
  stores the scope under a **stable invocation id** the host may ask for after
  the restart of the coordinator, so that the id of a scope never has to travel
  through the crash window.

  Until the handshake exists, 10x-chat keeps the **fail-closed** behaviour and
  does **not** claim the opposite: a turn that may still be running and wrote no
  scope down **blocks** the recovery (the workflow does not start a second
  agent), and the scope of such a run is stopped by a **human** through the
  launcher — the e2e scenario `does not start a second agent when the scope of
  the run was never written down` proves exactly that: the process of the agent
  is alive, the ledger holds no scope, the recovery blocks, and the scope is
  stopped through the launcher by hand.

Until then, 10x-chat **measures** both limits. The e2e scenario `measures the limit
of a launcher that has no hard stop of a scope` runs them at once (a descendant that
left the group **and** ignores the SIGTERM) and asserts that the run reports the
cleanup as **not** confirmed. A launcher that offers the hard stop runs the other
scenario instead — `the scope of the session ends the descendant that left the group` —
which asserts the **strong** property: the scope is force-killed, the descendant is
really gone, the state of the scope is `stopped`, and the run carries neither
`cleanupError` nor `orphaned`. **In the CI job the strong scenario is the one that
runs**, and the job fails when the launcher of the pin does not offer the verb.

The third scenario measures the **fix of the eleventh review**: `the scope of the
session outlives the group of the invocation` — the leader of the invocation ends
quickly, the descendant that left the group is still in the scope, and the
escalation has to reach the hard stop of the scope **even though the group is
gone**. The scenario asserts the strong property where the launcher offers the hard
stop (`sessionState === 'stopped'`, no `cleanupError`, no `orphaned`, the descendant
is really gone, and the hard stop happened **before** the timeout of the unit —
`DefaultTimeoutStopUSec` is read from the machine) and the honest limit where it
does not.

## What is guaranteed, and what is not

**Guaranteed** by the handover:

- the program of the model runs as the **account of the agent**, not as the
  developer — it cannot read the private files of the developer and cannot use
  the credentials of the developer;
- the **argv** is handed over as it is — no shell builds a command line;
- the **stdin**, **stdout**, **stderr** and the **exit status** of the program
  are the ones of the run; the output is bounded (8 MiB per stream) and the
  secrets of the diagnostics are redacted. The **stderr** of the run also
  carries the diagnostics of the launcher — the id of the session is published
  there, and the id of the session is read from there — so the stderr of the
  program is *in* the stream and not the whole of it;
- the **timeout** and the **cancellation** of the run reach the tree of the
  process: the runner signals the group of the invocation **through the
  account** (the developer may not signal the processes of the account),
  escalates from SIGTERM to SIGKILL, and **awaits** the stop — a failed stop
  is reported as `cleanupError`, never swallowed. The stop does not depend on
  the directory of the invocation: the tree may be gone by the time the
  cleanup runs, and a cleanup that needs it fails exactly when it is needed;
- the **group of the processes and the scope of the session are two different
  units of the cleanup.** Without a lifecycle the group is the unit — a group
  that is gone is a cleanup that is done. With a lifecycle the scope is the
  unit: the death of the group **neither cancels the escalation nor ends the
  lifecycle**, the stop of the scope is asked for even when the group is
  already gone, and the report of the run is written only after the hard stop
  is over. The lifecycle is an explicit state machine (`starting` → `running` →
  `stopping` → `stopped`, plus `unknown`), not a set of flags: `stopped` is
  final, a scope that is being stopped is reported as `running`, and `unknown`
  is never a cleanup;
- the **two signals are two different stops.** The SIGTERM is the graceful
  one: with the session API it stops the **scope** of the session, which owns
  the whole tree of the run. The SIGKILL is the hard one — systemd stops a
  scope by waiting for the unit's own timeout before the kernel kills what is
  left, so a program that ignores the SIGTERM would keep the run pending for
  that whole timeout. The escalation therefore asks the **launcher** to kill
  the scope — the verb `agent-account session <id> --kill`, of a launcher that
  advertises it (`hardStopIn()` reads the help of the verb: the capability is
  measured, never declared). The launcher kills the tree of the run itself, the
  descendants that left the group of the processes included. A launcher that does
  not advertise the verb has only the **group** of the invocation to kill,
  through the account — and **only the group**: a descendant that left the group
  is in the scope, and a signal to the group does not reach it. The **hard stop
  of a scope is the business of the launcher** (agent-isolation); this adapter
  asks for it and never names a unit of systemd of its own. The grace period
  between the two signals is armed **before** the first stop is awaited: a stop
  that takes long must not delay the signal that follows it, and a run that waits
  for it is a run that hangs;
- the **scope that owns the run** is stopped with it, and the state after the
  stop is verified: `stopped` is a confirmed cleanup, `unknown` is not one. A
  scope that is still `running` or `unknown` after the stop is reported as
  `cleanupError` **and** `orphaned`: the cleanup of the run is **not**
  confirmed, and the caller is told that a process of it may still be there;
- the **scope is the evidence of the cleanup.** A scope that is `stopped`
  holds no tree of the run, so the cleanup is confirmed — whatever the
  intermediate stops of the group said: a group holds the launcher of the run
  itself, a process of the **developer**, which the account may not signal, so
  the kill of the group answers with a failure (`the launcher answered 1`)
  even when it took the whole tree down. A scope that is still `running`, or
  that could not be asked at all, confirms nothing: the failure of the group
  stays the failure of the cleanup. And a scope whose state was not reported
  by an answer that **ended** is not a scope that is `stopped`: it is
  `unknown`, and `unknown` is never a cleanup;
- the program runs in the directory the caller names (`cwd`);
- the **level of the isolation** the run really had is in its result.

**Not guaranteed** — the limits are named so nobody reads more into them:

- **A separate UID is not a project boundary.** The account may read every
  path the permissions of the host let it read; it is not limited to one
  worktree by its own account. The project isolation (a mount namespace, the
  manifest of the project, the root-owned host policy) is a property of the
  launcher of the machine — 10x-chat neither writes a manifest nor resolves
  one.
- **The cleanup is confirmed for the scope of the session — when the
  launcher has the session API.** The group of the processes is stopped when
  the program ends **on its own** as well — a run does not leave a live group
  behind; `keepGroup` is the named exception (the ChatGPT backend keeps the
  group, because the CLI owns the session of the browser) and it is reported
  as `leftBehind` — the run is over, and the processes that outlive it are
  named, not hidden. A **descendant that leaves the group** is out of reach of
  the group: a program that calls `setsid()` sits in a session of its own, and
  the stop of the invocation does not reach it. The **scope of the session**
  does reach it — that is what the scope is for — and the scope is stopped and
  its state verified (see the section above). A launcher **without** the
  session API has no such handle: the run of an agent-controlled program is
  **refused**, and the group of the processes is the only handle there is in
  the explicit mode of a developer (`TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE=group`),
  which says so out loud and says it in the result of every run
  (`lifecycleLevel: 'group'`). The limit is a limit and not a promise, and the
  e2e measures it instead of hiding it. A group that outlives the forced kill
  is reported as `orphaned` — the cleanup is not confirmed.
- **The stop of a scope is graceful, and that has a price.** The launcher stops
  a scope as a unit and systemd waits for the timeout of the unit (45–90 s on a
  default installation) before the kernel kills what is left, and the launcher
  of the pinned commit has **no** hard stop of a scope. A descendant that left
  the group of the processes **and** ignores the SIGTERM therefore outlives the
  timeout of the run: it is in the scope, and the scope is still stopping. This
  is an **accepted security limitation** of the adapter — it is reported, not
  hidden (the run carries `cleanupError` and `orphaned`, and the state of the
  scope is not `stopped`), the e2e scenario asserts the honest report, and the
  verb that ends a scope at once is an upstream request
  (`docs/external-clis.md`, "What the launcher owes us"). **The scope therefore
  does not always end within the two seconds of the grace of the runner** — with
  the pinned launcher it does not end within them at all, unless the program of the
  run stops on its own. 10x-chat does not claim it.
- **The hash around a run is a detection, not a pinning.** The guarantee of the
  file is the one of the shared toolchain (see below).
- **The launcher is not trusted blindly** — the trust check is detection, and
  the window between the check and the `execve` stays open.
- **Linux only.**

The opt-out `TEN_X_CHAT_AGENT_ACCOUNT=off` turns the account off. It is the
decision of a developer who runs the CLI outside of the isolation, so it is
**loud**: a warning at the start of the CLI, a warning at the first run and
`unsupported` in the doctor. It is never a fallback, and it must not be set
in a service environment.

## The toolchain and the HOME of the agent

The launcher sanitizes the environment (`env -i`) and does not pass an extra
descriptor on, so the program runs **by its path** under the account. The
operator provisions that side of the boundary:

- the **toolchain** — the CLIs the account runs — lives in a directory the
  account can read and cannot write (root-owned, or group-owned and read-only
  for the account). The hash that the ChatGPT backend takes around a run is an
  additional diagnostic, not a security boundary: the directory is what
  protects the file.
- the **HOME of the agent** (`/home/agent`) holds the state of the account:
  the profile of Chrome, the token of `chatgpt-use`, the login of
  `notebooklm` and the config file of 10x-chat. A deployment has to provision
  them there.
- the **worktree of the run** must be reachable by the account (the group of
  the agent, the directories `2775`, the files `664`/`775`). The launcher
  says whether the tree holds its invariants (`agent-account check <tree>`);
  the doctor reports that verdict as a **diagnostic** and the runner warns
  about it — the isolation still holds, the agent simply cannot reach the tree.

### The CLI of the backend is resolved in the shared toolchain

The CLI of the backend (`chatgpt-use`) is **not** looked up in the `PATH` of
the developer: the account runs it, and the `PATH` of the developer is a
`PATH` the developer may write. It is resolved in the **shared toolchain** —
`/usr/local/bin`, `/usr/bin`, `/bin`, in that order — and the file that
answers is the file that was checked.

The ownership of that file is a **trust check of its own**
(`inspectTrustedProgram()` — the same rule as the launcher): a regular file,
owned by root or by the developer, and no directory of its path writable by
the group or by others. The doctor reports it as `chatgpt-use:toolchain` —
`ok` when nobody may replace the program, `unsupported` when somebody may. A
CLI that anybody may replace is a CLI of the developer, not of the account.

The **login** applies the same check before it runs `chatgpt-use init` under
the account of the agent: the setup of the token is a program of a third
party, and a program that another user may replace is not a boundary. The
resolution and the check are **one** mechanism (`resolveTrustedToolchainProgram()`
in `src/backend/chatgpt-use.ts`), so the login and the doctor never disagree
about the file they run — and there is no second, weaker check for the login.

The directories of the toolchain are the seam of the tests: the doctor, the
backend and the login take them as the option `toolchainDirs`. The
environment may name them too (`TEN_X_CHAT_TOOLCHAIN_DIRS`, colon-separated) —
the named directories **replace** the default toolchain, they do not extend it,
so a stub of the CLI is the program that runs and the program the doctor
checks.

## The tests

- `tests/agent-account-runner.test.ts` — the handover with an injected fake:
  the argv, the directory of the run, the deadline, the input, the
  cancellation, the launcher that is not there or is not trusted (**no host
  call at all**), the stop through the account (and that it does not depend on
  the directory of the invocation), the escalation of the signals, the forged
  diagnostics of a child that are never executed, the levels of the isolation
  and the capabilities the probe measures — a launcher that names another uid,
  a program that ran as root, a verdict that timed out, a verdict whose answer
  was cut off. The **UID-only mode names no project**: the launcher is never
  even asked about one, and the level of the run is `uid-only`.
- `tests/process-runner.test.ts` — the seam itself: the runner **awaits** the
  stop of the invocation, the failure of the stop is in the report
  (`cleanupError`), the escalation to SIGKILL kills a process that ignores
  the SIGTERM, and a group that outlives a leader that ended on its own is
  reported as `leftBehind`. A **cancellation is never lost**: the signal is
  read again after the listener is registered, and a cancellation that came
  before the process had spawned waits for the pid instead of leaving the
  process running. The **two units of the cleanup** are measured apart: a
  descendant that left the group does **not** cancel the escalation while a scope
  owns the run (the scope is stopped after the grace), and a group that is gone
  without a scope does **not** wait for an escalation that was never needed (the
  run ends at once). **A stop is one stop**: a timeout and a cancellation that
  come together send one SIGTERM and one escalation, and a timeout that came
  before the process had spawned is not lost — the stop waits for the process,
  and the lifecycle is asked only after the pid is there.
- `tests/launcher-client.test.ts` — the state of a scope is an **answer only
  when the answer ended**: the code, the timeout, the cancellation, the cut
  answer, the process left behind, the failed cleanup and the launcher that
  could not be started are all `unknown`, and `unknown` is never `stopped`.
  The stop is verified by the state **after** it — the exit code of the stop
  is a verdict, not an answer.
- `tests/doctor.test.ts` — the two checks of the launcher: the account of
  the agent and the policy of the project are told apart, the path that is
  used and the verdict of the trust check are named, and a launcher that does
  not work — or a worktree the launcher could not judge — is never reported as
  working. The third check is the **ownership of the CLI of the backend**:
  a toolchain that anybody may replace is reported as `unsupported`.
- `tests/backend-chatgpt-use.test.ts` — the **shared toolchain**: the CLI of
  the backend is resolved in the toolchain and not in the `PATH` of the
  developer, the first directory of the toolchain wins, and the program that
  is run is the file that was resolved — not the name of it.
- `tests/login-cli.test.ts` — the split of the login: the setup of the token
  runs under the account of the agent, the status of the login as the
  developer. The setup **refuses** a CLI that anybody else may replace — the
  trust of the toolchain is checked before the CLI is started, with the same
  rule the doctor applies to the same file.
- `tests/agent-account-maintenance.test.ts` — the **real** runner with a real
  launcher: a maintenance command runs without a directory and names no
  project, the fail-closed mode refuses a run without a directory, and the
  login and the doctor ask the CLIs under the account without one. A fake
  that ignores the directory of a run would hide exactly that.
- `tests/e2e/agent-account.e2e.ts` — the **real launcher** of the machine:
  the program runs as the account and not as the developer, the argv, the
  stdin, the stderr and the exit status survive, the directory of the run is
  the one that was named, a timed-out run leaves no process behind, the
  escalation kills a process that ignores the SIGTERM, and the verdict of the
  worktree is measured.
  The suite measures the **two guarantees apart**: the scenarios of the
  account run through the explicit UID-only runner — the account guarantee
  needs no policy of a project, and a launcher that cannot apply one cannot
  show the other — and the scenarios of the project run through the
  fail-closed runner, where they are **skipped** unless a real run of the
  launcher confirmed the policy of the project. The **scope of the session** is the handle of the
  lifecycle: the descendant that left the group of the processes is gone with
  the scope, and the mandatory job asserts that property — a launcher without
  the session API **fails** the mandatory job instead of passing it on a
  weaker one. A local machine without the API measures the limit instead:
  the scenario sees the descendant survive the stop of the invocation and
  stops it through the account. The **third scenario** measures the two units
  apart: `the scope of the session outlives the group of the invocation` — the
  leader ends quickly, the scope outlives the group, and the hard stop of the
  scope has to reach the descendant that left the group **before** the timeout
  of the unit.

The integration tests need the launcher of the machine, so they **skip**
themselves where there is none. A CI job that is meant to check the isolation
must not skip: `TEN_X_CHAT_AGENT_ACCOUNT_E2E=1` turns the missing launcher
into a **failure** of the environment instead of a skip.

The scenarios that need a place the account can reach and a launcher that
applies the policy of a project are **gated on what was measured**: the root of
the fixtures is the first one the account can really read, and the scenarios of
the project isolation run only where a real run of the launcher confirmed the
policy. The symlink scenario places its target **outside** the tree of the
project and **readable** (`0644`), so the block it asserts can only come from
the policy of the launcher.

```bash
bun run test:e2e tests/e2e/agent-account.e2e.ts
TEN_X_CHAT_AGENT_ACCOUNT_E2E=1 bun run test:e2e tests/e2e/agent-account.e2e.ts
```

The CI job of the isolation is `agent-account` in
`.github/workflows/ci.yml`: it installs the launcher of
[agent-isolation](https://github.com/gazon1/agent-isolation), provisions the
account, asks the launcher for its verdict and runs the scenarios with
`TEN_X_CHAT_AGENT_ACCOUNT_E2E=1`.

The job prints **the facts of the machine** before the verdict of the
launcher — the group of the agent, its members, the ACLs of the worktree,
the mode of the directories and the probes of the bits under the account.
A refusal of the launcher is then read from the machine itself and not
from the message of the launcher alone.
