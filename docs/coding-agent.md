# The coding agent

Two things live here: the **port** that the workflow speaks, and the
**sandbox** that gives a coding agent a tree to work in. The port is
application-owned and runtime-free; the sandbox is the DeepAgents adapter over
the account of the agent.

The issues are [#87](https://github.com/gazon1/10x-chat/issues/87) (the port and
the fake), [#161](https://github.com/gazon1/10x-chat/issues/161) (the sandbox) and
[#89](https://github.com/gazon1/10x-chat/issues/89) (the production runtime).
The parent is [#85](https://github.com/gazon1/10x-chat/issues/85).

| Module | What it holds |
| ------ | ------------- |
| `src/coding-agent/contract.ts` | the port: the words of the workflow, and nothing else |
| `src/coding-agent/fake.ts` | the deterministic fake of the port |
| `src/coding-agent/deepagents.ts` | the production runtime of the agent: the official `deepagents` graph over the checkpointer of the threads |
| `src/coding-agent/production.ts` | the composition root of the agent: the model, the runner of the account and the place of the checkpoints |
| `src/coding-agent/sandbox.ts` | the DeepAgents sandbox over the account of the agent — the factory, the class and the paths of the model |
| `src/coding-agent/sandbox-commands.ts` | the shell of the sandbox: the commands of the transfers and the markers of their answers — no state |
| `src/coding-agent/sandbox-results.ts` | the reading of the answers of the runner: what a result means and what it may claim |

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

The bindings carry the workflow id, the repository, the worktree, the commit
the work **started** at and the version of the runtime. They do not change
while the run lasts: a thread that was bound to one worktree stays bound to
it, and the agent may not move its own project root.

The commit the work **ended** at is not a binding: an immutable object cannot
hold the end of a work it does not know yet. It is the `headCommit` of the
**outcome** of the turn that ended it, and a runtime that does not commit says
nothing there.

`readonly` is a promise of the types, and the runtime keeps it: the bindings
are **snapshotted** at the boundary of the runtime and the copy is frozen, so
a caller that mutates its own object after the start does not change the
bindings of a thread that exists.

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

`stopped` is a **confirmed** stop: the turn really ended — its outcome was
recorded and it left the running map. A stop that only released the turn is
`requested`, and a turn that cannot be driven to its end is `unknown`: a
generator that waits for its consumer cannot be confirmed stopped by anyone
else.

### The fake

`createFakeCodingAgent()` is the answer of the tests of the workflow: the same
script always gives the same events, the same outcome and the same answers
about a stop. Nothing of it is random and nothing of it waits for a clock. A
turn that is asked for and not scripted **fails** — the fake never invents an
answer.

`close()` is a **release of the runtime**, and it releases the turns that run:
the runtime is closed first, the turns that run are stopped, driven to their
end and waited for, and a turn that cannot be confirmed stopped keeps the
outcome `unknown` — the work may have reached the model. A close that comes
twice is safe.

### The stream of a turn

`run()` is a stream, and the **consumer may stop reading it**: a `break` out
of the loop or a `return()`. The read of a turn is over, and the turn must
not stay behind — the invocation is stopped, its outcome is recorded, and it
leaves the running map. The outcome of such a turn is `cancelled`, or
`unknown` when the turn may have reached the model.

A consumer that **simply stops asking** is a case the runtime cannot see:
the generator is suspended at the event it yielded, and nothing happens
until it is advanced or closed. Such a consumer owes the runtime one of the
three ways out that can be confirmed — a `return()`, a `cancel()` of the
invocation or a `close()` of the runtime. There is no timer of inactivity
here: a turn that is quiet is a turn that works.

The stop of the consumer is not the stop of the work of the agent: a runtime
that cannot end the work itself says so through the outcome, and the workflow
reads the outcome, not the end of the stream. A turn that nobody read at all
is released by the `close()` of the runtime — and the `close()` **records its
outcome** as well (`cancelled`, `not_submitted`): a turn that never started
sent nothing, and a caller that asks about it afterwards gets the proof of
that. The `close()` does not *return* the generator of such a turn — a returned
generator ends a turn with an empty answer — and a consumer that reads the
turn afterwards gets that outcome. There is ONE way out of a turn that nobody
read: `endUnstarted()`, the end of the runtime and the end of a cancel are the
same end, and the outcome of it is the same one.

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
- a transfer of a file is bounded in time and in size, and only a regular
  file is read;
- a launcher that is missing, a policy that is not in force, a worktree the
  launcher does not approve, an unconfirmed cleanup — all of them fail
  **closed**. There is no fallback to the host.

### The boundary of the sandbox

The sandbox has **one** boundary: the **policy of a project**, applied by the
launcher. Everything else is a check of the adapter, and a check of the
adapter is a defense in depth — it is not the boundary.

The account of the agent alone is **not** a boundary for a coding agent. A
separate uid separates the account from the developer; it does not limit what
the account reaches. A command of the model is a **shell**: it may read
whatever the account may read, and the checks of the paths below do not
confine a shell. Only the launcher can.

The sandbox therefore refuses anything that is not behind the policy of a
project — twice:

| Check | What it forbids | Where it is enforced |
| ----- | --------------- | ------------------- |
| the runner must declare the isolation `project` and the lifecycle `session` | a sandbox that runs behind the account alone, or whose stop does not reach the whole tree of a run | `createAgentAccountSandbox()` — the refusal before anything runs |
| every answer must come from a run whose level really was `project` and `session` | handing over the answer of a run that was not behind the policy of a project | the adapter — the level of the result (`isolationLevel`, `lifecycleLevel`) is the proof, the declaration of the runner is the intent |

There is no silent downgrade to `uid-only`: the runner of the account refuses
such a run before the program starts (see
[agent-account-runner.md](agent-account-runner.md)), and the sandbox refuses a
runner that asks for one.

### The paths of the model

The paths of the model are resolved against the root of the worktree: an
absolute path of another project, a traversal and a symlink that points out
of the tree are refused (`invalid_path`). The check resolves the longest
existing prefix of the path, so a file that is about to be written is checked
as well.

The name of a path is the name **as it is**: a space at its beginning or at
its end is a part of the name in POSIX, and trimming the path would read one
file and write another. A path that cannot be resolved — a component that is
not a directory, a link that loops, a null byte — is a path that is not
valid, and it is the error of **that** path: the other paths of the batch are
not lost by it.

This check is a **defense in depth**: it runs before the use of the path, and
the two are not one atomic act. The boundary that closes the gap is the
policy of the project — the tree of the worktree is what the launcher gives
to the account, and a path that leaves it does not exist there. The adapter
does not replace that boundary with a check of its own, and it does not
pretend that a check of its own would be one.

### The transfers of a file

A transfer is not a write of a file: it is a run of the account, and a run
that did not really finish is not a transfer.

- **The kind of the path is asked first.** The content of a file is the base64
  of it, and the shell answers with the kind of the path when there is no
  file to read (`file_not_found`) or when the path is a directory
  (`is_directory`). The base64 is read **without a pipeline**: a pipeline
  answers with the exit code of its last command, and a file that is not
  there used to look like an empty file that was read.
- **Only a regular file is read.** A FIFO without a writer holds the read
  until it comes, and a socket or a device is not a file at all: the path is
  refused (`permission_denied`) instead of being read.
- **The read is bounded.** The content is copied into a file of its own and
  the copy stops one byte after the bound of a transfer (four mebibytes by
  default). The size of the file is measured by the copy and not by a
  `stat`: a stat is a moment of the past, and a file that grows while it is
  read would slip through it. A file that does not fit the bound is refused,
  and it is not read to its end.
- **A transfer has its own bound in time.** A transfer waits for something
  the model does not control, so it always has a bound (a minute by default,
  and never longer than the bound of a command). The bound of a command is
  always there too: a command that never ends holds the account of the
  agent against every other run.
- **A write never goes through a link.** The content is written to a file of
  the same directory and that file is **moved** onto the path: the move
  replaces the path itself, so a link that points out of the tree is replaced
  and never written through.
- **A write makes the parents of the file.** The file tools of the runtime
  write into a directory that may not be there yet, so the parents are
  created — by the account that writes the file, under the account of the
  agent. The directory is checked before anything is written in it, and a
  directory that may not be written in is a refusal of **that** file: the rest
  of the batch is still written.
- **A transfer that did not finish is not a transfer.** A timeout, a
  cancellation, a cut output, an unconfirmed cleanup and a process that
  outlived the run are all failures: the file may be half written, or a
  process of the run may still be writing it. The answer is
  `permission_denied` — never a success, and never a `file_not_found` that
  would disguise a timeout.
- **The status of the encoding is the status of the command.** The shell
  ends with the status of its `base64` and not with the status of the
  removal of the temporary file: a cleanup that succeeded must not hide a
  failed encoding behind its own zero. A file that was encoded badly is not
  a file that was read.
- **A file that cannot be read is not a file that is missing.** The existence
  of the path is asked first, and a read that fails is a read that failed
  (`permission_denied`) — a `file_not_found` would be a lie about the tree of
  the agent.
- **The temporary file of a transfer is the shell's own.** It is created with
  `mktemp` in the directory of the file, with the mode the shell gives it, and
  it is removed by a trap on **every** way out — the failed copy, the failed
  size check, the failed encoding and the killed process. A transfer that
  failed leaves nothing behind in the tree of the agent.
- **The temporary file of a WRITE stays in the directory of the file.** The
  move onto the path has to be a rename on **one** filesystem: a file of
  another one would be copied, and a copy is not atomic — a half written file
  would be a file of the agent. There is no fallback to another directory for
  a write: a directory that cannot hold the temporary file is a refusal. A
  **read** may fall back to the temporary directory of the host — it replaces
  nothing there.
- **The bounds of the sandbox are checked where they are given.** A bound
  that is not a positive whole number — zero, a negative one, a fraction, an
  infinity — is refused at the construction of the sandbox: a bound goes into
  a command of the shell, and a bound that is not one would change the
  effective boundary of the sandbox.

### The states of a sandbox

The doctor tells the three states of the sandbox apart, because they are three
different guarantees:

| State | What it means | How it is measured |
| ----- | ------------- | ----------------- |
| **configured** | the runtime is installed and its version is the tested one | the check `coding-agent` (the manifest of the package is read; the package is not loaded) |
| **verified** | the boundary holds on this machine — the account of the agent AND the policy of a project | the check `agent-account` — the identity of the account, the policy of the project and the cleanup of the process tree |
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
  to the worktree. A command is a shell, and a shell may ask the launcher for
  something else — only the launcher can refuse it. What the launcher gives
  to the account is the policy of the project, and the manifest of the project
  is what says what it gives. The launcher binds a **baseline of the system**
  (the programs of `/usr`, `/bin` and the like, and a few named files of
  `/etc`), and that baseline stays visible: the boundary of a project is a
  boundary of the *trees of the host*, not of the system the agent runs in.
  A scenario that claims "everything outside the project is invisible" would
  be claiming more than the launcher promises — the scenarios measure the
  files of the host and the trees of the other projects, and the positive
  control measures the files of the project itself.
- **The symlinks and the race.** The path of the model is resolved before the
  command runs, but the check and the use of the path are not one atomic act:
  a link swapped in between them is a limit of the check. The boundary of the
  launcher is what closes it — the tree outside of the worktree is not there
  for the account.
- **The bound of a file.** A download that does not fit the bound of the
  bound of a transfer (four mebibytes) is refused, and it is not read to its
  end; a download that does not fit the bound of the capture (8 MiB) is
  refused as well — a cut file is not a file, so the sandbox answers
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
| the diagnostics were cut | the output and `... The diagnostics of the command were cut off.` | the code of the command |
| the run was refused | the output and `Error: <the reason of the refusal>` | `null` |

The cleanup that is not confirmed is a **failure of the command**: a process of
it may still be running, and the caller has to know that. A cleanup that
**failed** is a cleanup that was not confirmed: the command that ended with
the code zero is not a success of the sandbox.

The diagnostics of the command are part of the answer, so a cut stderr is a
cut answer: the flag `truncated` says that the output the model reads is not
the whole of it, whichever stream was cut.

### The scenarios of the sandbox

The end-to-end scenarios of the sandbox need a machine that can provide the
policy of a project. A machine that cannot is **skipped, and it says so** —
the scenarios are not run in a weaker mode and called a pass:

- the scenarios of the **account** (the identity of the account, the cleanup of
  the tree of a command) run everywhere the launcher is installed, and they
  prove what they say: the identity of the account and the cleanup of the
  group of the processes. They do **not** prove the isolation of a project;
- the scenarios of the **sandbox** (the worktree of the run, the boundary of
  the paths, the cleanup of the descendants) need the policy of a project and
  the scope of a session of the launcher.

The cleanup scenario looks for the **descendant** of the command and not for
the shell: the marker of the scenario is in the arguments of the descendant
(the shell it starts), so a descendant that outlives its parent is found. A
marker that only the shell carries would make the scenario pass without
proving anything. The cleanup is checked on **both** ways out of a run: the
bound of the command and the cancellation of the run.

The fixtures of the scenarios live in a **project of their own**, next to the
project of the run and to the file of the host, and **outside the temporary
directory**:

- the namespace of the launcher has a **private /tmp**, and a fixture that
  lived there would be invisible for the wrong reason — the private /tmp
  would hide it, not the boundary of the project. A fixture outside it can
  only be hidden by the boundary itself;
- the **second project** is a worktree with a manifest of its own that is
  never applied: the tree of another project is not bound into the namespace
  of the run, and the scenario reads its file through `execute()` — a plain
  `cat` of a path the adapter never saw;
- the **positive control** reads a file of the project itself: without it a
  negative scenario would prove nothing, because a command that reads nothing
  at all would pass every one of them;
- the **swap of a symlink** is a scenario of its own: the check of the paths
  of the adapter and the use of the path are two moments, not one, and the
  boundary — not the check — is what holds when a link is swapped between
  them.

The checkout of the developer is **never** written to: the suite provisions
its own tree, the links it makes have names it made up, and the error of
their creation is never ignored — a link that was not made is not a
scenario, it is a different one that passes for the right reason.

### The scenarios are mandatory in the CI

The unit tests prove that the adapter **refuses** a runner without the
guarantees. They cannot prove that the launcher **keeps** them: only a real
run of a real command under the real policy of a project shows that a command
of the model cannot read a host file outside the project, cannot read the
files of another project and cannot follow a symlink out of the tree.

The job of the CI that installs the launcher therefore runs the scenarios of
the sandbox with TEN_X_CHAT_AGENT_ACCOUNT_SANDBOX_E2E=1, and the flag turns a machine
that cannot provide the policy of a project into a **failure of the job**
instead of a skipped test: a security job that goes green because it skipped
what it had to check is not a security job. On a machine without the launcher
the scenarios are skipped, and they say why — the proof of the isolation is
the job, never a local run.

The job provisions the **project of the scenarios** itself and names it in
TEN_X_CHAT_SANDBOX_E2E_PROJECT: the checkout of the developer is not a
fixture of a security test, and a project that the launcher does not approve
is not a project.

## The runtime

The runtime of the coding agent (`deepagents`) is an **optional** dependency
on purpose: it is loaded on demand (`await import('deepagents')`), and the CLI
does not need it to chat or to review. The stack of the runtime drags in the
whole langchain peer tree — tens of megabytes — and the CLI of a chat must not
carry it.

It is declared as an **optional peer dependency** (`peerDependencies` with
`peerDependenciesMeta.optional`), and it is a devDependency of the
repository — the tests and the development need it, and an ordinary
production installation does not pull it in. **Measured** on a production
installation (`bun install --production` in a copy of the package): the
runtime and its peer tree are **not** there, the CLI works, and the doctor
says that the runtime is missing and how to install it. The doctor tells a
**missing** package, a package whose manifest **cannot be read** and a
package whose manifest holds **no version** apart: the hint of the second and
the third one is not "install it".

The version that was tested is `deepagents@1.17.1`; the range is
`>=1.17.0 <1.18.0` (`CODING_AGENT_RUNTIME` in `src/core/doctor.ts`).

### The production runtime

`src/coding-agent/deepagents.ts` is the adapter of the port over the official
package: the `deepagents` graph drives the loop of the agent, the sandbox of
[the section above](#the-sandbox) carries every filesystem and shell operation,
and the official checkpointer of LangGraph
(`@langchain/langgraph-checkpoint-sqlite`) keeps the thread of the workflow
between the turns — one database per thread under `~/.10x-chat/agents/`.

The runtime knows nothing of the workflow: it is given a worktree and a thread,
and it answers with the events of a turn. The **thread of a workflow is the
workflow** — its id is the id of the workflow — and a thread that is bound to
another worktree is refused: the agent may not move its own project root.

A turn does not throw: it ends, and the end is the outcome of the turn
(`completed`, `failed` or `cancelled`). A graph that failed did not throw at the
model — the failure is the outcome, and the work may have reached the model, so
the submission is `unknown`.

### The lifecycle of the runtime

The runtime holds three things that outlive a turn: the **checkpointer** of a
thread, the **binding** of a thread and the **turns** that run.

**The binding of a thread is written down and never rewritten.** The
checkpointer of LangGraph keeps the history of the thread, but it does not know
the worktree the thread works in, so the bindings are kept beside it
(`<threadId>.binding.json`, `0600`, written atomically). A `start` writes them,
a `resume` reads them and compares **every** field — the workflow, the
repository, the worktree, the commit the work started at and the version of the
runtime. A thread that is opened with another worktree is refused **before** the
sandbox is made and before the model is asked: a thread that moved is a turn
that runs in the wrong tree.

**The scopes of the runs are published while the turn runs.** Every command of
the agent runs under a scope of the launcher, and the scope holds the whole
tree of the run — a descendant that left the group of the processes is still
in it. The runtime publishes the id of a scope as the event `scope`, and the
workflow writes it down while the turn runs: a stop that happens after the
death of the CLI has nothing else to reach the tree of the agent with.

**The handoff of a scope is durable.** The event `scope` is not enough: the
graph of LangGraph gives its next state only when a tool call is over, and a
command of the model may run for minutes — the scope would be known by the
runtime and unknown by the workflow for all of it. The turn therefore carries
an `onScope` callback: the runtime calls it the moment it knows the scope and
waits for the answer, and the answer is the **proof** that the scope is on the
disk. The sandbox waits for that proof too: a command of the agent does not
start while the scope of the run before it is not written down. A scope that
nobody holds is a tree of processes that nobody could stop.

**A handoff that fails stops the turn.** The failure of the durable write is
never swallowed: the promise of the callback is awaited as it is, the runtime
aborts the turn (the graph and the command of the model are stopped) and the
outcome is `unknown` — nobody can say whether the tree of the agent is still
there. The sandbox refuses every command after it: a scope that could not be
written down is a tree of processes that nobody could stop, and the agent does
not run anything else in the worktree. The failure of the write of a scope is
not the success of a tool call: the command is refused and the model is told
that it failed.

**The directory of the checkpoints is private.** The checkpoints of the threads
and the bindings of them are the history of the work of the agent: the
directory that holds them is brought back to `0700` on every use, and a
directory that belongs to another user, a link in its place or a directory that
cannot be brought back to private rights is refused.

**A binding that cannot be read is never replaced.** Only a file that is not
there means that the thread was never bound. Every other error — the rights,
the disk — is a state that is unknown, and it stops the resume: a thread whose
binding cannot be read is never bound to another worktree behind the back of
the caller.

**A binding that is lost is never reconstructed either.** A thread whose
binding is not on the disk and whose **checkpoint** is on the disk is a thread
whose worktree cannot be proven any more: the history of the work of the agent
is there, and the file that says which tree it belongs to is not. Such a
thread is **not** rebound — the resume is refused, and a human decides what
the thread was doing. A thread with no checkpoint at all is a new thread, and
it is bound.

**A cleanup that is not confirmed is `unknown`.** The end of the stream of the
graph is not the end of the work: a run whose cleanup could not be confirmed
leaves the outcome `unknown`, and the turn that was cut off is not a turn that
is over.

**The close of the runtime releases everything.** The turns that run are
stopped, driven to their end and waited for; the turns that nobody read are
ended with their outcome recorded (`cancelled`, `not_submitted`) and their
generator is **not** returned — a consumer that reads such a turn afterwards
gets that outcome and not an empty end. The checkpointer of every thread
is closed **after** that — the connection of SQLite is in `db` of the official
`SqliteSaver`, and it is closed there. A close that comes twice is safe, a
runtime that is closed takes no new turn, and a release that fails is reported
instead of being swallowed: a cleanup that is not confirmed is not a cleanup.

**The close of the runtime is bounded.** A graph that ignores the abort of a
turn would hold the close of the runtime — and with it the command of the
user — for ever. The wait for a turn that does not end has a bound (five
seconds, and the bound of the runtime in the tests): a turn that does not end
in time is **named**, and the checkpointer of its thread is **not** released —
the generator of the turn may still use it, and a checkpointer that is closed
under a running thread is a broken thread. The release that is not confirmed
is reported, and the caller of the close sees it.

**A checkpointer that was not released stays in the runtime.** The close that
gave up on a turn does not drop the checkpointer of its thread: the turn may
end later, and a close that comes after it releases the checkpointer then. A
checkpointer that leaves the runtime is a checkpointer that nobody may close
any more — the protection of a running graph would become the loss of the
possibility of the cleanup. The same is true of a release that **failed**: it
is not a release, the checkpointer stays, and the next close tries again.

### The composition root

`src/coding-agent/production.ts` names the model, the boundary of the commands
and the place of the checkpoints — the objects it builds live here and in the
runtime, and never in the record of a workflow, which is a file that can be
read, written and compared.

The model is a **tool-calling** chat model of LangChain: the official provider
package of Anthropic (`@langchain/anthropic`), which speaks to an
Anthropic-compatible endpoint. `chatgpt-use` is not a chat model — it answers a
chat, it does not call tools — and it stays the reviewer of the change.

| What | Where it comes from |
|---|---|
| the model | `TEN_X_CHAT_AGENT_MODEL` (or the caller) |
| the key of the model | `TEN_X_CHAT_AGENT_API_KEY`, or the secret `agent.apiKey` of the secrets store |
| the endpoint | `TEN_X_CHAT_AGENT_BASE_URL`, or the default of the provider |
| the commands of the model | the runner of the account of the agent — every one of them runs behind the policy of the project |
| the checkpoints | `~/.10x-chat/agents/` |

The environment wins over the secrets store: a run of the workflow is a run of
a shell, and the shell is where the key of the model usually is. The secrets
store is the fallback — a key that outlives the shell is a key of the store.

The model is resolved **when the agent is asked for a turn** and not before: a
command that asks the agent for nothing — a stop, a status — must not need a
model, and a workflow whose checkout is not a repository must say so before it
complains about the model.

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
