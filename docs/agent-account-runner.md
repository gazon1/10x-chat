# The account of the agent

A program that an **agent** controls — a CLI whose arguments come from a model,
a shell command of a sandbox — must not run as the developer. This document is
the contract of the boundary that keeps it out: the launcher of the account of
the agent, the seam in the code, the properties that survive the handover and
the limits that are honestly named.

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
`notebooklm`), the sandbox of the agent and every program a model can start.
The trusted host-side ones are the git and the `gh` of the developer, the
probes of the doctor, the login of the CLI and the orchestration of the
worktrees. The classification is in the code: `defaultProcessRunner()` is the
runner of the agent-controlled programs, `hostProcessRunner` is the runner of
the trusted ones.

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
  diagnostics are redacted;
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

## The cleanup

Every invocation leads a **process group of its own** (the launcher is started
detached), so the unit of the cleanup is unambiguous: the group of that one
invocation, and no one else.

The developer may not signal that group — its leader belongs to the account —
so the signal goes **through the account**: `agent-account run -- /bin/kill
-TERM -<pgid>`, and then `-KILL` after the grace period. The runner of the
account hands the signal over instead of sending it (`killGroup` on the
options of the runner), and the group is checked until it is gone.

The report is honest about what it knows: a group that outlives the forced kill
is reported as `orphaned` — the cleanup is **not confirmed** and a subprocess
of the run may still be alive. A run that ends normally and leaves its group
behind on purpose (the browser of a session) is not an orphan: the invocation
is over.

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

The launcher of the installed isolation is **cooperative**: it drops the uid,
the groups and the environment of the agent. The limits are named here, so
nobody reads more into it than it delivers:

- **The accounting is host-wide and cooperative.** It is not a cgroup and not a
  systemd scope: the installed launcher has no support for either, so a
  program of the account that is marked `heavy` can be bypassed by a program
  that the account starts. The marking is a hint, not a limit.
- **The cleanup is the group.** The reach of the cleanup is the process group
  of the invocation. A descendant that leaves the group — a session of its own
  — is out of reach.
- **The isolation is the uid, not a sandbox of the filesystem.** The account
  reads what the permissions of the host let it read: the developer must grant
  the worktree of the run to the group of the agent (`chgrp agent-dev`, the
  directories `2775`, the files `664`/`775`) and must not leave the secrets of
  the developer where the account can reach them (the private directories of
  the developer are `0700` and stay unreadable).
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
| ------- | ----- | --- |
| `git`, `gh` | `src/pipeline/context.ts`, `src/pipeline/requirements.ts`, `src/workflow/git.ts`, `src/pipeline/review.ts` | the context of a review, the Issue of a run and the worktrees are the work of the developer; `gh` carries its credentials |
| the probes of the doctor | `src/core/doctor.ts` | the version and the help of the CLIs — no model is asked anything |
| the login of the CLI | `src/cli/login.ts` | the login opens the browser of the developer |
| the orchestration of the worktrees | `src/orca/client.ts` | the worktrees are the workspace of the developer |

Everything else that starts a program — the CLIs of the providers, the sandbox
of the agent — goes through `defaultProcessRunner()`.

## The sandbox of the agent

The sandbox of `deepagents` (#161) speaks the protocol of #153: three
primitives — a command, an upload and a download. The adapter over the account
is `src/backend/sandbox.ts` (`createAgentAccountSandbox()`), and it uses the
**same runner**, so the sandbox and the backend of a run share one boundary.

- a command of the agent runs through the shell of the account, as **one
  argument** of it — no host shell builds a command line out of it;
- a file is written and read **inside the worktree of the run** only — a path
  that leaves it is refused (`invalid_path`);
- the official `BaseSandbox` of `deepagents` replaces this adapter in #161:
  it is a subclass of it, not a rewrite of it — the boundary stays the same.

## The tests

- `tests/agent-account-runner.test.ts` — the handover with an injected fake:
  the argv, the directory of the run, the deadline, the input, the
  cancellation, the launcher that is not there (no fallback) and the signal of
  the group through the account.
- `tests/backend-sandbox.test.ts` — the three primitives of the sandbox and
  the paths that leave the worktree.
- `tests/e2e/agent-account.e2e.ts` — the **real launcher** of the machine:
  the program runs as the agent and not as the developer, the argv, the stdin,
  the stderr and the exit status survive, the directory of the run is the one
  that was named, the group of a timed-out run is gone (the cleanup is
  confirmed) and the descriptor does not survive the handover. The scenario
  skips itself on a machine without the launcher.
