# The account of the agent

A program that an **agent** controls — a CLI whose arguments come from a model —
must not run as the developer. This document is the short contract of the
boundary that keeps it out. The detailed contract of the launcher belongs to
[agent-isolation](https://github.com/gazon1/agent-isolation), next to its
implementation — read the source, not this document, when the two disagree.

The issue is [#153](https://github.com/gazon1/10x-chat/issues/153).

## Which programs are agent-controlled

Two kinds of programs, and the difference is **who decides the arguments**:

| Kind | Who decides | Runs as |
| ---- | ----------- | -------- |
| **Agent-controlled** | a model (a prompt, a tool call, a task of a sandbox) | the **account of the agent** |
| **Trusted host-side** | the developer (a command line, a login, a probe) | the **developer** |

The agent-controlled ones are the CLIs of the providers (`chatgpt-use`,
`notebooklm`) and every program a model can start. They go through
`defaultProcessRunner()`, which is the runner of the account.

## Which programs stay host-side

These run as the developer, on purpose — no model decides their arguments, and
some of them carry the credentials of the developer:

| Program | Where | Why |
| ------- | ----- | --- |
| `git`, `gh` | `src/pipeline/context.ts`, `src/pipeline/requirements.ts`, `src/workflow/git.ts`, `src/pipeline/review.ts` | the context of a review, the Issue of a run and the worktrees are the work of the developer; `gh` carries its credentials |
| the probes of the doctor | `src/core/doctor.ts` | the version and the help of the CLIs — no model is asked anything |
| the login of the CLI | `src/cli/login.ts` | the login opens the browser of the developer |
| the orchestration of the worktrees | `src/orca/client.ts` | the worktrees are the workspace of the developer |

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
  `requireProjectIsolation: false` is the explicit UID-only mode: it warns
  loudly, and the result of the run says `uid-only`.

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

## What is guaranteed, and what is not

**Guaranteed** by the handover:

- the program of the model runs as the **account of the agent**, not as the
  developer — it cannot read the private files of the developer and cannot use
  the credentials of the developer;
- the **argv** is handed over as it is — no shell builds a command line;
- the **stdin**, **stdout**, **stderr** and the **exit status** of the program
  are the ones of the run; the output is bounded (8 MiB per stream) and the
  secrets of the diagnostics are redacted;
- the **timeout** and the **cancellation** of the run reach the tree of the
  process: the runner signals the group of the invocation **through the
  account** (the developer may not signal the processes of the account),
  escalates from SIGTERM to SIGKILL, and **awaits** the stop — a failed stop
  is reported as `cleanupError`, never swallowed. The stop does not depend on
  the directory of the invocation: the tree may be gone by the time the
  cleanup runs, and a cleanup that needs it fails exactly when it is needed;
- the program runs in the directory the caller names (`cwd`);
- the **level of the isolation** the run really had is in its result.

**Not guaranteed** — the limits are named so nobody reads more into them:

- **A separate UID is not a project boundary.** The account may read every
  path the permissions of the host let it read; it is not limited to one
  worktree by its own account. The project isolation (a mount namespace, the
  manifest of the project, the root-owned host policy) is a property of the
  launcher of the machine — 10x-chat neither writes a manifest nor resolves
  one.
- **The cleanup is confirmed for the group of the invocation.** A descendant
  that leaves the group is out of reach; a group that outlives the forced kill
  is reported as `orphaned` — the cleanup is not confirmed. A program that
  ends **on its own** and leaves a live group behind is reported as
  `leftBehind` — the run is over, and the processes that outlive it are
  named, not hidden.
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

## The tests

- `tests/agent-account-runner.test.ts` — the handover with an injected fake:
  the argv, the directory of the run, the deadline, the input, the
  cancellation, the launcher that is not there or is not trusted (**no host
  call at all**), the stop through the account (and that it does not depend on
  the directory of the invocation), the escalation of the signals, the forged
  diagnostics of a child that are never executed, the levels of the isolation
  and the capabilities the probe measures — a launcher that names another uid,
  a program that ran as root, a verdict that timed out, a verdict whose answer
  was cut off.
- `tests/process-runner.test.ts` — the seam itself: the runner **awaits** the
  stop of the invocation, the failure of the stop is in the report
  (`cleanupError`), the escalation to SIGKILL kills a process that ignores
  the SIGTERM, and a group that outlives a leader that ended on its own is
  reported as `leftBehind`.
- `tests/doctor.test.ts` — the two checks of the launcher: the account of
  the agent and the policy of the project are told apart, the path that is
  used and the verdict of the trust check are named, and a launcher that does
  not work — or a worktree the launcher could not judge — is never reported as
  working.
- `tests/e2e/agent-account.e2e.ts` — the **real launcher** of the machine:
  the program runs as the account and not as the developer, the argv, the
  stdin, the stderr and the exit status survive, the directory of the run is
  the one that was named, a timed-out run leaves no process behind, the
  escalation kills a process that ignores the SIGTERM, and the verdict of the
  worktree is measured.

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
