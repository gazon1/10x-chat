# The threat model and the acceptance criteria of the account of the agent

This document fixes **the invariants of the boundary** before anything changes:
what the account of the agent guarantees, what it does not, and which test proves
each guarantee. It is the answer to the twelfth review of pull request #164, and
it **changes no behaviour** — every invariant below is one the code already
holds, and the matrix of the mandatory scenarios is checked against the suite.

The contract of the boundary itself is in
[docs/agent-account-runner.md](agent-account-runner.md); the dependencies are in
[docs/external-clis.md](external-clis.md).

## The three facts of a run

A run has **three** outcomes, and they are often mistaken for one:

| Fact | What it says | Where it is in the result |
|---|---|---|
| the command ended | the program of the run is over, with its own exit status | `code`, `stdout`, `stderr` |
| the group of the processes is gone | no process of the invocation is left in the group | the absence of `leftBehind` |
| the scope of the session is stopped | the whole tree of the run is gone | `sessionState`, `cleanupError`, `orphaned` |

They are **independent**, and the result keeps them apart: a run that ended with
`code: 0` and a scope that answered `unknown` is **not** a clean success — the
command succeeded and the cleanup is unconfirmed. Nothing is folded into the exit
status of the program, and the cleanup of a run is never reported as a success
because the program was happy.

The unit of the cleanup is the **scope** when a launcher owns one, and the **group
of the processes** when it does not — never the leader, and never the fact that a
program exited with the code 0.

## The invariants

The invariants that are mandatory for the correctness of the boundary. Each of them
forbids something, is enforced in one place, and is proven by one test.

| Invariant | What it forbids | Where it is enforced | The test that proves it |
|---|---|---|---|
| **Fail closed for the agent-controlled commands** | running a command of the model as the developer when the launcher is missing or untrusted | `createAgentAccountRunner()` — the trust check and the refusal before the program starts | `refuses to run a program when the launcher is not there`, `refuses to run a program through a launcher that anybody else may replace` |
| **The isolation and the lifecycle are two axes** | calling a UID-only run a project isolation, or a process group a full cleanup of the tree | `isolationLevel` and `lifecycleLevel` are separate fields of the result | `names no project in the UID-only mode, even when the project has one`, `runs with the group of the processes when the developer asks for it` |
| **The policy of a project is mandatory by default** | continuing a run whose manifest was found but not applied, or calling a missing manifest a policy | the fail-closed mode — the run is refused before the program starts | `refuses a run whose project policy is not in force`, `refuses a run whose project has no manifest` |
| **One owner of the lifecycle per run** | stopping the processes of a run by two independent mechanisms at once | one `ProcessLifecycle` in the seam; every stop is awaited before the result | `awaits the stop of the invocation before it reports the run` |
| **The scope is the unit of the cleanup in the session mode** | taking the death of the leader or of the group for a proof that the scope is stopped | the two units of the cleanup in the seam | `keeps the escalation of the stop when the group is gone and a scope owns the run` |
| **`unknown` is never `stopped`** | turning a timeout, a cancellation, a cut answer or a failure of the launcher into a successful cleanup | `stateOfSession()` and the scope state machine | `never counts an unknown state as a cleanup`, `confirms nothing when the answer was cut off` |
| **A successful run in the session mode gets a session id** | falling back to the group of the processes after a broken protocol | the id is the handle of the lifecycle; no id, no run | `fails the run whose launcher published no session id`, `never falls back to the group when the launcher published no session id` |
| **The signals and the confirmation of the state are two things** | taking the exit code of a `--stop` for the evidence of a cleanup | the state is asked again after the stop, and only the state counts | `trusts the state of the scope and not the exit code of the stop` |
| **The stop does not depend on the directory of the run** | losing the cleanup when the worktree is gone or unreachable | the stop of the scope is asked by the id of the session, never by the path | `does not stop the invocation through the directory of the run` |
| **The exceptions are named** | leaving a descendant or a browser session behind after an ordinary end | the group is stopped on a normal exit too; `keepGroup` is the named exception | `stops the group that outlives the leader that ended on its own`, `reports the group it was told to keep` |
| **A stop of a run is one stop** | sending a second SIGTERM when a timeout and a cancellation meet, or losing a stop that was asked for before the process had a pid | one state of the requested stop in the seam; the first signal goes once, and a stop that waits for the process is delivered when it is there | `sends one stop when the timeout and the cancellation come together`, `stops a process whose timeout came before it had spawned`, `asks the lifecycle for the stop when the timeout came before the spawn` |

The properties of the implementation below the line are **not** invariants of the
boundary: they are the way it is built, and a change of them is allowed as long as
the invariants hold.

- The **id of the session arrives on the stderr** of the run, in one line of a
  strict format, published by the launcher before the program of the agent starts.
  The parser is strict: a line of another shape carries no id, and a chunk that
  cuts a line in half is held until the line is whole —
  `takes the id of a line of the launcher`, `refuses a line of another shape`,
  `takes the session of a line that the stream cut in half`.
- The **help of the launcher is a syntax pre-check**, not the proof of a
  capability: `hardStopIn()` says that the verb is advertised, and the e2e says
  that it works.

## The acceptance criteria

### The matrix of the mandatory scenarios

The minimum set of scenarios that has to hold before the work is done. Every row
names the test that proves it — the unit suite for the coordination of the
adapter, the e2e for the behaviour of the launcher and of systemd.

| Scenario | The result that is expected | The test that proves it |
|---|---|---|
| The launcher is missing | the agent-controlled command does not start | `refuses to run a program when the launcher is not there` |
| The launcher is untrusted | the refusal comes before the launch | `refuses a launcher that anybody else may replace` |
| The launcher failed before the program started | the original failure is kept; the absence of an id is allowed | `keeps the failure of a run whose launcher reached no scope` |
| The launcher succeeded but published no id | a protocol violation, without a fallback | `fails the run whose launcher published no session id` |
| The project has no manifest | `none`; the behaviour follows the mode that was chosen | `refuses a run whose project has no manifest`, `says that a project without a manifest has no policy` |
| The manifest is there, the launcher did not apply it | `unavailable`; the run is refused in the project mode | `refuses a run whose project policy is not in force` |
| The policy of the project is in force | the run happens in the context that was allowed | `names the project of the run when the launcher applies its manifest` |
| A descendant stayed in the group | an ordinary end leaves nothing behind without an explicit `keepGroup` | `stops the group that outlives the leader that ended on its own` |
| A descendant called `setsid()` | the stop of the group does not reach it; the stop of the scope does | `stops the scope of the session instead of the group of the processes`, and the e2e `the scope of the session outlives the group of the invocation` |
| The graceful stop did not finish the scope | the escalation that is provided for it runs | `asks for the hard stop when the graceful stop did not finish the scope` |
| The launcher answered `unknown` | the cleanup is not confirmed | `never counts an unknown state as a cleanup` |
| The launcher hung, or its answer was cut off | the cleanup is not confirmed | `confirms nothing when the launcher did not answer in time`, `confirms nothing when the answer was cut off` |
| The group is gone, the scope is alive | the escalation of the scope is not cancelled | `keeps the escalation of the stop when the group is gone and a scope owns the run` |
| The worktree is unreachable when the cleanup runs | the cleanup does not depend on the directory | `does not stop the invocation through the directory of the run` |
| `keepGroup` is on | the group that was kept is named in the result | `reports the group it was told to keep` |
| A maintenance command | it gets no policy of a project, and no environment opt-out makes it reachable | `runs a fixed command without a directory` (tests/agent-account-maintenance.test.ts) |
| `uid-only` | the manifest is neither looked for nor passed, and the result says `uid-only` | `names no project in the UID-only mode, even when the project has one` |
| The `group` lifecycle | the result says `group`, and never passes it off as the session lifecycle | `runs with the group of the processes when the developer asks for it` |
| The timeout came before the process had spawned | the stop is not lost: it waits for the process, and it is one stop | `stops a process whose timeout came before it had spawned`, `sends one stop when the timeout and the cancellation come together`, `asks the lifecycle for the stop when the timeout came before the spawn` |

The unit tests are **not** a proof that a scope is stopped — they are the proof
that the coordination of the adapter is right. The proof that the scope really
ends is the e2e against the real launcher of the machine, and the two levels are
kept apart on purpose: neither replaces the other.

### The bounded cleanup of a run is a criterion — with the pinned launcher

The review asks for one of two requirements to be chosen **explicitly**. The
first one is the one that is implemented here now:

- **A cleanup that ends in the bound of the runner IS a criterion of this pull
  request** — with the launcher that the CI job pins. The launcher of the pinned
  commit (`be286f92`, the commit of the upstream pull request #78) offers the hard
  stop of a scope (`agent-account session <id> --kill`): SIGKILL to every process
  the scope holds, in one operation, through the cgroup — so a descendant that left
  the group of the processes and ignores the SIGTERM dies with the scope, and the
  cleanup of the run ends in the bound of the runner instead of waiting for the
  unit's own stop timeout (45 to 90 seconds).
- **The state AFTER the kill is the evidence**, read independently: `running` or
  `unknown` after the kill is a failure (exit 3), never a success, and `unknown`
  is never `stopped`. The scope is asked before the kill, so a scope that holds
  nothing is not signalled at all, and the whole operation is bounded (the kill
  gets 5 s, the state after it what is left of a 2 s settling wait) — a question
  that ran out of time was not answered, so it is never a state and never a
  cleanup.
- **The strong e2e is mandatory**: the CI job FAILS when the launcher of the pin
  does not offer the verb, and the scenario `the scope of the session ends the
  descendant that left the group` asserts the property itself — the descendant is
  gone, the scope is `stopped`, and the run carries neither `cleanupError` nor
  `orphaned`.
- **What is still claimed for a launcher without the verb** (the one installed on a
  machine that is not the CI): the cleanup is **reported** as it is — the scope
  that is still there is `sessionState: 'running'` (or `unknown`), the run carries
  `cleanupError` and `orphaned`, and the e2e asserts that honest report instead of
  a cleanup that did not happen. Nothing in the documentation or in the result
  claims that the scope always ends within two seconds with such a launcher.

### The documentation describes the verified guarantees of a version

A guarantee is written down only for the **measured** launcher: the version that
the CI job installs by its own name, and the behaviour that the e2e of that job
asserts. A capability that is only advertised by a help text is named as a
pre-check and never as a guarantee.

## What happens without each guarantee

| The guarantee is missing | What happens |
|---|---|
| the launcher | the run of an agent-controlled program is **refused** — never a silent fallback to the host runner |
| the trust of the launcher | the run is **refused** before the program starts; not a single call of the launcher is made |
| the session API of the launcher | the run of an agent-controlled program is **refused** (the group is not a substitute for the scope); the explicit mode of a developer (`TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE=group`) runs with the group and says so out loud |
| the id of the session on a run that **succeeded** | the run **fails** — a broken protocol, never a fallback to the group |
| the id of the session on a run that **failed** | the failure of the run is kept, and the cleanup is reported as not confirmed |
| the policy of a project | the run is **refused** in the project mode; the UID-only mode is loud and is named in the result |
| the approval of a worktree | the run is **refused**; the verdict of the launcher is a diagnostic, and 10x-chat never approves a tree |
| the answer of the launcher about the scope | `unknown` — nothing is confirmed, and the run carries `cleanupError` and `orphaned` |
| the hard stop of a scope | the escalation reaches the group of the processes only, and the limit is reported |

## What must never be added here

The boundaries of this pull request, written down so that a later change does not
cross them by accident:

- a systemd or cgroup manager of our own in TypeScript — the launcher is the only
  owner of the scope;
- a second process supervisor above `ProcessRunner` — the seam is the only one;
- a fallback from the session to the group when the id of the session is missing;
- a fallback to the host runner when the launcher fails;
- an automatic switch from `project` to `uid-only`;
- an `unknown` that counts as a cleanup;
- a capability framework built on regular expressions over a help text;
- two independent sources of the state of the lifecycle;
- an automatic retry of a run after a failed cleanup — the first instance may
  still be alive, and a second one would make two agent-controlled processes run
  at once.