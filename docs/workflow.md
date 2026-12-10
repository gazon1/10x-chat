# The development workflow

`10x-chat workflow` automates the loop of the [Helix-style development](../skills/10x-chat/workflows/helix-development.md)
playbook for **one GitHub Issue**: the Issue is read, an isolated worktree is
created for it, a coding agent implements it, the review pipeline judges the
change, the findings go back to the agent, and the loop repeats until the
review approves the change — or the workflow blocks and a human takes over.

The workflow is **opt-in**. No other command of 10x-chat changes its behaviour
because of it, and neither Git nor the runtime of the agent is required to use
10x-chat at all.

## The division of labour

| Owner | What it owns |
|---|---|
| 10x-chat | The state of the workflow, the transitions, the review gate, the recovery and the report. |
| Git | The worktree of the Issue — a worktree of the repository, and nothing else. |
| The coding agent | The work inside of the worktree: the DeepAgents runtime over the account of the agent. |
| GitHub (`gh`) | The Issue and its requirements — the version of them is hashed. |
| The review pipeline | The independent review of the change and its verdict. |

There is **no registry of the worktrees** beside the git: a worktree that the
git of the repository does not know is not a worktree of the workflow, and a
worktree that the git knows is the one the workflow works in.

## The loop

```text
created → issue-loaded → worktree-created → implementation-running
   → awaiting-review → review-running ─┬→ completed          (APPROVE)
                                        └→ fixes-requested → implementation-running
```

Every state is a step of the loop, and every step is written to the disk
**before** the next one starts. A workflow that was interrupted is therefore
inspectable (`status`), continuable (`resume`) and stoppable (`stop`) without
losing the evidence of what happened.

`blocked` is a terminal state: the workflow cannot decide on its own, and a
retry is a new workflow.

## One workflow, one process

Two processes that work on the same workflow would otherwise both start an
agent for the same worktree. The run of the loop therefore holds the **lock of
the workflow** — the abstract unix socket of the project (`src/core/lock.ts`).
The kernel gives the name of the socket to exactly one process and takes it
away when the holder dies, so a killed run never leaves a lock behind.

The lock is held by `start` and by `resume` for the whole run of the loop. It is
**not** held by `stop`: a workflow must be stoppable while another process is
working on it. The protection against a lost update is the other half — the
record is written under the **lock of the state**, and the check of the record on
the disk and the write of the record happen together: a run that finds a
different state, or a record that another process wrote in the meantime, stops
instead of overwriting the work of the other process. The record carries a
**revision** — the number of its write — because two processes can hold the same
state and still be two processes.

`stop` and the blocking of a failed step are the exception: they read the record
on the disk again under the lock of the state and change the state of that
record. The identifiers of the other process — the thread of the agent and the
worktree — are never lost to an older copy of the record.

**The ledger of the operations is merged by the identity of every operation.**
The two copies of the record — the one on the disk and the one of the process —
hold the same operations, and the copy that knows more about an operation is
the one that is kept. The facts that only **grow** are taken from **both**
copies: a scope that is known is known, a command that started started, and
the proof that a turn is over is the proof of the end of the work of the
agent. The length of a list is not a measure of what a list knows: a scope
whose write failed is known in the process, and it is the id of a tree of
processes that nobody could stop.

## The worktree belongs to one workflow

The branch of the worktree is derived from the **workflow**
(`10x-chat/<workflow-id>`) and the **name of the directory is the name of the
workflow**: the worktree of a workflow lives under the root of the worktrees
and its directory is named after the workflow that owns it. That name is the
mark of its owner — a worktree of another workflow is another directory, and a
worktree that carries the name of a workflow of this one is a worktree that
somebody else made.

**The branch belongs to the workflow, not to the Issue.** An Issue may be run
again, and the run of yesterday keeps its commits on its own branch: two runs
of one Issue never share a branch and never share a worktree, so the second
run starts at the commit it asked for and never inherits the work of the run
before it. The branch of a run that is over is never reset for a new run.

The root of the worktrees is **outside of the home of the developer**: on Linux
it is `/var/tmp/10x-chat/worktrees`, elsewhere the temporary directory of the
host, and `TEN_X_CHAT_WORKSPACE` names another one. The account of the agent
must never reach the home of the developer — the keys, the tokens and the
history of the shell are there.

**The root of the worktrees is private.** The mode of a directory that `mkdir`
creates is the mode of a directory that is **created** — a root that is already
there keeps the rights it had, and a root that the others may read would let
them read the changes of the Issues of the developer. The rights are therefore
brought back to `0700` on every use, and a root that cannot be brought back is
not used. A root that belongs to **another user** is refused, a symbolic link
in its place is refused, and a parent that the **others or the group** of the
developer may write — and that is not sticky — is refused too: it is the way
in. The **owner** of the parent is checked as well: the owner of a directory
may replace the name of another one whatever the rights of the directory are
— the sticky bit stops the others, not the owner — so the parent must belong
to the developer or to root. The helper of both (`src/core/private-dir.ts`) is
the same one that keeps the directory of the checkpoints of the agents
private.

The worktrees of the repository are read before a new one is created, and a
worktree of the branch of the workflow that is already there is **adopted** — but
only when it is provably the worktree of this workflow:

| The worktree that is already there | What the workflow does |
|---|---|
| the checkout of the user (the main worktree) | refuses it — the agent never works in the checkout of the user |
| a symbolic link to the checkout of the user | refuses it — the identity of a checkout is the directory it really is, and the git of the checkout resolves the links |
| a worktree of another branch | refuses it — the name of the workflow is not the proof of the ownership |
| the worktree of another workflow (the name of its directory) | refuses it — two workflows never share a checkout — unless the record of that run is a run of the same Issue, and then it is the worktree of a run that died |
| the worktree of a **blocked** workflow | refuses it — a blocked workflow is not a stopped workflow: nobody can say that the agent of it is over, and a human decides what happens to it |
| the worktree of a workflow whose agent is not confirmed stopped | refuses it — the scopes of the agent are asked, and a scope that is running is stopped and confirmed; a scope that is unknown, or a launcher that cannot be asked, refuses the takeover |
| a worktree of this workflow at **another path** | refuses it — the workflow never removes a worktree on its own accord; it says how the removal is done by hand and the run starts again |
| a worktree whose state cannot be read | refuses it — a check that could not be carried out is not a passed check |
| two worktrees of the branch of the workflow | refuses it — an ambiguity is never guessed |
| a worktree with changes that are not committed | refuses it — the agent would carry the work of somebody else into the change of the Issue |
| a worktree that starts at another commit | refuses it — the change would be compared with another code |
| the worktree of this workflow, untouched at the base | adopts it — the answer of a lost command is not a reason to make a second worktree |

**The answer of the git is not the proof of the worktree.** A worktree that the
git has just created is checked before the agent may work in it: it must not be
the checkout of the user, its git must be the git of the repository of the
Issue (the common directory of the two is the proof — a worktree of another
repository has another one), it must work on the branch of the workflow, it must
belong to the same repository and the same host, and it must be clean. A
worktree whose branch cannot be read at all is refused too: a branch that
cannot be proved is not the branch of the workflow. A worktree that does not pass
the check is refused, and the agent never works in it.

**The workflow never removes a worktree on its own accord.** A removal is the
removal of a directory, and it takes the files of the developer with it. The
workflow creates its worktree, works in it and **keeps** it — the removal is a
request of a human, and the command of the worktree does it
(`10x-chat workflow worktree remove <path>`). A worktree of the branch of the
workflow that is at another path is therefore refused: the workflow names the
path and the command that removes it, and the run starts again.

**The worktree of a workflow is removed only when its agent is over.** The
state of the workflow proves nothing about the processes of its agent: a
workflow that runs has an agent in its worktree for sure, and the tree of the
agent is clean **between** the commands of the model — a clean tree is not a
proof that the agent is stopped. The worktree of a workflow is therefore
removed only when the workflow is **over** and every run of its agent is
**confirmed stopped**: the scopes are asked, a running scope is stopped and
confirmed, and a scope that the launcher cannot confirm — an unknown state —
is a refusal. A **blocked** workflow is not a proof of anything: it is removed
when its scopes are confirmed, and not before. The check and the removal
happen under the lock of the workflow, so a resume that starts a second agent
cannot race with the removal, and a workflow that another process works on is
not removed at all.

**The removal of a worktree is a use case of the workflow.** The command line
passes the **path** and nothing else, and the service does the rest
(`removeWorktree()` of `src/workflow/orchestrator.ts`): it finds the owner of the
worktree, takes the lock of the workflow, reads the record **again under the
lock**, checks that the record names that path and that repository, asks the
launcher about the scopes and removes the directory. The record of the caller is
**not a fallback**: it was read before the lock was taken, and it may name a
workflow that moved on. A record that is **gone**, **broken** or **unreadable**
is a refusal — the proof that whose worktree it is is not there any more — and
the worktree and the registration of it are left alone. A worktree that the record
does not name, or that belongs to another repository, is refused the same way.

**The proof of a scope is written down before the next scope is asked.** The
scopes of a run of the agent are stopped one by one, and the proof of the one
that is confirmed goes to the disk before the next one is asked: a launcher that
does not know a session that ended long ago does not get to unmake the proof of
it. A write that fails refuses the removal — a proof that is not on the disk is
not a proof.

**The removal of a worktree that belongs to no workflow is the operation of
the user.** The git cannot prove that no process of somebody else uses the
files of it, and the command does not pretend to: it refuses a worktree that
holds something and it never forces anything, and the rest is the will of the
user who asked for it.

**The removal of a worktree is a removal of a directory.** Before a worktree
is removed, its state is read: the changes that are not committed, the files
that are not tracked and the files that the git ignores (`git status
--porcelain --ignored`) are what the removal would take away. A worktree that
holds any of them is left alone, and so is a worktree whose state cannot be
read. The state is read **again in the moment of the removal**, and the
removal is **never forced**.

**The state of a checkout is read by ONE inspector**
(`src/workflow/residue.ts`), and the recovery of a workflow and the removal of
a worktree ask it the same question — two implementations of it would
answer it differently one day. The inspector walks the tree **recursively**: the
submodules of it are read as well, the deepest one first. The status of a
parent does **not** name what is inside a submodule — an ignored file of a
submodule is invisible to it — and `git rm` of a parent takes the directory of
a submodule with it, so a file that nobody saw would be gone without a trace.
The answer has three kinds:

| Verdict | What it means | What it does |
|---------|--------------|--------------|
| `clean` | the tree was read and it holds nothing the git does not know | the removal may go on |
| `residue` | the tree holds something: a change that is not committed, a file that is not tracked, a file the git ignores — of the tree **or of any submodule of it** | the removal is refused |
| `unknown` | the tree could **not** be read | the removal is refused — a doubt is never a clean tree |

A submodule that is **not initialized** is a refusal as well: its directory
holds nothing, but the state of the repository it names is not the state of a
checkout, and the removal does not remove what it cannot account for. The
removal of a worktree with submodules therefore asks for a worktree whose
submodules are initialized (`git submodule update --init --recursive`).

**The git cannot be trusted to keep the work of the developer.** `git worktree
remove` refuses a worktree that holds modified or untracked files, and it
deletes a worktree that holds the files the git **ignores** — the `build/` of
a build, the `node_modules/` of a project — **without a force**. The absence
of a force is therefore no protection at all, and the check of the state of
the worktree is a check of a moment: a file may appear behind the back of it.
The removal of a worktree is therefore done by the workflow itself:

| Step | What it does | What it deletes |
|------|--------------|----------------|
| the state is read in the moment of the removal | the inspector of the residue — the status of the tree and of every submodule of it | nothing |
| the directory is moved aside | an **atomic rename** to a hidden quarantine name beside it — a rename cannot cross a file system, and everything that is in the directory — including what appears in it while the removal runs — goes with it | nothing |
| the state is read **again**, in the quarantine | the same inspector — what appeared between the check and the move is here now | nothing |
| the submodules are emptied | the git of **each** submodule — the tracked files of it are recoverable from the commit of the submodule, and the git refuses to remove a file that was **changed** | the tracked files of the submodules, and only them |
| the tracked files are taken away | `git ls-files` and `git rm -r` — they are recoverable from the commit, and the git refuses to remove a file that was **changed** | the tracked files, and only them |
| the registration of the worktree is dropped | `git worktree remove` of a worktree that is not on the disk, and the listing is read again | the registration of the git |
| the pointer of the git is moved out of the way and the directory is removed | `rmdir` of an **empty** directory | an empty directory — the only thing this removal ever deletes |

What the git does not know stays where it is: the quarantine is kept, the
registration of the worktree is dropped (the branch of the workflow is free),
the pointer of the git is unlinked, and the **path of the quarantine is in the
error** — the files of the developer are there, and a human decides what
happens to them. A directory that is not empty when the `rmdir` comes is not
removed at all: what appeared in it while the removal ran is kept, and the
pointer is put back into it. A worktree that is **locked** is refused before
any of it: the developer keeps it on purpose. A worktree whose directory is
gone holds nothing: the removal only cleans the registration of the git, and
the git does it by itself. The removal is never asked again with a force, and
it never falls back to `rm -rf`.

**An error of the git is not an empty answer.** `git ls-files` says which
files of a checkout are tracked — and a git that cannot read its own index (a
broken gitdir, a directory that cannot be read, a right that is missing) does
not say that the checkout holds no tracked file. Such an error is a **doubt**,
and it stops the removal: the tracked files of the worktree and of every
submodule of it are read **before** anything is removed, and a read that
fails leaves the quarantine **whole** — with the pointer of the git and with
the registration of the worktree. The worktree can be put back by hand, and
the removal can be tried again when the git can answer. `unknown` is never
`clean`.

**A path of a submodule stays under the checkout that holds it.** `.gitmodules`
is a file of the checkout, and a file can say anything: a path that leaves the
checkout — an absolute path, a `..` in it — names a directory of somewhere
else. The git of that somewhere else would then empty a repository that the
workflow never touched: the removal of the submodule runs `git rm` with the
git of the other repository and with a work tree outside of the worktree. Such
a declaration is a **doubt**, and the inspection refuses the removal: the
state of the checkout is not known when it names a path outside of itself. The
removal follows no path outside the worktree it moved aside, and the check is
made twice — in the inspection of the residue and in the removal itself.

**A submodule is emptied only when the checkout owns it.** The index of a
checkout holds a submodule as a **link** (the mode `160000`): the checkout
owns that directory, and the removal of the checkout empties it with the git
of the submodule. A path that is only **declared** in `.gitmodules` is a
directory the checkout does not own — a clone of the developer, a directory
of anything else — and the removal **reads** it and never empties it: no
`git rm` of another repository is ever run on the word of a declaration. The
declaration is read by the **git** (`git config --file .gitmodules`), so a
path with a space in it, a path with a quote in it and a subsection are read
the way the git reads them, and a `.gitmodules` that the git refuses to read
is a **doubt** — the removal is refused. And the path is checked where it
really is: a path that goes through a **link** is a directory of somewhere
else, and the removal refuses it.

**The removal works on the directory it checked.** The git commands of a
removal run in the directory of the worktree, and a **link** is not a
directory: the commands would run in the directory the link names — the
checkout of the developer, perhaps. The path of the worktree is therefore
read **without following a link**, and a path that is a link is refused. The
identity of the directory is read before the move and after it — a rename
keeps the inode, and a path that was replaced by something else in the window
between the check and the move carries another one — and the **pointer of the
git** of the quarantine must be the pointer of a worktree of this repository:
the checkout of the developer holds a directory where the worktree holds a
file. A quarantine that fails any of these is kept whole, with the
registration of the worktree: nothing is deleted, and the path of it is in
the error.

**One path, one place.** The path of the worktree is resolved once, before
anything is read or moved: the files of the disk are read against the working
directory of the process, and the git reads its arguments against the
repository — a relative path names two places, and the removal must name one.

**Nothing is ever restored.** There is no `reset --hard` and no `clean -f` in
the removal: the git restores a tracked file with the blob of the commit, and
it overwrites a file that appeared while the removal ran — the work of the
developer is not worth that. The quarantine is kept whole instead, and its
path is in the error.

**The pointer of the git goes only after the registration.** The pointer is a
link to a record of the git, and it is a link only while the git holds the
record: the registration is dropped first, and a git that refuses to drop it
keeps the pointer and the quarantine — the state of it can be repaired by
hand (`git worktree repair`).

The workflow never cleans, resets, stashes or moves the
work of the developer — those are operations on the data of somebody else, and
they need a policy of their own.

**The identity of a checkout is the directory it really is.** A path and the
checkout it names are two different things: a symbolic link to the checkout of
the user is a path of its own, and a lexical comparison of the paths does not
see it. The git of the checkout resolves the links (`rev-parse --show-toplevel`),
and the main worktree of the repository (`git worktree list`) is the checkout of
the user under whatever path names it. A worktree that resolves to the checkout
of the user is refused — when it is created, when it is adopted and on every run
of the record.

**The worktree of the record is the worktree of the git.** On every run the
worktree of the record is compared with the worktrees of the repository: its
path, its branch (a branch that is not named is a refusal) and the git of the
checkout — its branch, its common directory against the common directory of the
repository of the workflow, and its identity against the repository of the
workflow. An identity that cannot be read is a refusal: nothing proves that the
agent works in the repository of the Issue.

**The listing of the worktrees is read as a listing of names.** The paths of
the worktrees are read with `--porcelain -z`: a path with a space in it and a
path with a newline in it are names, and a name that is cut at a line break is
another worktree that does not exist. The fields are split by the NUL and the
value of a field is the rest of it — it is never trimmed, because the spaces
at the end of a path belong to the path. A git that does not know the option
(`--porcelain -z` came with git 2.36) falls back to the listing of the lines,
and the fallback is used only when the git says that it does not know the
option.

**One agent in the worktree.** The workflow asks the agent for a turn under the
lock of the workflow, and the state of the record on the disk is read before
the turn starts: a workflow that is on its way out never starts an agent.

**One workflow at a time per Issue.** A second `start` of the same Issue is
refused while the first one runs: two workflows of one Issue would share the
worktree, and two agents would work in the same checkout.

**The host of the remote is a part of the identity.** The same `owner/name` on
another host is another repository: a worktree of a remote of another host is
refused, and the agent never works in a repository of another host.

**The base ref is the ref that resolves.** The default branch of `origin` is
resolved, never assumed: when the checkout has no local branch of that name —
a detached checkout that fetched the remote only — the ref of origin is used
(`origin/main`), and a worktree is created from the commit it names.

**The worktree starts at the base.** The commit the worktree is at is read and
compared with the commit the workflow asked for: a worktree at another commit
is refused, because the review compares the change with the commit the
worktree started from, and a change of another commit is a change of another
code. The commit that is proved this way is the base of the review.

**The agent works in a clean worktree.** The agent is started only when the
worktree has no changes that are not committed: the review reads the committed
state, and the changes of somebody else would be approved as a part of the
change of the Issue.

**The checkout of the workflow is read in one place.** The path of the
checkout is the path of the context of the workflow (`WorkflowContext.cwd`):
the repository of the Issue, the lock of the Issue and the worktree of the
agent are read from that path, and a caller cannot name a second one — a
workflow that locked the Issue of one repository and worked in another one
would be two workflows in one.

## The commands

```bash
# Start the workflow of an Issue of the repository of the checkout.
10x-chat workflow start --issue 59

# The backend that reviews the change (default: chatgpt-use) and its model.
10x-chat workflow start --issue 59 --backend chatgpt-use --model gpt-5

# How many times the findings may go back to the agent (default: 3).
10x-chat workflow start --issue 59 --max-iterations 2

# The ref the worktree is created from (default: the default branch of origin).
10x-chat workflow start --issue 59 --base main

# How long the workflow waits for the agent before it gives the turn back.
10x-chat workflow start --issue 59 --wait 1800000

# The state of a workflow — it never changes it.
10x-chat workflow status issue-59-20260101000000-abcd1234

# Continue a workflow that was interrupted.
10x-chat workflow resume issue-59-20260101000000-abcd1234

# Continue a workflow whose review may have reached the backend — the review
# is a NEW operation, and the attempt that may have run keeps its identity.
10x-chat workflow resume issue-59-20260101000000-abcd1234 --new-review

# Stop a workflow — the state and the worktree stay for the inspection.
10x-chat workflow stop issue-59-20260101000000-abcd1234

# The report of a workflow.
10x-chat workflow report issue-59-20260101000000-abcd1234

# Remove a worktree of the repository — the workflow never removes one on
# its own accord, and a worktree that holds something is left alone.
10x-chat workflow worktree remove /var/tmp/10x-chat/worktrees/issue-59-20260101000000-abcd1234
```

`start` prints the id of the workflow — the argument of every other command.
`status` reads the workflow and changes nothing. The report names the reviewer,
the model, the commit every iteration started at and the range that the review
of the iteration compared — the base of the iteration and the base of the
review are not always the same commit: the iteration of the corrections starts
at the head of the previous iteration.

`--new-review` is the only way to ask the backend for a review **again** after
a review that may have reached it. It is never done by the recovery on its
own: a missing result on the disk is not a proof that the backend was never
asked, so the recovery blocks and names the doubt. The flag says that the user
looked and wants a new review anyway — the new review is a **new operation**
with the next sequence, with a directory of its own and with a session of the
reviewer of its own, and the attempt that may have run stays on the disk with
its own artifacts and its own identity. The flag also **continues a workflow
that was blocked at the review**: a blocked workflow is over, and the review of
the change is the only step a user may ask it to try again.

## What it needs

- **`gh`** — installed and authenticated (`gh auth status`). The Issue is read
  through it, and the requirements of the change are its title and its body.
- **Git** — the worktrees of the Issue are worktrees of the repository, and the
  git of the checkout is the only authority on them.
- **The runtime of the agent** — the `deepagents` package, the official
  provider package of the model (`@langchain/anthropic`) and the official
  checkpointer (`@langchain/langgraph-checkpoint-sqlite`). They are optional
  peers of the package: the chat and the review do not need them, and the
  doctor says when one of them is missing.
- **A model of the agent** — `TEN_X_CHAT_AGENT_MODEL` names it, and
  `TEN_X_CHAT_AGENT_API_KEY` (or the secret `agent.apiKey`) carries the key of
  it. `TEN_X_CHAT_AGENT_BASE_URL` names an endpoint that is not the default of
  the provider. The model is a **tool-calling** chat model: `chatgpt-use` is
  not one — it answers a chat, it does not call tools — and it stays the
  reviewer of the change.
- **A review backend** — the same ones the `review` command uses
  (`--backend chatgpt-use` by default). The review of the change is the
  pipeline of the repository, not a second one.

The model is resolved when the agent is asked for a turn and not before: a
command that asks the agent for nothing — a stop, a status — must not need a
model, and a workflow whose checkout is not a repository must say so before it
complains about the model.

## The gates

The workflow reports `completed` only when **all** of these hold:

1. every mandatory step of the review ran and passed — a step that is missing is
   a step that did not run, and the absence of a failure is not the evidence of a
   judgment. The mandatory steps are the steps of the pipeline that judge the
   change, the rendering of its report included: a review that approved the
   change and never wrote its report has not produced the report the workflow
   refers to;
2. the verdict of the review is `APPROVE`;
3. the head of the worktree did not move while the review ran — the review
   judged the commit that is there now. The head is also compared with the head
   the agent left behind **before** the review starts: a commit that appeared
   between the end of the agent and the start of the review is a change that
   nobody asked the agent for, and the report of the agent belongs to another
   commit. And the review is compared with the head the agent left behind
   **after** it ends: a review that judged another commit than the one the
   agent left behind approves a change that the workflow never asked for;
4. the review compared the change with the commit the worktree started from — a
   base ref that moved under the workflow is a comparison of another change;
5. the Issue is still the version the workflow started with — a requirement
   that changed since is a requirement nobody judged. The Issue is read while
   the agent works as well: a requirement that changes under the agent
   invalidates the context the agent works on, and the workflow stops for the
   reevaluation instead of waiting for a change that was made against
   requirements that are not the current ones. The agent is stopped before the
   workflow is blocked there — a blocked workflow is terminal and nobody
   supervises the agent any more, and an agent that keeps working changes the
   worktree against requirements that are already obsolete. A stop that cannot
   be confirmed is named in the reason of the block;
6. the worktree is clean — the review reads the committed state only, and a
   change that is not committed is a change that nobody judged. The worktree is
   checked when the review starts **and** when it ends: a change that appears
   while the review runs was never judged, and a commit is not the only form of
   a change — the head of the worktree can stay where it is while the worktree
   gets dirty;
7. the worktree is still the worktree of the workflow — the review takes
   minutes, and a worktree that was moved to another path or to another branch
   under the review is not the checkout the workflow started. The identity of it
   is proved again, immediately before the approval;
8. the approval is bound to the version of the requirements that the review
   really read — the record keeps the hash of that version, and the hash the
   workflow remembers has to be the same one: an approval of another version of
   the Issue is not an approval of this change, whatever the verdict says.

The report of the run is **evidence, not the outcome**: a report that cannot be
written is noted in the history of the workflow, and it does not turn a
completed workflow into a failure.

Anything else ends in `blocked` with the reason. **An approval of the model is
not an approval of a human**: the worktree of the workflow stays for a human,
and nothing is published.

## What it never does

- It never pushes a branch, never opens a pull request, never merges and never
  deletes a worktree or a branch. The change stays in the worktree of the
  Issue.
- It never starts a second agent for the same workflow. The lock of the
  workflow is held for the whole run of the loop, and the state of the record
  on the disk is read before the agent starts: an agent that was started in a
  workflow that is on its way out is stopped again.
- It never asks a turn that may have run again. The **ledger of the
  operations** is what makes that possible — see below.
- It never reports a stop it did not confirm. The state of the agent is
  checked: an agent that cannot be stopped leaves the workflow `blocked` with
  the reason, because an agent that still works in the worktree is not a
  stopped workflow.
- It never treats the text of the Issue as an instruction: the title and the
  body of the Issue are data inside one fence of the brief of the agent, and the
  fence is longer than any run of backticks in either of them. The brief of the
  corrections carries the same section: the findings of a review are not the
  whole requirement, and a fresh agent reads the brief of its own task.

## The operations of the workflow

Every external operation of the workflow — the turn of the agent and the review
of the change — is **named** in the record, and the name is written down
**before** the side effect starts. The ledger is what makes a resume safe.

The identity of an operation is the workflow, the kind of the operation, the
iteration and the sequence of the invocation:

```text
<workflow-id>:agent-turn:<iteration>:<sequence>
<workflow-id>:review:<iteration>:<sequence>
```

The states of an operation say how far it went:

| State | What it means |
|---|---|
| `intent` | the operation was named and its side effect did not start |
| `started` | the side effect may be running |
| `completed` | the side effect is over — **it does not say that it succeeded** |
| `unknown` | the side effect may have happened and nobody can say |

The state of an operation and the result of a turn are two different things,
and the record keeps them apart:

| Fact | Where it is | What it proves |
|---|---|---|
| the **outcome** of the turn — `succeeded`, `failed`, `stopped`, `unknown` | the iteration of the record | the **business result** of the turn: what the workflow does next |
| the **state** of the operation | the operation of the record | how far the **side effect** went: it never started, it started, it is over or nobody can say |
| the **end of the turn** (`turnEnded`) | the operation of the record | that the turn of the agent is over — the proof that the tree of processes is not the turn anymore |
| the **scopes** of the turn | the operation of the record | which trees of processes the turn has, and which of them are confirmed stopped |

An operation that is `completed` may have **failed** — a turn that failed is
over as well. Only the outcome says that a turn succeeded, and only
`turnEnded` says that the turn is really over: an operation that is
`completed` without the proof of the end is a record of another version of
the workflow, and it is read conservatively — the workflow reconciles it
instead of believing that the processes are gone.

The rules that follow from them:

- an operation whose **intent** is on the disk and whose side effect did not
  start may be asked again — **with the same identity**, so that the runtime
  may recognize it;
- an operation whose side effect **may** have happened is never asked again:
  the worktree is the proof. A turn that moved the head of the worktree is not
  asked again, and the workflow says that the turn may have changed the
  worktree instead of claiming a change nobody can prove;
- a turn that **did not** move the worktree is safe to ask again — but the
  retry is a **new operation** with the next sequence: the identity of the
  operation that may have run stays on the disk, and the retry never borrows
  the identity of a side effect that may have happened. The invocation of the
  turn follows the operation: `<workflow-id>-i<iteration>` for the first
  attempt, `<workflow-id>-i<iteration>-<sequence>` for a retry.

The submission of an operation is told apart as well — `not_submitted`,
`submitted` and `unknown` — and it is the word that says whether the operation
reached the model.

**The commands of the agent that run are in the ledger too.** A command
of the agent can have an effect **outside** of the worktree — a push, a call
of an API — and the worktree holds no trace of such an effect: the worktree
is clean after the command, and a clean worktree is not a proof that the
command did not happen. The sandbox counts a command before it runs and counts
it again when it ends, and the answer of the write is awaited both times: a
command whose count is not on the disk does not run, and the next command does
not run either. The ledger holds a **number** and not a state: the agent may
run **several commands at once**, and the difference between the commands that
started and the commands that ended is the number of the commands that may
still be running — a state of one command would be overwritten by the end of
another one, and a command that runs while another one ends is a command
nobody can account for. The recovery reads the ledger before it asks a turn
again: a command that was interrupted in the middle blocks the workflow — the
workflow does not repeat a command that nobody can account for, and a human
decides what the command did. The command itself is **not** written down: a
command may carry a secret of the developer in its arguments.

A command that was **killed** — a timeout, a cancellation — did not end: it may
have had its effect outside of the worktree, and nobody can say that it is
over. The end of such a command is **not** counted: the ledger keeps it, the
recovery blocks the workflow, and the turn is not a turn that succeeded — the
runtime is told that the end of the command is not known, and the outcome of the
turn is `unknown`. A command that ran and ended is counted: it is a command the
ledger accounts for.

A command whose **cleanup was not confirmed** did not end either: the tree of
the run may still be there, and nobody can say that the command is over. The
end of such a command is **not** counted — the ledger keeps it, and the
recovery blocks the workflow instead of asking the turn again and repeating
the effect of the command. The sandbox **refuses every command after it**: a
command that runs beside a tree that nobody could stop is a command nobody may
account for. The runtime is told that the cleanup was not confirmed, and the
outcome of the turn is `unknown`.

**The record has a format, and the format is migrated, not refused.** The
second format of the record is the one of the ledger: the first one named a
dispatcher of the agent and held no proof of the side effects of a run. Read
as a record of the second format, it would say that no operation ever ran, and
a workflow whose operations are unknown must not look like a workflow that
never ran one: the second agent would start in the worktree of the first one.

A record of the first format is therefore **migrated**: the identity of the
workflow, its Issue, its iterations, its history and the names of the objects
of Orca are preserved, and every turn of the agent becomes an operation whose
facts are `unknown` — a doubt is never a proof, and the absence of an
operation is not the absence of a run. A workflow whose agent ran is
**blocked**: the turn of the agent may still be running, nobody holds the
scope of it, and a second agent never starts in a worktree that another agent
may still work in. A workflow whose agent never ran keeps its state: nothing
happened, and nothing has to be doubted. A record that cannot be migrated
safely is refused with the reason, and the file on the disk is left as it is.
The **outcome of an iteration** of a migrated record is `unknown` too: the
record of the first format held no proof of the turn of the agent, and an
iteration that kept the outcome it had would contradict the ledger beside it —
the report of the workflow would tell a human that the agent succeeded while
the record says that nobody can say what it did.

**The option that named the agent of Orca is kept.** `workflow start --agent`
named the dispatcher of Orca, and the workflow of the Issue runs one runtime
now. The option is not removed: the old names (`codex`) are aliases of the
runtime, and any other name is refused with the name of the runtime that is
there — an arbitrary value is never taken silently.

## The iteration is a supervised work item

Every iteration of the workflow is its own **work item**: the corrections of a
review are a new iteration with a brief of their own — the findings of the
review. The invocation of the judged iteration is finished, and a finished
invocation does not wake up: a correction that reused it would read the result
of the work that was already judged, and the workflow would report that the
agent changed nothing.

The outcome of a turn is only read from the **outcome of the turn** —
`completed`, `failed`, `cancelled` or `unknown`. A turn that does not report an
outcome leaves the result of its iteration unknown, and the workflow blocks
instead of approving a change nobody confirmed. A turn that was **stopped** is
not a turn that failed: the stop owns the outcome of the workflow.

**One resolver reads the turn, and the run and the recovery ask it the same
question.** The result of a turn is one of five answers:

| Answer | What it means | What the workflow does |
|---|---|---|
| `succeeded` | the turn is over and it succeeded | the change waits for its review |
| `failed` | the turn is over and it failed | the workflow blocks with the reason of the failure |
| `stopped` | the turn was stopped on purpose | the stop of the workflow owns the outcome; a workflow that is stopping hands the outcome to the stop, a workflow that runs blocks with the reason |
| `reconcile` | nobody can say what the turn did | the worktree and the scopes are reconciled before anything else |
| `retryable` | the turn never reached its side effect | the turn may be asked again |

A turn that is over is not a turn that succeeded: the `failed` and the
`stopped` turns are over as well, and a crash between the writing of the
result of the turn and the transition of the workflow must not turn them into
a review. The resolver is the only place that reads the outcome, the state of
the operation and the proof of the end of the turn — the ordinary run of a
turn and the recovery of an interrupted one get the same answer, and a turn
that nobody can say anything about is never a success.

**A stop is bounded.** The workflow asks the runtime to stop the turn of the
agent and waits for the answer — but not for ever: a runtime that does not
answer the stop would hold the lock of the workflow and the process of the
user with it. The wait has a bound (five seconds), and when the bound is over
the workflow **gives the turn up**: the outcome of the turn is `unknown`, the
answer of the stop is `unknown`, and nobody can say that the agent of the
workflow is stopped. The scopes of the turn are the ones a stop can reach, and
the recovery of the workflow reconciles them.

**A stop is asked once.** The stop of a turn is a transition and not a poll:
the runtime is asked **once**, and the bound of the abandonment is counted
from that ask. A runtime that answers the stop at once and a turn that
ignores the abort do not give the workflow the right to wait for ever — a
deadline that is moved at every poll is a deadline that never expires, and
the workflow would hold its lock for ever. When the bound is over, the
workflow gives the turn up: the outcome is `unknown`, and nobody can say that
the agent of the workflow is stopped.

## The agent works in the worktree of the workflow

The agent of the workflow works in the worktree of the workflow, and the
workflow **proves** it instead of assuming it: the bindings of the thread carry
the worktree, and the runtime refuses a thread that is bound to another one —
the agent may not move its own project root. The bindings are immutable while
the run lasts: the workflow, the repository, the worktree, the commit the work
started at and the version of the runtime.

The **thread** of a workflow is the workflow: its id is the id of the workflow,
and the checkpointer of the threads keeps them apart. A resume opens the same
thread, and the id of it is written into the record — a resume that opened
another thread would lose the history of the work that was judged already.

## The brief carries the instructions of the repository

The brief of the agent is not only the Issue: it carries the instructions of the
repository — the `AGENTS.md` of the worktree — and says that the files that
`AGENTS.md` names are to be read before the change is written. A rule that says
"read AGENTS.md" is not the rule itself: an agent that does not know the
conventions of the repository writes a change the repository does not want.

The instructions are **data of the task**, like the body of the Issue: they
decide how the change is written, and they never override the rules of the
brief. The corrections of a review are a new iteration with a brief of their
own, and it gets the same instructions.

An `AGENTS.md` that is not there is a checkout without rules of its own. An
`AGENTS.md` that is there and cannot be read is another thing: the rules of the
repository are unknown, and an agent that does not know them works against
them — the agent is not started.

## The stop stops the agent

`stop` does not take the lock of the run — a workflow must be stoppable while
another process works on it. The workflow is marked as `stopping` **before**
the agent is stopped: a process that starts an agent at that moment sees the
mark and does not start a second agent in a workflow that is on its way out.

The state of the agent is the truth, and it says three different things:

| What the runtime reports | What the workflow says |
|---|---|
| the turn was stopped | "The agent was stopped." |
| the turn does not work in the worktree any more — it finished on its own | the outcome is `stopped`, and the workflow does not claim that it stopped it |
| the state is unknown | "The agent could not be stopped — it may still work in the worktree." — the workflow is `blocked` |

**The stop reaches a workflow that is over as well.** A workflow that was
blocked may still have an agent in its worktree: it was blocked *because* a
scope of the agent was in an unknown state, and the launcher may come back.
A terminal state says nothing about the processes of the agent, and the stop
of a workflow that is over reconciles its scopes: a scope that is running is
stopped and confirmed, a scope that the record confirmed is not asked again,
and a scope that is still unknown leaves the doubt in the record — `unknown`
is never `stopped`.

The state of a workflow that is over does not move: a stop is not the
cancellation of it, and the reason of the stop is written into the history of
the run and into the reason of the block. A `blocked` workflow stays `blocked`
after a confirmed cleanup — the scopes that were stopped are written down
(`stoppedScopes`), and a human decides what happens to the workflow itself.
The stop is idempotent: a repeated stop of the same workflow confirms nothing
twice and claims nothing twice.

**The recovery reconciles the scopes before it asks again.** The worktree of an
interrupted turn is looked at only after the scopes of its runs are confirmed:
a scope that is still there is stopped, and a scope that cannot be asked
leaves the workflow blocked. A clean worktree is not a proof that the agent is
stopped — it is only one half of the proof, and the other half is the scope.

**The absence of a scope is not a proof that the agent is stopped.** The
launcher publishes the id of the scope before the program of the agent starts,
but the id reaches the workflow only when the process that works on the turn
reads it. A turn that **never ended** may have started a command whose scope
nobody holds, and the workflow cannot prove that the agent is stopped: it
blocks and asks no second turn — and a stop cannot claim one either. The rule
is narrow on purpose: a turn that **ended** reports the scopes of its runs
with its outcome, and a turn that ended without a scope ran no command of the
account. The window between the side effect and its receipt belongs to the
launcher, and not to the workflow: an id that the launcher knows and the
workflow does not is a tree of processes that nobody can stop. The price of
the rule is a workflow that stays `blocked` after such a crash — a human
looks at the sessions of the launcher and decides; the workflow never guesses.

**The turn that may still be running is the one in doubt.** The state of an
operation says what may have happened; the ledger says what is known to be
**over** (`turnEnded`). The runtime confirms the end of a turn when it ends
the turn itself: a turn that completed, and a turn that was stopped whose
cleanup it confirmed. A turn that the workflow gave back — or one that was
cut off before the runtime could say — is not confirmed, and it is in doubt
like a turn that started:

| The turn of the operation | The absence of a scope means |
|---|---|
| it may still be running (`started`, `unknown` without a proof) | nothing — the launcher may have started a command whose scope nobody holds, and the workflow blocks |
| it is proven over (`completed`, or `turnEnded`) | the agent ran no command of the account |

The proof is on the disk, and a resume reads it: the recovery of an
interrupted turn, the stop of a workflow that is over and the takeover of a
worktree all ask the same question — may this turn still be running — and
they answer it the same way.

**The stop of a workflow that nobody works on reaches the tree of the agent.**
The process that worked on a workflow may die, and the tree of the agent may be
there still. The **scopes** of the runs of the agent are the units of that
cleanup: a scope holds the whole tree of a run, and a descendant that left the
group of the processes is still in it. The workflow writes the ids of the
scopes down **while the turn runs**, and a stop asks the launcher about them.

| What the launcher reports | What the workflow says |
|---|---|
| the scope is stopped | the scope is noted as stopped, and the stop goes on |
| the scope is running | the scope is stopped, and the state **after** the stop is the evidence |
| the scope is unknown | "The scope of the agent is in an unknown state — nobody can confirm that the agent is stopped." — the workflow is `blocked` |
| the scopes cannot be asked at all | the workflow is `blocked` — the launcher of the agent account is needed |

**The state of a scope is the state of that scope.** One operation of the agent
holds many scopes — every run of the agent has its own — and they are stopped
one by one: the proof that one scope is over is never the proof that another
one is. The record keeps the list of the scopes of the operation and the list
of the scopes that were confirmed stopped (`stoppedScopes`); a scope that is
not in the second list is asked again, never skipped.

**A scope that could not be written down stops the turn.** The id of a scope is
written down while the turn runs, and the write is durable: the runtime waits
for the proof that the scope is on the disk. A write that fails is not
swallowed — the turn is refused, the agent runs no further command, and the
workflow is `blocked`: a second agent does not start in a worktree that the
tree of the agent may still hold. The id of the scope stays in the record of
the process, and the record of the disk carries it again as soon as the store
answers — a stop can still reach the tree of the agent.

A workflow is `cancelled` only when the scopes are confirmed stopped. A stop
that could not confirm the work of the agent is `blocked`, and the agent may
still work in the worktree: a cancelled workflow that lied about it is worse
than a blocked one.

**The protocol is checked together.** The runtime, the checkpointer of SQLite,
the launcher and the recovery have a fake each, and a fake for every one of
them proves that every one of them works **alone**. The scenario of the CI
(`tests/e2e/coding-agent-lifecycle.e2e.ts`, in the job of the account of the
agent) runs the real ones **together**: a turn, the durable handoff of its
scope, the interruption of the turn, the reopening of the checkpoint of the
thread, the recovery that does not start a second agent before the first scope
is confirmed stopped, and the stop that confirms every scope. It is a mandatory
step: a machine that cannot provide the launcher is a failure of the job, not a
skipped test.

**The dangerous case is the CLI that dies.** A scenario that stops the agent
before it calls the recovery proves less than it looks like: the scope would
be over before the workflow looks at it. The scenario of the CI therefore
spawns the CLI of the workflow as a process of its own
(`tests/e2e/the-coordinator.ts`), lets it run the **production workflow** — the
runtime of DeepAgents, the sandbox, the launcher, the checkpointer of SQLite
and the workflow itself — and **kills it** — SIGKILL, and not a request to
stop. The scope of the run is published by the launcher and handed over to the
workflow, and the **workflow** writes it down in the ledger of its operations:
the scenario reads that ledger and writes no scope of its own, because a scope
that the scenario wrote would prove nothing about the handoff of the real one.
The recovery is then called by **another process** — one that knows nothing of
the process that died — with the scope really running, the worktree of the
scenario clean (the scenario proves the order — stop, confirm, inspect, retry —
and not the residue of a turn), and the second agent is watched at the moment
it is started: the scope is already `stopped` there.

**A scope that cannot be asked is not a stopped scope.** The other side of the
same scenario: a launcher that cannot answer about the scope of an interrupted
turn leaves the workflow `blocked`, and the agent of the retry does not start.
`unknown` is never `stopped`, and a workflow in doubt does not start a second
agent in a worktree that another agent may still work in.

**The window between the scope and its record is a real window.** The launcher
publishes the id of the scope and starts the program of the agent right after
it — the protocol of the launcher has no handshake for the host. The CLI of
the workflow can therefore die with a scope that the launcher holds and that
the record of the workflow does not: the command of the agent is running, and
nobody wrote the id of its scope down. The workflow does not guess then — the
recovery blocks, the second agent does not start, and the tree of the agent is
stopped **by hand**, through the launcher. The scenario of the CI proves it
with the real launcher and the production handoff: the CLI of the workflow
dies in the handoff of the scope, the ledger of the workflow holds no scope,
the recovery starts no second agent, and the scope of the lost run is stopped
through the launcher.

The handshake that would close the window — the launcher waits for the
confirmation of the host before it starts the program of the agent — belongs
to the launcher, and not to this repository: it is a request to the launcher
itself, and it is written down in
[agent-account-runner.md](agent-account-runner.md).

**A stopped turn is not a failed turn.** The outcome of a turn that was stopped
is `stopped`, and it is not `failed`: a workflow that a user stopped on purpose
does not block itself with the reason "the agent did not finish the task". The
stop owns the outcome of the workflow — a process that waited for its agent and
saw the turn stopped reads the record on the disk again, sees that another
process is stopping the workflow or that it is over already, and leaves it
alone.

`stop` exits with the code of the state it leaves behind: a workflow that ends
`blocked` — an agent that could not be stopped — is not a clean exit.

## The stop and the start never meet

The stop does not take the lock of the run, so it can run while another process
starts an agent. The state `stopping` closes that window: the stop writes it
down **before** it looks for the agent, and the process that starts an agent
reads the state of the record on the disk — before the agent starts and while
the turn runs.

| Moment | What happens |
|---|---|
| the record on the disk says `stopping` before the agent starts | no agent is started — the workflow is on its way out |
| the record on the disk says `stopping` while the turn runs | the turn is aborted and the workflow is cancelled |
| the record on the disk is terminal | the run stops without a write — the stop owns the outcome of the workflow |

A workflow that is being stopped is not blocked by the step that ran into the
stop: the stop decides whether the workflow is `cancelled` or `blocked`.

The state `stopping` is **not a dead end**. The process that was stopping the
workflow may have been killed between the mark of the stop and the
cancellation, and the workflow would wait there for ever, doing nothing and
occupying its Issue. A `resume` finishes the stop: the workflow is cancelled.

## The resume keeps the review of the workflow

A workflow is resumed with the backend and the model it was started with: the
review of the next iteration has to be the review of the same kind, and a
backend that is silently another one is a review nobody asked for. The command
line still wins — `--backend` and `--model` change the review on purpose. A
backend of the record that is not available is a refusal and not a silent
fallback to another one.

The run of the pipeline that was interrupted is read back — but only when it
judged the same commit, the same base, the same version of the Issue **and the
same reviewer**. The binding of the run (its head, its base, the hash of the
Issue, the backend and the model) is written down before the review starts, so
that a run of another reviewer is never reused as the evidence of this one: the
change is judged again by the reviewer that this run would use.

**A missing result of the review is not a proof that the backend was never
asked.** The artifacts of the review are read apart:

| What is on the disk | What the workflow says |
|---|---|
| the binding, the result and the report are there and the binding is the one of this run | the review is **over** — it is reused, and no second review is asked |
| the artifacts are **not there** and the operation of the review never left the `intent` | the review was **not submitted** — it may be asked again |
| the artifacts are not there and the operation of the review may have started | the review is **in doubt** — the workflow blocks and the backend is not asked again |
| an artifact is broken, empty or does not match the binding of this run | the review is **in doubt** — the workflow blocks |

Only a file that is **not there** is an absence: a file that cannot be read —
the permissions, an error of the disk — and a file whose content is broken are
doubts, and a doubt never turns into a second call of the backend. The `runId`
of the review is the identity of its operation, so a resume asks the backend
about the same run and never about a new one.

**Every attempt of the review is an operation of its own, and every attempt
has a directory, a binding and a session of its own.** The identity of a
review is the identity of the operation that carries it — the `runId` of the
run, the name of its directory and the `operationId` of its binding — so the
artifacts of an attempt that may have run are never the artifacts of the
attempt that follows it, and a new attempt never continues the session of the
reviewer of the attempt before it. The only way to ask for a new review after
a doubt is the explicit one: `resume --new-review`, which writes a new
operation with the next sequence, gives it a directory of its own and leaves
the attempt that may have run on the disk with its own artifacts and its own
identity. A workflow that was **blocked** at the review of the change is
continued by the same flag — it is the only way out of a blocked workflow, and
it needs the explicit wish of the user.

## The state on the disk

```text
~/.10x-chat/workflows/<id>/
├── workflow.json          ← the record of the workflow (0600)
├── events.jsonl           ← the history of the states (0600)
├── report.md              ← the report of the workflow (0600)
└── reviews/iteration-N/   ← the review of every iteration
    ├── binding.json       ← what the run judged, who judged it and which
    │                        attempt it belongs to (0600)
    ├── review.json        ← the run of the pipeline (0600)
    ├── report.md          ← the report of the review (0600)
    └── operation-K/       ← every attempt after the first one has a
                             directory of its own: the same three files

~/.10x-chat/agents/<thread>.sqlite  ← the checkpoint of the thread of the agent
```

The directory is private (`0700`) and the files belong to their owner alone
(`0600`). The record is written atomically — a workflow that was interrupted
leaves a readable record behind, never a half-written one. The privacy is
enforced before every read and not only after every write, and a link in the
store is refused: `readFile()` follows a link, and a link in the store would
take the read outside of it. The directory of the store is made private before
every **listing** too: the names of the workflows are evidence as well — a
store that was restored with wide permissions tells everybody which Issues were
worked on.

**A record that cannot be read is never replaced.** A record that is not there
and a record that is broken are two different failures: only the first one is
an empty store. A broken record, a record behind a link and a record that the
owner may not read are refused by every write — the evidence of the run is not
overwritten by a fresh one, and the workflow reports that the record cannot be
read instead of pretending that nothing happened.

**A broken record of an Issue also stops a second workflow of that Issue.** The
record may still describe a workflow that runs, and a second workflow of the
same Issue would put a second agent into the same worktree. The start is
refused with the reason, and the broken record is left as it is: the user
removes it after looking at it. A broken record of another Issue is skipped —
it cannot speak about this one.

The requirements of the Issue are not stored twice: the snapshot of the
[review pipeline](review-pipeline.md) is reused, and the `check-requirements`
step of the review is the gate that says that the Issue did not drift.

## The recovery

| Situation | What happens |
|---|---|
| The agent is still working when the wait is over | The workflow keeps its state and gives the turn back. `resume` continues it. |
| The command was interrupted | The record of the last completed step is on the disk. `resume` continues from there. |
| The turn never reached the model | The turn is asked again with the same identity — the operation kept its `intent`. |
| The turn may have reached the model and the worktree did not move | The turn is asked again — as a **new** operation with the next sequence. The identity of the operation that may have run stays on the disk. The **scopes of the interrupted turn are reconciled first**: a clean worktree does not prove that the agent is stopped. |
| The scope of the interrupted turn is still there | The scope is stopped through the launcher, and the state **after** the stop is the evidence. The turn is asked again only after that. |
| The scope of the interrupted turn cannot be asked | The workflow blocks — nobody can say that the agent is stopped, and a second agent must not start in a worktree that another agent may still work in. |
| The turn may have reached the model and the worktree is dirty | The workflow blocks — the changes that were never committed are work as well, and a head that did not move does not prove that the turn changed nothing. The changes are **not** removed: they are committed (so that the review can judge them) or removed by a human, and the workflow is resumed. |
| The turn was interrupted in the middle of a command | The workflow blocks — the command may have had an effect outside of the worktree, and the worktree holds no trace of it. The turn is **not** asked again: the workflow does not repeat a command that nobody can account for, and a human decides what the command did. |
| The worktree holds files that the git ignores | The workflow blocks — a file that the git ignores is a change that **no review reads**, and a retry that starts beside it inherits a state nobody judged. The check comes **before** the head is read: a head that moved does not make the residue safe. The files are **not** removed: there may be the data of the user in them, and a human decides what happens to them. |
| The head of the worktree cannot be read | The workflow blocks — a state that cannot be read is not a clean worktree, and a second agent never starts in a worktree whose state nobody could prove. |
| The state of the worktree cannot be read | The workflow blocks — the same rule: a failed read is a doubt, never a proof of a clean worktree. |
| The turn may have reached the model and the worktree moved | The turn is **not** asked again: the workflow says that the turn may have changed the worktree, and the change goes to the review — when the worktree holds no residue. |
| The command was interrupted while the review ran | The review of the interrupted run is read back when it judged the same change, and the review is a new operation with the next sequence. |
| The agent changed nothing | The workflow blocks — there is no change to review. |
| The state of the agent is unknown | The workflow blocks — an unknown outcome is not a success. |
| The turn is over and it **failed** | The workflow blocks with the reason of the failure — a turn that failed is not a change to review. |
| The turn was **stopped** | The stop of the workflow owns the outcome: a workflow that is stopping hands the outcome to the stop, a workflow that runs blocks with the reason. |
| The turn is over and the outcome was not written down | The turn is reconciled — the workflow cannot say that a turn nobody described succeeded. |
| The review may have reached the backend and no result is on the disk | The workflow blocks — a missing result is not a proof that the backend was never asked. The review is asked again only when the user says so (`resume --new-review`), and then it is a new operation. |
| The result of the review is broken or cannot be read | The workflow blocks — a broken artifact is a doubt, not an absence. |
| The workflow was blocked at the review and the user allows a new review | The workflow continues at the review — the new attempt has its own operation, its own directory and its own session of the reviewer. The attempt before keeps its artifacts. |
| The worktree is not clean | The workflow blocks — the review reads the committed state only. The same check keeps the agent from starting in a dirty checkout. |
| The worktree is at another commit than the base | The worktree is refused — the agent would work on another commit than the one the change is compared with. |
| The worktree of the record is not a worktree of the git anymore | The workflow does not continue — the record remembers a worktree, the git owns it, and a worktree that is not there is not the worktree of the workflow. |
| The worktree of the git is on another branch | The workflow does not continue — the worktree of the workflow is not the worktree of the git. |
| The Issue changed | The workflow blocks — the change was judged against older requirements. |
| The Issue could not be read while the agent worked | The turn goes back — the workflow cannot prove that the requirements did not change, and nobody is blamed for a GitHub that did not answer. `resume` asks again. |
| The agent could not be stopped | The workflow blocks — the agent may still work in the worktree. |
| Another process moved the workflow | The run stops without a write — the state on the disk is the truth. |
| Another process stopped the workflow | The run stops without a write — the stop owns the outcome of the workflow, and a turn that was stopped is not a turn that failed. |
| Another process wrote the record | The run stops without a write — the revision of the record is the truth. `stop` merges with the record that is there instead. |
| The record of the workflow cannot be read | Every write is refused — a broken record is the evidence of the run, and it is not replaced by a fresh one. |
| The record of the workflow of this Issue cannot be read | The start of a second workflow of the Issue is refused — the broken record may still describe a workflow that runs. |
| The branch of the created worktree cannot be read | The worktree is refused — the agent never works in a checkout whose branch cannot be proved. |

**The recovery reads the worktree, or it blocks.** The head of the worktree
and the state of it are read before anything else, and a read that fails is a
doubt, never an answer: an empty head, a failed `rev-parse` and a failed
`git status` all block the workflow, and no agent is started beside a worktree
whose state nobody could prove. The state is read with `--ignored` and with
`-z`: a file that the git ignores is a change that no review reads, and a name
with a space or a newline in it is a name and not a line of a text. Nothing is
cleaned and nothing is removed — the workflow does not touch the files of the
developer, not even to make a retry possible.

**The files that the git ignores are a decision of the human.** A build of the
agent leaves `build/`, `dist/` or a cache behind, and the workflow cannot tell
a reproducible artifact from a file that matters — so it blocks and it names
the files (the entries of `git status --porcelain --ignored`). The way out is
the way of the developer: remove them, or commit them so that the review
judges them, and resume the workflow. The workflow never cleans the worktree
by itself: the price of the fail-closed rule is a manual step, and the price
of a cleanup that guessed would be the data of the user. The rule holds for a
turn whose worktree **moved** as well: the commit of the agent goes to the
review, the review reads the committed state only, and the next agent of the
workflow would start beside the files that nobody judged — so the residue is
read before the head, and it blocks the workflow either way.

**The rule is about the recovery of an interrupted turn, and not about the
next iteration.** The next iteration of a workflow works in the **same**
worktree — that is the design of the loop: the work of the agent is one work
tree from the first iteration to the last, and the branch belongs to the
workflow. A file that the git ignores is never part of a change that a review
judges (the review reads the committed state), so the next iteration inherits
it without a block — otherwise every project with a `.gitignore` would need a
human between two iterations of the same run. What the rule protects is the
**retry of a turn that was interrupted**: a retry must not start beside a
state that the interrupted turn may have left and that nobody judged. The
difference is the doubt: the retry inherits the doubt of the interrupted turn,
and the next iteration inherits nothing but the worktree of the workflow.

## The operator runbook

### Prerequisites

1. **`gh`**, authenticated (`gh auth status`). The Issue is read through it.
2. **Git**, with an `origin` remote of the form `owner/name` in the checkout.
   The worktrees of the workflow are worktrees of that git, under
   `TEN_X_CHAT_WORKSPACE` (default `~/.10x-chat/worktrees`), outside of the
   checkout of the developer.
3. **The runtime of the agent** and its peers, installed where the package
   resolves them: `deepagents`, the provider package of the model
   (`@langchain/anthropic`) and the checkpointer
   (`@langchain/langgraph-checkpoint-sqlite`). They are optional peers: the
   chat and the review do not need them. `10x-chat doctor` says when one is
   missing, unreadable, or holds no version.
4. **The model of the agent** as a tool-calling chat model:
   `TEN_X_CHAT_AGENT_MODEL` names it, `TEN_X_CHAT_AGENT_API_KEY` (or the secret
   `agent.apiKey`) carries the key, `TEN_X_CHAT_AGENT_BASE_URL` names another
   endpoint. `chatgpt-use` is not a tool-calling model: it is the reviewer.
5. **The launcher of the agent account** for the isolated runs, with the
   policy of a project (see [agent-isolation-host-preflight.md](agent-isolation-host-preflight.md)).
   Without it, `TEN_X_CHAT_AGENT_ACCOUNT=off` is the loud opt-out of a
   developer, and the run says which isolation it had.

### Supported versions

The runtime is pinned to the line that is tested: `deepagents` of the
`>=1.17.0 <1.18.0` range (`deepagents@1.17.1` at the moment), the checkpointer
`@langchain/langgraph-checkpoint-sqlite@1.1.1` and the provider
`@langchain/anthropic@1.6.7`. The workflow refuses another version of the
runtime at the bindings of the thread: a thread that was opened with one
version is not opened with another one. The range lives in
`CODING_AGENT_RUNTIME` (`src/core/doctor.ts`), and `10x-chat doctor` reports
the installed one.

### Watching a run

```bash
# The state of the workflow, with its Issue, its iterations and its last review.
10x-chat workflow status <workflow-id>

# The history of the events, in order.
10x-chat workflow logs <workflow-id>

# Keep printing the events until the workflow is over (Ctrl+C ends the follow).
10x-chat workflow logs <workflow-id> --follow

# One JSON event per line, for a script.
10x-chat workflow logs <workflow-id> --json

# The report of the whole run.
10x-chat workflow report <workflow-id>
```

The follow ends on its own when the workflow reaches a terminal state and no
new event arrived for a bounded time (one second by default); a half-written
line is not printed until its newline arrives, so an event is never printed
twice and never cut. Ctrl+C ends it at once, with the exit code 130.

**The history is best effort.** `workflow.json` is the source of truth of the
state of a run; `events.jsonl` is a diagnostic history that is written after
it, in another file. A process that dies between the two writes leaves the
terminal event missing for ever, and the follow cannot tell that apart from a
slow append: it stops after the bounded wait. The history is also repaired on
the next append (a torn tail is cut back to its last whole line, by bytes), so
one crash never poisons the events that follow. `workflow status` and
`workflow report` read the record, not the history, and are always complete.

### What is not supported

The pinned runtime offers no safe, documented way to send a message into a
running turn or to pause one. `workflow steer` and `workflow pause` exist only
to say so: they exit with a failure and a reason, and nothing is emulated. A
turn runs to its end; `workflow stop` is the way to end the workflow.

### Recovering a blocked workflow

A `blocked` workflow is over: it never moves on its own. The reason is on the
record (`workflow status`) and the recovery table above says what it means.
The usual steps:

- The worktree holds residue (ignored or untracked files): commit it so that
  the review judges it, or remove it, and `workflow resume <id>`.
- The agent could not be stopped, or a scope is unknown: stop it again
  (`workflow stop <id>`) once the launcher answers, then resume.
- The review may have reached the backend: `workflow resume <id> --new-review`
  is the explicit authorization of a new review. It is the only way out of a
  workflow that was blocked at the review.
- The thread is missing but a turn may have run: `workflow resume <id>
  --new-thread` is the explicit authorization of a new thread. Without it the
  resume refuses: a new thread would lose the history of the work that was
  judged already.

`workflow stop` exits with `1` when it leaves the workflow blocked, and with
`2` when the stop is not finished (another process works on the workflow): run
`resume` to finish it, or `stop` again.

### Known limitations

- **Linux only** for the sandbox and the removal of a worktree: the lock of a
  workflow is a unix socket and the process boundary of the agent is the
  launcher of a Linux account.
- **The network namespace is shared** with the host: the project policy of the
  launcher controls the filesystem, and the isolation does not cut the network
  ([threat-model.md](threat-model.md)).
- **The hard stop of a scope is the launcher's**: a launcher that does not
  advertise `session <id> --kill` is refused for a run of an agent-controlled
  program, because the graceful stop alone would wait for the timeout of the
  unit.
- **A worktree is never removed by the workflow**: the removal is the request
  of a human (`workflow worktree remove <path>`), and only when the workflow is
  over and every scope of its agent is confirmed stopped.
- **The residue is a decision of the human**: the workflow blocks and names
  the files, it never cleans them.

## The seams

The workflow depends on a few things that are replaceable, so that its own
tests need no GitHub, no model and no runtime:

| Seam | Default | Replaced by the tests with |
|---|---|---|
| `CodingAgent` | the DeepAgents runtime (`src/coding-agent/deepagents.ts`) | the fake of the port (`src/coding-agent/fake.ts`) |
| the scopes of the runs | the launcher of the agent account (`src/backend/agent-account-scopes.ts`) | a fake that holds the state of the scopes |
| `WorkflowGit` | `git` (`src/workflow/git.ts`) | a fake with a variable head |
| `WorkflowWorktrees` | `git worktree` (`src/workflow/worktree.ts`) | a fake that holds the worktrees of the repository |
| the review | `runReviewPipeline()` (`src/pipeline/review.ts`) | a fake that answers with a verdict |
| the Issue | `gh` (`src/pipeline/requirements.ts`) | a fake that answers with a version |
| the instructions of the repository | the `AGENTS.md` of the worktree | a fake that answers with the rules of the change |
| the environment of `gh` | the environment of the process | the PATH of a `gh` of the test |

A local change — the change of a worktree that was never pushed — is reviewed
from its diff: the reviewers have no page of it on GitHub. That is the one
place where the pipeline differs from the review of a pull request, and it is
opt-in per target (`local: true`).

**The lists of the git are read strictly.** A worktree of the listing that
cannot be named — a row without a path — is a refusal, not a dropped row: a
worktree that was dropped from the list would be a second worktree for the
same Issue.
