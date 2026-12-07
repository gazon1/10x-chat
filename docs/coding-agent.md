# The coding agent

Two things live here: the **port** that the workflow speaks, and the
**sandbox** that gives a coding agent a tree to work in. The port is
application-owned and runtime-free; the sandbox is the DeepAgents adapter over
the account of the agent.

The issues are [#87](https://github.com/gazon1/10x-chat/issues/87) (the port and
the fake) and [#161](https://github.com/gazon1/10x-chat/issues/161) (the sandbox).
The parent is [#85](https://github.com/gazon1/10x-chat/issues/85).

| Module | What it holds |
| ------ | ------------- |
| `src/coding-agent/contract.ts` | the port: the words of the workflow, and nothing else |
| `src/coding-agent/fake.ts` | the deterministic fake of the port |
| `src/coding-agent/sandbox.ts` | the DeepAgents sandbox over the account of the agent |

## The port

The workflow needs a coding agent to do three things: start a task, follow the
events of a turn, stop it. `src/coding-agent/contract.ts` names them and stops
there. It imports **no** DeepAgents, no LangGraph, no Orca and no ACP — the
types of the runtime stay inside the adapter, so a runtime that changes them
cannot break the workflow.

The contract is deliberately small: a capability that no workflow uses is not
in it, because a speculative API is an API nobody tests.

### The identities

Three identities, told apart on purpose:

| Identity | What it is | What it survives |
| -------- | ---------- | ---------------- |
| `CodingThreadId` | a durable thread of a task | the host, a resume, a restart of the runtime |
| `CodingInvocationId` | one turn of a thread | nothing — a turn that was cut off is over |
| `CodingAgentBinding` | the immutable bindings of a run | the whole run |

The bindings carry the workflow id, the repository, the worktree, the base and
the head commit and the version of the runtime. They do not change while the
run lasts: a thread that was bound to one worktree stays bound to it, and the
agent may not move its own project root.

### The outcomes

A turn does not throw — it ends, and the end is named:

| Outcome | What it means |
| ------- | ------------- |
| `completed` | the turn did its work |
| `failed` | the turn could not do its work |
| `cancelled` | the turn was stopped on purpose |
| `interrupted` | the turn was cut off and nobody knows how far it got |
| `unknown` | the runtime cannot say what happened — the turn may have reached the model and may have changed something |

The **submission** of a turn is told apart as well: `not_submitted` (it may be
asked again), `submitted` (it must not) and `unknown` (it may have run — the
work may be half done, and a blind retry would do it twice).

The **answer of a stop** has three states, because they are three different
guarantees: `requested` (the stop was asked for, nobody confirmed it),
`stopped` (the turn is gone) and `unknown` (a descendant of the turn may have
outlived the stop).

### The fake

`createFakeCodingAgent()` is the answer of the tests of the workflow: the same
script always gives the same events, the same outcome and the same answers
about a stop. Nothing of it is random and nothing of it waits for a clock. A
turn that is asked for and not scripted **fails** — the fake never invents an
answer.

## The sandbox

The sandbox is the official `BaseSandbox` of DeepAgents over the account of the
agent. DeepAgents owns the filesystem tools (`read`, `write`, `edit`, `ls`,
`glob`, `grep`, `delete`) and implements them over three primitives. This
project implements exactly those three — `execute`, `uploadFiles` and
`downloadFiles` — and **never** reimplements a filesystem helper of the
package.

The rules of the sandbox:

- the command of the model runs under the launcher of the account of the
  agent, in the worktree of the run, and never on the host as the developer;
- a path of the model is resolved against the root of the worktree and is
  refused when it leaves it — an absolute path of another project, a
  traversal, or a symlink that points out of the tree;
- the root of the sandbox is fixed for the life of the adapter: the agent may
  not move its own project;
- the output of a command is bounded, and a cut output says so;
- a launcher that is missing, a policy that is not in force, a worktree the
  launcher does not approve, an unconfirmed cleanup — all of them fail
  **closed**. There is no fallback to the host.

### The states of a sandbox

The doctor tells the three states of the sandbox apart, because they are three
different guarantees:

| State | What it means | How it is measured |
| ----- | ------------- | ----------------- |
| **configured** | the runtime is installed and its version is the tested one | the check `coding-agent` (the manifest of the package is read; the package is not loaded) |
| **verified** | the boundary holds on this machine | the check `agent-account` — the identity of the account, the policy of the project and the cleanup of the process tree |
| **unverified** | one of the two could not be measured | the same checks, reported as `missing` or `unavailable` |

A check that could not be carried out is not a passed check. The runtime is
**optional**: the chat and the review do not need it, so its absence does not
fail the doctor — the check says what is missing and how to install it.

### What the boundary does not hold

The launcher is the authority of the boundary, and the launcher is a program
with a version of its own. The limits below are limits of the **host policy**,
not of the adapter:

- **The network.** The launcher decides whether the sandbox has a network. The
  adapter does not add one and does not remove one: the network visibility of a
  sandbox is the network visibility of the launcher.
- **The reads outside the tree.** The adapter confines the *paths of the model*
  to the worktree. A command may ask the launcher for something else, and only
  the launcher can refuse it. On a launcher that does not confine the reads,
  a command of the model may read what the account of the agent can read — the
  adapter does not pretend otherwise, and the check `agent-account` is what
  says whether the boundary holds.
- **The symlinks and the race.** The path of the model is resolved before the
  command runs (the longest existing prefix of it is resolved), but the check
  and the use of the path are not one atomic act: a link swapped in between
  them is a limit of the check, not a bug of the adapter.
- **The bound of a file.** A download that does not fit the bound of the
  capture (8 MiB) is refused — a cut file is not a file, so the sandbox answers
  `permission_denied` instead of handing over half a file.
- **The isolation of the launcher itself.** The `uid-only` mode gives the
  account of the agent its own uid and nothing else; the `project` mode binds
  the project in a mount namespace. The mode is a policy of the launcher and it
  is chosen by the manifest of the project — see
  [agent-account-runner.md](agent-account-runner.md) and
  [threat-model.md](threat-model.md).

### The states of a command

The words of the answer of a command are the ones of the reference
implementation of the protocol (the local shell backend of DeepAgents), so the
model reads the same output everywhere:

| Situation | The output | The exit code |
| --------- | --------- | ------------ |
| the command wrote something | its stdout, and its stderr with the prefix `[stderr] ` | the code of the command |
| the command wrote nothing | `<no output>` | the code of the command |
| the command failed | the output and `Exit code: N` | `N` |
| the command timed out | the output and `Error: Command timed out after N seconds.` | `124` |
| the command was cancelled | the output and `Error: The command was cancelled.` | `null` |
| the cleanup was not confirmed | the output and `Error: The cleanup of the command is not confirmed — a process of it may still be running.` | `null` |
| the output was cut | the output and `... The output of the command was cut off.` | the code of the command |

The cleanup that is not confirmed is a **failure of the command**: a process of
it may still be running, and the caller has to know that.

## The runtime

The runtime of the coding agent (`deepagents`) is a **devDependency** on
purpose: it is loaded on demand (`await import('deepagents')`), and the CLI
does not need it to chat or to review. The stack of the runtime drags in the
whole langchain peer tree — tens of megabytes — and the CLI of a chat must not
carry it. The wiring of the runtime into the commands is the work of
[#89](https://github.com/gazon1/10x-chat/issues/89); this change delivers the
port, the fake and the sandbox, and the sandbox refuses a runtime that is not
installed with a message that says so.

The version that was tested is `deepagents@1.17.1`; the range is
`>=1.17.0 <1.18.0` (`CODING_AGENT_RUNTIME` in `src/core/doctor.ts`).

## What must not be copied from the spike

The spike ([deepagents-spike.md](deepagents-spike.md)) answered the question
*can* the adapter be built; it is not the production shape. In particular:

- the filesystem helpers of the spike are **not** copied — the official
  `BaseSandbox` of the package is used instead, so the tools of DeepAgents stay
  the tools of DeepAgents;
- the spike ran its commands on the host — the production adapter runs every
  one of them under the launcher of the account of the agent;
- the spike trusted the paths of the model — the production adapter resolves
  them against the root of the worktree and refuses the escapes.
