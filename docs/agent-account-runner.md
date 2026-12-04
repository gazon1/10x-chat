# The account of the agent

A program that an **agent** controls — a CLI whose arguments come from a model —
must not run as the developer. This document is the contract of the boundary
that keeps it out: the launcher of the account of the agent, the seam in the
code, the two levels of isolation, the properties that survive the handover
and the limits that are honestly named.

Read the source, not this document, when the two disagree — the code is the
truth. The issue is
[#153](https://github.com/gazon1/10x-chat/issues/153).

## The rule

There are two kinds of programs, and the difference is **who decides the
arguments**:

| Kind | Who decides | Runs as |
| ---- | ----------- | -------- |
| **Agent-controlled** | a model (a prompt, a tool call, a task of a sandbox) | the **account of the agent** |
| **Trusted host-side** | the developer (a command line, a login, a probe) | the **developer** |

The agent-controlled ones are the CLIs of the providers (`chatgpt-use`,
`notebooklm`) and every program a model can start. The trusted host-side ones
are the git and the `gh` of the developer, the probes of the doctor, the login
of the CLI and the orchestration of the worktrees. The classification is in the
code: `defaultProcessRunner()` is the runner of the agent-controlled programs,
`hostProcessRunner` is the runner of the trusted ones.

## The seam

The boundary is the runner, and it was one already: `src/backend/process-runner.ts`
is the only place that starts a process. The account is a **runner of that
contract** (`src/backend/agent-account-runner.ts`) — not a second supervisor,
not a second process tree:

```ts
const runner = defaultProcessRunner();          // the account of the agent
await runner.run('chatgpt-use', ['ask', '--', prompt], { cwd, timeoutMs, input, signal });
```

The runner of the host (`nodeProcessRunner`) starts the launcher:

```
agent-account run -- <program> <args...>
```

The launcher is a trusted host-side program: it drops the process it starts to
the account of the agent and hands back its exit status. The program it starts
is the agent-controlled one — it is never started as the developer.

## The properties of the handover

What the account does not change is the contract of the process:

- the **argv** is handed over as it is — no shell builds a command line, so a
  prompt or a path is never interpolated into one;
- the **stdin**, the **stdout** and the **stderr** are the streams of the
  program; the stdout is the answer and the stderr is the diagnostic;
- the **exit status** of the program is the exit status of the run;
- the **output is bounded** (8 MiB per stream) and the secrets of the
  diagnostics are redacted. A cut stdout is said (`truncated`): a partial
  answer is not an answer;
- the **timeout** and the **cancellation** of the run are the ones of the
  runner — the deadline of the request is the deadline of the launcher;
- the **project context**: the program runs in the directory the caller names
  (`cwd`), the worktree of the Issue of the run — not the directory the shell
  of the developer happens to be in. The launcher inherits the working
  directory of the process it starts.

## Failing closed

A launcher that is not there is a **failure of the run**, not a run of the
program as the developer: the agent-controlled program is never started outside
of the account by accident. The error names the launcher and the way out.

The one exception is an explicit one: `TEN_X_CHAT_AGENT_ACCOUNT=off` turns the
account off. It is the opt-out of a developer who runs the CLI outside of the
isolation — a decision, never a fallback.

## The lifecycle of a run

The lifecycle of a run belongs to the **launcher**: it owns the unit that holds
the tree of the launch, and that unit is what a cancellation stops.

- A launcher that names a **systemd scope** owns a unit of its own: the scope
  holds the tree of the launch, and stopping it terminates that tree **as a
  unit**. The scope is named in the diagnostics of the launcher
  (`agent-account: systemd scope: agent-session-<pid>.scope`) while the run is
  on, so the runner of the account watches the live stderr of the launcher and
  learns it there.
- A launcher that names **no scope** (an older one) leaves the **process group
  of the invocation** as the unit.

In both cases the stop goes **through the account**: the developer may not
signal the processes of the account, so the signal belongs to the account that
owns them.

- With a scope: the **command the launcher names for it** — the scope lives
  in the user manager of the **agent**, and a manager answers one user and
  nobody else, so the stop has to be the transition of the account itself:
  `sudo --user=agent -- /usr/bin/env -i XDG_RUNTIME_DIR=/run/user/<uid> \
  systemctl --user stop <scope>`. The launcher prints that command in its
  diagnostics, the runner of the account watches the live stderr and uses
  it — **one operation** that stops the whole tree.
- Without a scope: `agent-account run -- /bin/kill -TERM -<pgid>` — one signal to
  the group of the invocation. A group that outlives it is reported as
  `orphaned`: the cleanup is not confirmed.

The command of the launcher is **checked before it is run**: it has to be a
`sudo` of the account, a `systemctl --user stop`, and the scope of the
launch has to be the last word of it. A hint that says anything else is
refused, and the stop falls back to the group of the invocation — a
diagnostic of a program is not a command the program may run.

The runner of the host **awaits** the operation, and the failure of it is not
swallowed: it is reported as `cleanupError` on the result of the run. A report
that claims a confirmed cleanup while the stop is still on its way is a wrong
report, and a stop that did not go through must be heard.

The stop happens **once**: the escalation of the runner asks again, and a
launch that is already stopped is not stopped twice. The lifecycle of a run
is **one operation of the launcher**, not a call of the launcher per signal.

The report is honest about what it knows: a group that outlives the forced kill
is reported as `orphaned` — the cleanup is **not confirmed** and a subprocess
of the run may still be alive. A run that ends normally and leaves its group
behind on purpose (the browser of a session) is not an orphan: the invocation
is over.

## The two levels of isolation

They are different guarantees, and one of them does not follow from the other.
**A separate UID is not a project boundary**: an account that may read several
directories may read all of them, and it is never limited to one worktree by
its own account.

| Level | What it is | What it gives | What it does not give |
| ----- | ---------- | ------------- | -------------------- |
| **User isolation** | the account of the agent: its own uid, its own HOME, its own groups, its own environment | the program of the model is not the developer: it cannot read the private files of the developer, it cannot use the credentials of the developer, and its state is its own | it does not limit the account to one project, and it does not stop it from reading every tree the permissions of the host let it read |
| **Project isolation** | the manifest of the project plus the root-owned host policy plus the namespace of the launcher | the agent may run what the manifest asks for and read what the policy allows, and the developer's home is not in its namespace | it needs a launcher that has it — a launcher without a manifest gives the user isolation only |

The **user isolation** is what the runner of the account gets from the launcher
alone, on every machine that has one. It is enforced by the uid and the
permissions of the host: the developer must grant the worktree of the run to
the group of the agent (`chgrp agent-dev`, the directories `2775`, the files
`664`/`775`) and must not leave the secrets of the developer where the
account can reach them.

The **project isolation** is a property of the launcher of the machine, not of
10x-chat. It needs:

- a launcher that reads the **manifest of the project** (`.agent-isolation.yaml`
  in the project — untrusted input, names only) and resolves it against the
  **root-owned host policy** (`/etc/agent-isolation/policy.yaml` — the trust
  anchor);
- a launcher that isolates the **filesystem** (a mount namespace: the home of
  the developer is hidden and the approved trees are bound);
- a launcher that creates the **scope** of the launch, so the lifecycle of a
  run is a unit.

10x-chat does not write a manifest and does not resolve one: the manifest and
the policy are the configuration of the operator, and the launcher of the
machine is the one that reads them. The runner of the account supplies the
directory of the run and the doctor reports what the launcher of the machine
can do.

## The contract of the launcher

The launcher publishes **no version**: there is nothing to compare a number
against. The contract of the launcher is therefore **what it does**, and it is
**measured**, not declared — `probeAgentAccount()` in
`src/backend/agent-account-runner.ts` asks the launcher what it can do, and
`10x-chat doctor` reports the answer.

| Capability | How it is measured | What it means |
| ---------- | ------------------ | ------------- |
| **present** | the launcher answers `run --help` | the account can be enforced at all |
| **scope** | the diagnostics of a trivial launch name a systemd scope | the lifecycle of a run is a unit, and a cancellation stops that unit |
| **project** | the help of `run` offers `--project` | the launcher can read a manifest of a project, so the project isolation is possible |
| **isolation** | the diagnostics of a trivial launch name the filesystem isolation | the namespace of the launcher hides the home of the developer |

The **minimum** that 10x-chat needs is **present**: the handover
`agent-account run -- <program> <args...>` must run the program as the
account. Without the scope the cleanup of a run falls back to the group of the
invocation; without the project and the isolation the account has the user
isolation only. The doctor names the level it measured, so nobody reads more
into the launcher than it delivers.

The doctor never fails a machine for a missing *extra* capability: it says
what is missing and what it costs.

## The descriptor of the program (fd 3)

On the host, a program can be started through the **descriptor of its open
file**: the child inherits the descriptor as its fd 3 and starts the file it
holds (`/proc/self/fd/3`). A binary that is replaced at its path between the
inspection and the start cannot answer then.

**The handover drops the descriptor.** The launcher sanitizes the environment
(`env -i`) and the `sudo` of the account does not pass an extra descriptor
on: `/proc/self/fd/3` does not exist under the account, and a program that is
started through it fails with the exit code 127.

The degradation is therefore explicit and deliberate:

- the program runs **by its path** under the account (`descriptorExecution:
  false` on the runner of the account);
- the guarantee of the file is the one of the **shared toolchain**: the program
  lives in a directory that the account can read and that is not writable by it
  (root-owned, or group-owned and read-only for the account);
- the adapter of the ChatGPT backend still **hashes the file around every run**
  and refuses a program that was written in place (`rejected`, nothing was
  submitted) and does not trust the answer of a program that changed while it
  answered (`invalid_output`, the submission is `unknown`).

The hash is a **detection**, not a pinning: the window between the hash and
the `execve` of the child stays open. Closing it would need an immutable
snapshot (a sealed `memfd`) that the handover cannot carry — see
[docs/chatgpt-use-backend.md](chatgpt-use-backend.md).

## The limits of the accounting

The limits are named here, so nobody reads more into them than they deliver:

- **The accounting is the launcher's own.** A newer launcher of the agent
  isolation tracks the tree of a launch in a systemd scope and coordinates the
  heavy builds in a shared pool; the installed launcher of an older line has
  neither, so a program of the account that is marked `heavy` can be bypassed
  by a program that the account starts. The marking is a hint, not a limit.
- **The cleanup is the unit the launcher names.** With a scope it is the scope,
  without one it is the process group of the invocation. A descendant that
  leaves the group — a session of its own — is out of reach.
- **The isolation of the filesystem is the launcher's.** The account reads
  what the permissions of the host let it read; a launcher with a namespace
  hides the home of the developer and binds the approved trees.
- **The project isolation is not switched on by 10x-chat.** The runner asks the
  launcher for the **account** and names **no project**: the manifest of a
  project and the root-owned host policy are the configuration of the
  operator, and 10x-chat neither writes a manifest nor resolves one. A run of
  10x-chat therefore has the user isolation, and the project isolation only
  where the operator turned it on for the launcher of the machine. The doctor
  says whether the launcher of the machine could do it.
- **The state of the account is its own.** The launcher does not inherit the
  state of the developer: the profile of Chrome, the token of
  `chatgpt-use`, the login of `notebooklm` and the config file of 10x-chat
  live under the HOME of the account (`/home/agent`). A production deployment
  has to provision them there; the CLI of the provider has to be installed in
  a toolchain that the account can read.
- **Linux only.** The lock of the profiles and of the secrets store is an
  abstract unix socket, and the launcher is a Linux program.

## The trusted host-side programs

The programs below run as the developer, on purpose — they are not controlled
by a model, and some of them carry the credentials of the developer:

| Program | Where | Why |
| ------- | ----- | ----- |
| `git`, `gh` | `src/pipeline/context.ts`, `src/pipeline/requirements.ts`, `src/workflow/git.ts`, `src/pipeline/review.ts` | the context of a review, the Issue of a run and the worktrees are the work of the developer; `gh` carries its credentials |
| the probes of the doctor | `src/core/doctor.ts` | the version and the help of the CLIs — no model is asked anything |
| the login of the CLI | `src/cli/login.ts` | the login opens the browser of the developer |
| the orchestration of the worktrees | `src/orca/client.ts` | the worktrees are the workspace of the developer |

Everything else that starts a program — the CLIs of the providers — goes
through `defaultProcessRunner()`.

## The sandbox of the agent

The sandbox of `deepagents` (#161) is **not** in this PR. A hand-rolled
protocol between 10x-chat and a sandbox — one of its own interface, an
implementation of a download over a base64 stream, a deadline of its own — is
a layer that #161 does not need: #161 pins the version of `deepagents` and
inherits from the **official `BaseSandbox`**, overriding only `execute`,
`uploadFiles` and `downloadFiles` and keeping the file operations of the
base class.

The boundary stays where it is: the sandbox of #161 speaks to the same runner
of the account, so the commands of the agent and the requests of a run share
one handover. What #161 must not do is to answer a download with a **partial**
file, to read a file without a **deadline** and a **type check**, or to run a
command without a **cancellation** — the contract of the base class covers
those, and the runner of the account hands it the `AbortSignal` of the run.

## The tests

- `tests/agent-account-runner.test.ts` — the handover with an injected fake:
  the argv, the directory of the run, the deadline, the input, the
  cancellation, the launcher that is not there (no fallback), the stop of the
  scope through the account in one operation, the fallback to the group, the
  failure of the stop that is reported instead of lost, and the capabilities
  the probe measures.
- `tests/process-runner.test.ts` — the seam itself: the runner **awaits** the
  stop of the invocation before it reports the run, the failure of the stop is
  in the report (`cleanupError`), the directory of the invocation reaches the
  stop, and the live diagnostics of a process are handed over while it runs.
- `tests/doctor.test.ts` — the check of the launcher: the level it measured
  is named, and a launcher that is not there is a problem of the machine.
- `tests/e2e/agent-account.e2e.ts` — the **real launcher** of the machine:
  the program runs as the agent and not as the developer, the argv, the stdin,
  the stderr and the exit status survive, the directory of the run is the one
  that was named, the group of a timed-out run is gone (the cleanup is
  confirmed), a cancelled run leaves **no process behind**, the file of
  another developer is not read, a symlink out of the tree does not open it,
  and a cut answer is said to be cut. The scenarios of the scope and of the
  manifest are skipped on a machine whose launcher has neither. The suite skips
  itself on a machine without the launcher.
