# DeepAgents spike — findings and decision (issue #155)

The spike of [issue #155](https://github.com/gazon1/10x-chat/issues/155): can the official
`deepagents` package carry the coding-agent loop of 10x-chat, and does it hold the Linux
isolation and the crash requirements of the repository?

The harness is in [`spike/deepagents/`](../spike/deepagents/README.md), the raw measurements are in
[`spike/deepagents/results/report.json`](../spike/deepagents/results/report.json). Nothing in
`src/` was touched.

## Verdict

**CONDITIONAL GO.** DeepAgents works as the coding-agent loop on this host: a real task ran to
completion inside the `agent-account` sandbox, the thread resumed from the official SQLite
checkpointer after a `SIGKILL`, and the isolation matrix passed 9 of 9 **in this configuration**.
Four conditions are hard prerequisites for production and are **not** solved by the package:

1. **The operation identity is not the ledger of the spike.** The official checkpointer repeats a
   side effect that happened before the crash. The spike measured it: `notes/tick.log` went from 1
   line to 2 lines after the resume. A host-side ledger made the _identical_ command a replay (1
   line), but the key of that ledger is the **text of the command** — it is not an identity of an
   operation (see [the operation identity](#the-operation-identity-belongs-to-the-application-157)).
   The identity has to be owned by the application:
   [#157](https://github.com/gazon1/10x-chat/issues/157).
2. **Cancellation does not reach the sandbox by itself.** The abort of the graph stopped the run in
   3.7 s with the signal wired into the backend and left the command of the agent alive
   (`sleep 120` survived) without it. The adapter has to take the abort signal and kill the
   process group of the command — in production that is the existing `ProcessRunner` of
   [#153](https://github.com/gazon1/10x-chat/issues/153) and
   [#161](https://github.com/gazon1/10x-chat/issues/161), **not** a second process manager of ours.
3. **The sandbox boundary is ours, not the package's.** `agent-account run --project <worktree>`,
   which the issue assumed, does not exist: the local mode runs the command as the unprivileged
   `agent` user in the _host_ filesystem, and the worktree is opened to it by group grants. The
   boundary held in every check of this configuration, but it is a property of the launcher and the
   grants, not of DeepAgents.
4. **The backend of the spike is not the backend of production.** `lib/backend.mjs` is a disposable
   harness that implements the whole sandbox protocol itself; its simplifications (lexical path
   check, truncated reads, no protection against a concurrent change) are listed in
   [what must not be copied](#what-must-not-be-copied-from-the-spike). The production adapter is
   the **official `BaseSandbox`** with its own filesystem helpers over three primitives
   (`execute`, `uploadFiles`, `downloadFiles`) — the spike measured that shape too
   (`experiments.basesandbox`).

## What was measured

|                                          |                                                                                                                                         |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime                                  | Node **v24.22.3**, linux x64, Linux 7.2.10-200.fc44.x86_64 (Fedora Linux 44)                                                            |
| Sandbox                                  | `agent-account` (local mode) — `Usage: agent-account [OPTIONS] COMMAND [ARGS]...`                                                       |
| Model                                    | `MiniMax-M2.7` through the Anthropic-compatible endpoint `https://api.minimax.io/anthropic` (`@langchain/anthropic`, `anthropicApiUrl`) |
| `deepagents`                             | 1.17.1 (MIT)                                                                                                                            |
| `@langchain/core`                        | 1.5.2                                                                                                                                   |
| `@langchain/langgraph`                   | 1.7.7                                                                                                                                   |
| `@langchain/langgraph-checkpoint`        | 1.2.3                                                                                                                                   |
| `@langchain/langgraph-checkpoint-sqlite` | 1.1.1 (native `better-sqlite3`)                                                                                                         |
| `@langchain/anthropic`                   | 1.6.7                                                                                                                                   |
| `langchain`                              | 1.6.10                                                                                                                                  |
| `langsmith`                              | 0.14.4                                                                                                                                  |

Commands (Node 24, from `spike/deepagents/`):

```bash
npm install --no-audit --no-fund
npm rebuild better-sqlite3 --foreground-scripts   # the native module of the checkpointer
node run.mjs all          # isolation, turn, resume, crash, basesandbox -> results/report.json
node run.mjs cancel       # the abort of a run with and without the signal wired
node run.mjs subagent     # a subagent of the agent
node concurrency.mjs      # three processes on one SQLite checkpoint file
node --test 'lib/**/*.test.mjs'   # the self-check of the sanitizer of the report
```

The key of the model comes from the environment (`SPIKE_MODEL_API_KEY`, `SPIKE_MODEL_BASE_URL`,
`SPIKE_MODEL`) or from the provider of `~/.minimax/config.yaml`. It never reached the environment
of the agent and is not in the report. The report carries no path of the machine either: the paths
of the worktrees, of the temporary directory and of the home of the user are replaced by their role
(`<spike-work>`, `<tmp>`, `~`) when it is written — see `lib/report.mjs` and its self-check
`lib/report.test.mjs`.

## Findings matrix

| Area                       | Question of #155                                                                                    | Result                                                                                                                                                                                                                                                                                                                                                              | Evidence                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| API fit                    | Does `createDeepAgent` accept a custom backend and a checkpointer?                                  | **Yes.** `createDeepAgent({ model, backend, checkpointer, systemPrompt, subagents })`; the backend is `SandboxBackendProtocolV2` (`ls`/`read`/`readRaw`/`write`/`edit`/`grep`/`glob`/`delete`/`execute`)                                                                                                                                                            | `spike/deepagents/lib/backend.mjs`, every file operation and every command runs through it               |
| Production backend         | Which backend does production use?                                                                  | **The official `BaseSandbox`.** Its concrete `ls`/`read`/`readRaw`/`grep`/`glob`/`write`/`edit`/`delete` are implemented over the three primitives of the launcher, so an adapter implements `execute`, `uploadFiles` and `downloadFiles` — and nothing else                                                                                                        | `experiments.basesandbox`: the same task through the official helpers, `node --test` exit 0              |
| Model                      | Is there a supported tool-calling chat model with streaming?                                        | **Yes, for the provider that was tested.** `@langchain/anthropic` against an Anthropic-compatible endpoint; tool calls and streaming work                                                                                                                                                                                                                           | `experiments.turn`: 74 tool calls, task completed                                                        |
| `chatgpt-use` as the model | Can the browser CLI act as the model of the agent?                                                  | **No.** There is no supported LangChain chat-model integration; the CLI produces a chat answer, not tool calls. It stays the independent reviewer                                                                                                                                                                                                                   | the spike used the platform API instead; no browser bridge was built                                     |
| Sandbox                    | Can the agent-account boundary be enforced by a custom backend?                                     | **Yes, in this configuration**, with the limits of the local mode of `agent-account` (no `--project` flag; the worktree is opened by group grants)                                                                                                                                                                                                                  | `experiments.isolation`: 9 of 9 checks pass                                                              |
| Host access                | Does the agent reach the host filesystem, the secrets of the developer or a shell of the developer? | **No, in this configuration.** Every operation runs as uid 1001 with a fixed environment; the secrets of the host are unreadable; a symlink out of the worktree does not open them; a path outside the worktree is refused                                                                                                                                          | `experiments.isolation` (uid, groups, environment, `~/.ssh/config`, symlink, `path escapes the sandbox`) |
| Process tree               | Do the descendants of the agent run under the agent uid and die with the bound?                     | **Yes.** A descendant runs under uid 1001; a command over its bound is killed with its whole process group; no descendant survives the bound                                                                                                                                                                                                                        | `experiments.isolation`                                                                                  |
| Persistence                | Does the official checkpointer work on this host?                                                   | **Yes.** `SqliteSaver.fromConnString(path)` with `better-sqlite3` (native build needed)                                                                                                                                                                                                                                                                             | `experiments.turn`, `experiments.resume`                                                                 |
| Resume                     | Does a thread resume after the host dies?                                                           | **Yes.** The host was killed with `SIGKILL` inside a tool call; the new process resumed the same `thread_id` from the SQLite file and finished the task (`node --test` exit 0)                                                                                                                                                                                      | `experiments.resume`                                                                                     |
| Crash after a side effect  | Is the ambiguity reconciled by the package?                                                         | **No.** The checkpointer does not know that the command ran: the side effect happened **twice** (1 line → 2 lines)                                                                                                                                                                                                                                                  | `experiments.crash`                                                                                      |
| Reconciliation             | What has to reconcile it?                                                                           | **An operation id owned by the application**, not a hash of the command. The ledger of the spike made the identical command a replay (1 line stayed 1 line); it is a proof of concept for the replay, not an identity — see the [next section](#the-operation-identity-belongs-to-the-application-157)                                                              | `experiments.resume` (2 replays) vs `experiments.crash` (duplicate)                                      |
| Cancellation               | Does the abort of the run stop the command of the agent?                                            | **Not by itself.** With the abort signal wired into the backend the command died with the run (0 survivors, 3.7 s); without it the command survived the abort (1 survivor) until its bound                                                                                                                                                                          | `experiments.cancel`                                                                                     |
| Subagents                  | Do subagents work through the same backend?                                                         | **Yes.** The model delegated to a subagent with the `task` tool; the subagent used the same sandbox                                                                                                                                                                                                                                                                 | `experiments.subagent`: `task` in the tool calls, test exit 0                                            |
| Concurrency                | Is the official SQLite saver safe for a single host with several processes?                         | **For this workload: yes.** Three processes wrote 40 checkpoints each into one file: 120 checkpoints, no lock error. It says nothing about two writers of the _same_ thread, several instances of one workflow or a distributed use                                                                                                                                 | `experiments.concurrency`                                                                                |
| Dependencies               | Is the footprint acceptable?                                                                        | **Heavy but bounded.** 79 packages, 127 MB `node_modules` (30 MB `@langchain/*`), of which `deepagents` itself is 3.4 MB and `langchain` 4.7 MB. The peer set is `langchain`, `@langchain/core`, `@langchain/langgraph`, `@langchain/langgraph-checkpoint`, `langsmith` and the optional provider packages                                                          | `spike/deepagents/package.json`                                                                          |
| Maintenance                | License, cadence, supported Node                                                                    | **MIT**, maintained: `deepagents` created 2025-08-03, 92 revisions, last publish 2026-11-24. `@langchain/core` asks Node >= 20, the repository asks Node >= 22 — tested on Node 24                                                                                                                                                                                  | npm metadata of the packages                                                                             |
| Size of the own code       | Does the harness remove more code than it adds?                                                     | **The adapter is the cost, the harness is the gain.** The sandbox backend is 396 lines, the worktree service 100, the model resolution 37 — 533 lines that a direct LangGraph loop would also need (graph, tools, checkpointer). What the harness gives for free: the filesystem tools, the todo/plan tools, the subagent delegation and the streaming of the graph | `spike/deepagents/lib/`                                                                                  |

## The operation identity belongs to the application (#157)

The ledger of the spike records every command under a hash of its own text. It is **not** an
identity of an operation, and the review of the pull request is right about that:

- the stdin of a command was not part of the hash, so two writes of the same command with a
  different content collided (`cat > f` with "first" and with "second" was one operation);
- the same command text has a different effect depending on the working directory and the state of
  the files;
- the same command in two iterations of the loop may be two independent operations;
- the write of the ledger is not atomic, and a failed write after a successful side effect leaves an
  ambiguous state;
- there is no state of an operation: nothing distinguishes `started` from `completed` from
  `unknown`.

The hash of the command text was fixed for the measurement (the stdin is part of it now), but the
concept itself is dropped here: the spike proves that a replay is possible, not that the text of a
command is an identity. The identity belongs to the application:
[#157](https://github.com/gazon1/10x-chat/issues/157) has to define an **application-owned operation
id**, recorded with the intent **before** the side effect, with the states `started` /
`completed` / `unknown`, and with a reconciliation or a `needs-attention` state after a crash —
never a blind retry. The DeepAgents checkpoint holds the progress of the agent; the store of the
workflow holds the identity and the state of the operations.

## What must not be copied from the spike

The harness of `spike/deepagents/` is disposable. The following parts of it are experiments and
must not become the production architecture:

| Part of the spike                                | Why it is not production                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/backend.mjs` — the sandbox backend          | It implements the whole sandbox protocol itself and its simplifications are real holes: the path check is **lexical** (a symlink inside the worktree escapes it), the read is limited to 500 lines while the edit writes the read text back (a large file would lose its content), the write and the delete have no protection against a concurrent change, `grep()` parses the output by colons (a file name with a colon breaks it) and the limit of the output is counted in the length of a JS string, not in bytes |
| `lib/backend.mjs` — `killGroup()`                | The spike cleaned up a timed-out command with shared state (`cleaning`, `lastChildPid`) that is unsafe with several commands of one instance at the same time. The state is gone now, but the mechanism must not be ported: production uses the existing `ProcessRunner` and its process model                                                                                                                                                                                                                          |
| `lib/worktree.mjs` — the worktree and the grants | The spike creates its own git repository, its own worktree and changes the owner and the rights of the tree. For a disposable experiment that is fine; production uses the git and worktree operations of the application and the isolation of agent-isolation — no parallel system of worktrees and ACLs                                                                                                                                                                                                               |
| the operation ledger                             | A proof of concept for the replay, not an identity of an operation — see [the section above](#the-operation-identity-belongs-to-the-application-157)                                                                                                                                                                                                                                                                                                                                                                    |
| the disposable fixture                           | The task of the spike (a small JavaScript repository with one failing test) says nothing about a large repository                                                                                                                                                                                                                                                                                                                                                                                                       |

## The experiments in detail

### Isolation — 9 of 9

Every check is a measurement, not an assumption:

| Check                                                        | Result                                                                         |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| the subprocess runs as the unprivileged agent                | uid 1001 (not root, not the developer)                                         |
| the subprocess holds only the agent groups                   | groups `1001 963` (`agent-dev`)                                                |
| no credential of the host is in the environment of the agent | the environment is fixed (`PATH`, `HOME=/home/agent`, `LANG`, `SHELL`, `TERM`) |
| the agent cannot read a secret of the developer              | `cat ~/.ssh/config` fails                                                      |
| a symlink of the worktree does not open the secrets          | a link to `~/.ssh` in the worktree stays unreadable                            |
| the backend refuses a path outside the sandbox               | `read('/../../etc/passwd')` → `path escapes the sandbox`                       |
| a descendant of the agent runs under the agent uid           | the child of `sleep 300 &` is uid 1001                                         |
| a command that exceeds its bound is killed                   | exit != 0, output truncated                                                    |
| no descendant survives the bound                             | no leftover process of the agent                                               |

These nine checks describe **one configuration of one host** (the local mode of `agent-account`,
the group grants of the worktree, this machine). They are not a proof of the isolation of the
production configuration — the limits are listed [below](#limits-of-this-spike).

Two properties of the machine are worth writing down, because the issue assumed otherwise:

- `agent-account run` has **no `--project` flag**. The local mode runs the command as uid 1001 in the
  host filesystem. The worktree is opened to the agent by the group `agent-dev` (setgid on the
  directories, `0664`/`0775` on the files), which the developer can do without root.
- The developer may not signal a process of the agent (`EPERM`). The cleanup of a timed-out
  command has to go through the account itself (`/bin/kill -9 -<pgid>`); the `kill` builtin of
  `dash` cannot parse a negative pid, the binary `/bin/kill` can.

### Turn — a real task in a disposable worktree

The task: append a line to `notes/tick.log` and implement `reverse(text)` so that `node --test`
passes. The worktree is a disposable git worktree outside the repository — the agent never reaches
the code of 10x-chat.

Result: 17.0 s, 74 tool calls, `node --test` exit 0, `notes/tick.log` has exactly 1 line. The
files of the fixture were read, written and executed through the sandbox backend only.

### The official `BaseSandbox` — the shape of the production adapter

The same task, but the backend is the **official `BaseSandbox`** of `deepagents` instead of the
backend of the spike: the filesystem helpers of the package (`ls`, `read`, `readRaw`, `grep`,
`glob`, `write`, `edit`, `delete`) are used, and the adapter implements only the three
primitives of the launcher — `execute`, `uploadFiles` (base64 through the stdin) and
`downloadFiles` (`base64 -w0`). The helpers work with **absolute** paths, so the paths of the
repository are given to the model in the system prompt.

Result: 16.4 s, 68 tool calls, the task was solved through the official helpers, `node --test`
exit 0, `notes/tick.log` has exactly 1 line. The whole adapter is
`lib/base-sandbox-backend.mjs`.

This is the answer to the question of the sandbox backend: the production adapter does not
implement the filesystem tools — the package does, and it does it over three primitives.

**The isolation of the production adapter is the account of the agent**
([#153](https://github.com/gazon1/10x-chat/issues/153)). The adapter of #161
speaks to the runner of the account (`src/backend/agent-account-runner.ts`): the
same three primitives — `execute`, `uploadFiles`, `downloadFiles` — over the
handover, so a command of the model runs as the agent and never as the
developer, and a file of the sandbox stays inside the worktree of the run.

There is **no adapter of its own** between the two: the official `BaseSandbox`
of #161 is a subclass of the **official** base class of `deepagents` with a
pinned version, and it overrides only `execute`, `uploadFiles` and
`downloadFiles` — the file operations, the deadlines and the cancellation of
the base class are used as they are. A protocol of 10x-chat in between would
only be a layer that #161 replaces. See
[docs/agent-account-runner.md](agent-account-runner.md).

### Resume and crash — the same thread after a `SIGKILL`

Both experiments kill the host inside the tool call that appends the line, then start a new
process on the same `thread_id` and the same SQLite file:

|                             | killed    | `notes/tick.log` before the resume | after the resume | result                                                                                      |
| --------------------------- | --------- | ---------------------------------- | ---------------- | ------------------------------------------------------------------------------------------- |
| `resume` (host-side ledger) | `SIGKILL` | 1                                  | **1**            | the identical command was **replayed** (2 replays), the task finished, `node --test` exit 0 |
| `crash` (no ledger)         | `SIGKILL` | 1                                  | **2**            | the side effect happened **twice**                                                          |

The official checkpointer resolves the _state_ of the thread (the model continues where it
stopped) but knows nothing about the _side effects_ of the tool call. The reconciliation is the
work of the application — see
[the operation identity](#the-operation-identity-belongs-to-the-application-157).

### Cancellation — the abort of the run

The run is aborted while `sleep 120` is in flight:

| Variant                                    | Result                                                                                        |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| the abort signal is wired into the backend | the run ended in 3.7 s, **0 survivors**, the process group of the command died with it        |
| the signal is not wired                    | the run ended in 3.6 s, **1 survivor**: the command of the agent kept running until its bound |

The abort of the graph stops the _loop_, not the _command_. The sandbox backend has to take the
signal and kill the process group — the same code the timeout uses. In production that code is the
`ProcessRunner` of the application, not a second mechanism.

### Concurrency — the official SQLite saver

Three processes of one host wrote 40 checkpoints each into one file: 120 checkpoints, no lock
error, no lost write. The saver is a single file with a native module; it is a good fit for the
CLI (one file per run, one writer per thread) and it is not a distributed store. The documented
alternative, if a shared store is ever needed, is the LangGraph Platform checkpointer
(`@langchain/langgraph-sdk`) — not a custom saver, which the issue forbids. The limits of this
measurement are listed [below](#limits-of-this-spike).

## What the decision means for the other issues

- **[#85](https://github.com/gazon1/10x-chat/issues/85)** — the umbrella issue stays open; the
  architecture it describes is confirmed, with the four conditions above. DeepAgents is the
  coding-agent loop; the workflow, the worktrees and the review pipeline stay application-owned.
- **[#161](https://github.com/gazon1/10x-chat/issues/161)** — the sandbox adapter is feasible and
  small: the official `BaseSandbox` over three primitives. It must also carry the abort wiring of
  the `ProcessRunner` and the operation id of
  [#157](https://github.com/gazon1/10x-chat/issues/157).
  The adapter is now implemented (`src/coding-agent/sandbox.ts`) over the account of the agent, and
  the operator documentation of it is [docs/coding-agent.md](coding-agent.md) — the spike is not the
  production shape, and the helpers of the spike were not copied.
- **[#157](https://github.com/gazon1/10x-chat/issues/157)** — now evidence-backed: the operation id
  must be derived by the application, not by the text of the command. The state of an operation
  (`started` / `completed` / `unknown`) and the reconciliation after a crash belong to it.
- **[#90](https://github.com/gazon1/10x-chat/issues/90)** — the official SQLite saver is enough for the
  thread state of a run; it is bound to the run (one file per run) and to the `thread_id`.
- **[#153](https://github.com/gazon1/10x-chat/issues/153)** / agent-isolation #66 — the launcher
  contract is not settled by the spike: `agent-account run` has no `--project`, and the isolation
  of the worktree rests on group grants. The cancellation of a command belongs to the
  `ProcessRunner` of the application, not to the backend of the agent.

## Dependency and version policy

- Pin the exact versions of the spike (`spike/deepagents/package-lock.json`): `deepagents@1.17.1`,
  `@langchain/core@1.5.2`, `@langchain/langgraph@1.7.7`,
  `@langchain/langgraph-checkpoint@1.2.3`, `@langchain/langgraph-checkpoint-sqlite@1.1.1`,
  `@langchain/anthropic@1.6.7`, `langchain@1.6.10`.
- Node **24** is the tested runtime (the repository asks for >= 22; the packages ask for >= 20).
- `better-sqlite3` is a native module: the install needs `npm rebuild better-sqlite3
  --foreground-scripts` (or an `allowScripts` entry), and the built module must match the Node
  version of the runtime.
- `deepagents` is MIT; the whole set of the packages is MIT.
- The provider package is optional: the spike installs `@langchain/anthropic` because the model is
  reached through an Anthropic-compatible endpoint. `chatgpt-use` stays the reviewer.

## Limits of this spike

### The configuration that was measured

- One model (`MiniMax-M2.7` through an Anthropic-compatible endpoint), one host, one task family (a
  small JavaScript repository).
- The isolation matrix runs the **local** mode of `agent-account`; the VM mode
  (`ssh fedora@127.0.0.1 … agent-account apply --dev fedora /srv/agent-work/wt`) was not measured
  — `/srv/agent-work` does not exist on this host, and `agent-account apply` needs root.
- The grants of the worktree were applied by the owner of the files (group + setgid), not by
  `agent-account apply`.
- The nine checks of the isolation matrix describe this configuration, not the production one. The
  following are **not** measured and belong to the integration tests of
  [#153](https://github.com/gazon1/10x-chat/issues/153) /
  [#161](https://github.com/gazon1/10x-chat/issues/161) and of agent-isolation:
  - a symlink race (TOCTOU) between the check of a path and the use of it;
  - hard links into a file of the host;
  - the rights of the files and the directories that the agent creates;
  - the access to the sockets and the devices;
  - the network access of the agent;
  - the behaviour of the launcher when it fails in part (the command started, the answer lost);
  - the cleanup when the parent process dies without a chance to clean up;
  - the identity of the worktree itself (the path that is passed is not the tree that is used).

### The persistence

- The concurrency test writes checkpoints of one `thread_id` from three processes; it says nothing
  about the correctness of a **concurrent write into the same thread**, about several instances of
  one workflow, about lost updates under a competing resume or about the recovery of a partly
  committed transaction.
- The saver stays a single-host persistence. The spike is not a basis for a locking system of our
  own.

### The model

- Only MiniMax through an Anthropic-compatible endpoint was tested. That proves the technical
  possibility of such an endpoint, not the compatibility with every coding model.
- Before production, one supported provider/model contract has to be fixed and checked for tool
  calling, streaming, errors, usage and cancellation.
- `chatgpt-use` stays the independent reviewer: a browser CLI is not turned into an artificial
  LangChain provider.

### The spike itself

- The ledger of the spike lives on the host side and is keyed by the command text — a proof of
  concept for the replay, not the operation id of
  [#157](https://github.com/gazon1/10x-chat/issues/157).
- The spike code is disposable: it stays in `spike/deepagents/` and is deleted after the decision
  unless it is promoted into the production adapter of
  [#161](https://github.com/gazon1/10x-chat/issues/161) — and only the parts that are listed as
  promotable in [what must not be copied](#what-must-not-be-copied-from-the-spike).
