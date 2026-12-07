# The external CLIs of 10x-chat

10x-chat does not speak to ChatGPT or to NotebookLM over an API. It drives
three external command line programs, and every one of them is a dependency
with its own version, its own contract and its own upgrade.

This document is the inventory of those dependencies: which versions were
tested, what each CLI can actually do, how a new version is checked before it
is supported, and what became of every consumer of the old browser runtime.

Read the source, not this document, when the two disagree — the code is the
truth.

## The dependencies

| CLI | What 10x-chat uses it for | Tested | Supported range |
| --- | --- | --- | --- |
| `chatgpt-use` | the ChatGPT backend: ask, resume, cancel | 0.1.0 | `>=0.1.0 <0.2.0` |
| `chrome-use` | the browser `chatgpt-use` drives; the login state | 1.5.296 | `>=1.5.0 <1.6.0` |
| `notebooklm` | the knowledge provider: notebooks, sources, questions | 0.8.6 | `>=0.8.0 <0.9.0` |

The ranges live in `TESTED_VERSIONS` in `src/core/doctor.ts` — the doctor
reads the same table, so the document and the code cannot drift apart.

The **runtime of a coding agent** (`deepagents`) is a **package** and not a CLI:
nothing of it is on a command line, and the doctor reads the version out of its
manifest instead of running it — the runtime is heavy and a diagnostic must not
load it. The version that was tested is `1.17.1` and the range is
`>=1.17.0 <1.18.0` (`CODING_AGENT_RUNTIME` in `src/core/doctor.ts`). It is a
devDependency and it is loaded on demand: the CLI of a chat must not carry the
langchain stack. See [docs/coding-agent.md](coding-agent.md).

The **toolchain of the repository** — node, bun and uv — is pinned in `.mise.toml`
and installed with one command (`mise install`). The CI installs it from the same
file, so the developer and the checks run the same versions.

The upper bound is the **next minor line**: a new minor line may change the
contract of the CLI, so it is checked by hand before it is supported. A patch
release inside the range is expected to be compatible; the doctor only looks
at the version, it never looks at the behaviour.

`10x-chat doctor` reports the state of all three in one run: it checks the
executable, the version, the flags 10x-chat uses and the login — and it asks
no model, changes no notebook and touches no page.

```bash
10x-chat doctor
```

## Where the CLIs run

`chatgpt-use` and `notebooklm` are **agent-controlled** programs: their
arguments come from a model. They run under the **account of the agent**, never
as the developer — the launcher of the account starts them and hands back their
exit status. A launcher that is not there is a failure of the run, not a silent
run as the developer; `TEN_X_CHAT_AGENT_ACCOUNT=off` is the explicit opt-out of
a developer who runs the CLI outside of the isolation.

Two consequences for the installation:

- the CLIs must live in a **toolchain the account can read** — a private
  directory of the developer (`~/.local`, mode `0700`) is invisible to it;
- the login of the CLI lives under the HOME of the account (`/home/agent`),
  not under the one of the developer: `chatgpt-use init` has to be run there.

The CLI of the backend is resolved in the **shared toolchain** of the host —
`/usr/local/bin`, `/usr/bin`, `/bin`, in that order — and never in the `PATH` of
the developer: the account runs it, and the `PATH` of the developer is a `PATH`
the developer may write. The doctor checks the ownership of that file with the
same rule as the launcher (`chatgpt-use:toolchain`): a regular file, owned by
root or by the developer, and no directory of its path writable by the group or
by others. A CLI that anybody may replace is a CLI of the developer, not of the
account. The directories of the toolchain may be named by the environment
(`TEN_X_CHAT_TOOLCHAIN_DIRS`, colon-separated); the named directories replace
the default toolchain.

The doctor and the login are **split** by the account: the version, the flags and
the token of `chatgpt-use` and the login of `notebooklm` are asked **under the
account**, because that state lives in the home of the account — while
`chrome-use` and the connection to Chrome stay with the developer: the browser
is the one of the developer.

Those fixed commands — the version of a CLI, the help of a flag, the token, the
setup of the login, the cancel of a request of ours — compose **no model**: their
arguments are ours. They therefore run under the account of the agent **without
the policy of a project**: they need no directory of the developer and no
approved worktree, and the launcher is told nothing about a project. The
programs of a model keep the fail-closed default, where the policy of the
project of the request is mandatory. See
[docs/agent-account-runner.md](agent-account-runner.md).

The launcher of the account publishes **no version**: there is nothing to
compare a number against, so its contract is **what it does** — and it is
**measured**, not declared. `10x-chat doctor` asks the launcher alone (no
program under the account takes part in it) and names what it found: whether the
launcher is installed, trusted, runnable, whether the account is really
enforced (the uid of a trivial run, compared with the identity the launcher
names itself — root and the uid of the developer are ruled out) and whether the
invariants of the isolation hold. The doctor never reports `ok` for a
guarantee it could not verify: a verdict that timed out, was cancelled or was
cut off is a check that could not be made, not a check that passed. The
**minimum** that 10x-chat needs is that the launcher is there, trusted and
enforces the account: the handover `agent-account run -- <program> <args...>`
must run the program as the account.

The **policy of the project** is a second guarantee and a second check of the
doctor (`agent-account:project`): the manifest of the project is applied by the
launcher, and the capability of `--project` is confirmed by a **real run** of
it — never by its help text. A manifest that is there and cannot be applied is
`unavailable`, not "no project", and the policy of the project is required by
default: a run whose project policy is not in force is refused.

The launcher is resolved from an **absolute path** — `TEN_X_CHAT_AGENT_ACCOUNT_BIN`,
then `/usr/local/bin/agent-account`, then `/usr/bin/agent-account` — and never
from the `PATH` of the project: a shim of a repository would otherwise replace
the boundary itself. The path must pass a trust check (root or the developer
owns it, neither it nor a directory of its path is writable by the group or by
others).

The launcher of the account is a **security boundary**, and the version it is
checked against is **pinned** in the CI: the job fetches the audited commit
`be286f923372c1dbd47d6ea4b03c47abf48a92b2` of
[agent-isolation](https://github.com/gazon1/agent-isolation) — the commit of the pull
request [#78](https://github.com/gazon1/agent-isolation/pull/78) that carries the
**hard stop of a scope** on top of the session API of
[#69](https://github.com/gazon1/agent-isolation/pull/69) — **by its own name**,
asserts that the tree it checked out is that commit, and installs **that** tree
with root rights. A floating `main` would be
a boundary that changes under the job: two runs of a pull request would check two
different isolations, and nobody could say what was checked. The commit does not
move; the head of the pull request does, and it is not what the job installs.

The **session API** of the launcher is the handle of the lifecycle of a run:

```
agent-account run --project DIR -- PROGRAM [ARGS...]
agent-account: session: <id>        ← published on stderr, before the program starts
agent-account session <id>           → running | stopped | unknown
agent-account session <id> --stop    → the state AFTER the graceful stop
agent-account session <id> --kill    → the state AFTER the hard stop
```

The scope of the session holds the whole tree of the invocation, so the stop of a
run reaches a descendant that left the group of the processes — the group does not
reach it. The state after the stop is verified, and `unknown` is never a confirmed
cleanup. Whether the launcher answers the API is **measured** (`sessionApi` in the
probe and in the doctor), never assumed.

The absence of the API is therefore a **refusal**, not a fallback: an agent-controlled
run (the programs of a model) on a machine whose launcher has no session API is
**refused before it starts**, because the lifecycle of the run could not be bound to a
concrete session and the group of the processes is not an equivalent handle — a
descendant that called `setsid()` outlives it. The group is available as an **explicit
development mode** (`TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE=group`): it is loud, it is
reported in the result (`lifecycleLevel: 'group'`), and it is a **different axis** from
the isolation (`uid-only` is the isolation, the lifecycle is the handle) — the two are
never mixed. The fixed commands of the operator (the maintenance mode) are the one
exemption: they run under the account without a session and are warned about.

The id of the session is a **protocol obligation** of the launcher: a run that
succeeded and received no valid id is a **protocol violation** — the adapter refuses to
continue and never falls back to the group. A run that **failed** keeps its failure: a
program that could not be started never reaches the scope, and the launcher publishes
no id for it ("a launch that never reached the scope leaves it none").

The stop of a scope is **graceful**: systemd stops a unit by signalling it and by
waiting for the unit's own timeout (`DefaultTimeoutStopUSec`) before the kernel
kills what is left, and the launcher has no verb that shortens the window. The
escalation of 10x-chat kills the **group** of the invocation through the account
(`agent-account run -- /bin/kill -KILL -<pgid>`), and **only** the group: it reaches
the program of the agent (the group of the invocation holds the whole chain of the
launch — measured: `systemd-run --user --scope` keeps the process group of its caller,
and bubblewrap only calls `setsid()` behind `--new-session`, which the launcher does
not ask for), but it does **not** reach a descendant that left the group. 10x-chat
therefore claims no more than it does: the SIGKILL is the hard stop of the **group**,
and the **hard stop of a scope is the launcher's business**. A scope that is still
`running` or `unknown` after the stop is reported as an **unconfirmed cleanup**
(`cleanupError` and `orphaned`), never as a success. The **scope is the evidence of
the cleanup**: a scope that is `stopped` holds no tree of the run, so the cleanup is
confirmed whatever the kill of the group answered — the group holds the launcher of the
run itself, a process of the developer, which the account may not signal, so the
`/bin/kill` answers 1 even when the tree went down. The two diagnostics of the launcher
— the id of the session among them — are published on the **stderr** of the run, so the
stderr of the program is in that stream and not the whole of it.

The **probe of the launcher** asks the kernel about a grant with `test -w`, and the
image of the CI runner answers with the Rust coreutils (`coreutils-from-uutils`):
its `test` weighs the **mode bits** of the path against the caller and never looks
at the POSIX ACLs, so it says "no" for a grant the kernel really grants. The GNU
`test` is the reference of that probe — it asks the kernel (`faccessat` with
`AT_EACCESS`, so an ACL counts) — and the job installs it into `/usr/local/bin`,
the first directory of the PATH of the probe. The package is **downloaded, not
installed**: the image keeps the Rust `test` for everything else, and only the
probe of the launcher sees the GNU one. The launcher is not changed by this, and
the defect is upstream's: a verdict that depends on the implementation of `test`
is a verdict about the image of the runner, not about the isolation.

The **sudo of the image** is the second fact of the machine that the job has to fix.
The image of the runner answers `sudo` with **sudo-rs** (the Rust reimplementation),
and the refusal of the agent has a shape of its own (`sudo: Sorry, user agent may not
run sudo on <host>.`) that the boundary check of the launcher does not recognise: it
reads the shapes of the GNU sudo. The launcher asks for its inner probe by the path
(`/usr/bin/sudo`), so the job installs the GNU sudo of the archive and makes it the
one that answers (`update-alternatives --set sudo /usr/bin/sudo.ws`) — a wrapper in
another directory would never be asked. The launcher is not changed by this, and the
defect stays upstream's: a refusal of a shape the launcher does not know is a
refusal, but the reason it names ("an unrecognised reason") is not the reason.

The **shared pool** is the fourth fact of the machine, and the launcher refuses a host
that has one and no `heavy` the agent can run: the budget would count nothing, so
every run is refused (the exit code 2). The tool is
[heavy](https://github.com/mokevnin/heavy) — the version upstream measured (`v0.1.2`) —
and the job installs it from its **pinned release** into `/usr/local/bin`, the shared
toolchain the agent may execute, with the checksum of the archive verified against
the checksum of that release. A shim of mise is not a binary the agent can run: the
launcher skips the shims by name, because a shim needs the environment of the
developer and the run drops it on purpose.
The contract of the boundary is in
[docs/agent-account-runner.md](agent-account-runner.md).

### What the launcher owes us (upstream)

Three things the launcher does not offer yet, and 10x-chat does not work around.

1. **A versioned machine protocol.** The answers of the launcher are human-readable
   text: the id of the session arrives on the **stderr** of the run (the first line
   of the shape `agent-account: session: <id>`), the identity of the account is read
   by a regex, and the reasons of a refusal are the `FAIL` lines of the launcher. A
   shared stderr is a channel of a program, not a channel of a protocol: the id of
   the session and the output of the program are interleaved on it, and a program of
   the agent may write a line of that shape itself. The contract we ask for is a
   **versioned machine protocol** — JSON with explicit fields and **stable error
   codes**, on a channel of its own (a separate pipe, not the stderr of the
   program) — so that the id of the session is a value and not a parsed line. This is
   an **upstream** contract: 10x-chat does not build a protocol on top of a
   human-readable one, and the regexes it reads today are **not** improved in this
   repository — a better parser of a worse contract is not a fix.

   **Until that protocol exists**, the contract 10x-chat reads is the contract of
   the **pinned commit** of [agent-isolation](https://github.com/gazon1/agent-isolation)
   (see the pin above): the CI job installs that commit by its own name and
   asserts the tree it checked out is that commit, so the text protocol does not
   move under the run. The interim limit is documented and measured: the **first**
   line of the shape `agent-account: session: <id>` is taken (a line that the
   program of the agent writes later is never taken), and the launcher that
   publishes no id on a run that **succeeded** is a **protocol violation** that
   fails the run.

   The **naive forging of the id does not apply**: the launcher publishes the id
   **before** the program of the agent starts, and the first line of that shape is
   the one of the launcher. What is left is the protocol itself — text without a
   version, without stable error codes and without a control channel of its own —
   and that is upstream's to fix. 10x-chat does not add a second parser on top of
   it: a better parser of a worse contract is not a fix.
2. **A hard stop of the scope.** The launcher stops a scope as a unit
   (`systemctl --user stop`), and systemd waits for the timeout of the unit before
   the kernel kills what is left (`DefaultTimeoutStopUSec`: 45 s on the machine of
   the developer, 90 s by default). A descendant that ignores the SIGTERM keeps the
   run pending for that whole window, and the escalation of 10x-chat — the SIGKILL
   of the **group** — does not reach it. The launcher should be able to say "kill it
   now" as well as "stop it": a verb that ends the scope without the window of the
   unit. A launcher **without** that verb leaves the limit: a scope that is still
   `running` or `unknown` after the stop is an **unconfirmed cleanup** that 10x-chat
   reports (`cleanupError` and `orphaned`) instead of hiding.

   The contract we ask for is one more verb of the same family:

   ```
   agent-account session <id> --stop    → the state AFTER the graceful stop
   agent-account session <id> --kill    → the state AFTER the hard stop
   agent-account session <id>           → running | stopped | unknown
   ```

   The hard stop is the `systemctl --user kill --signal=SIGKILL --kill-whom=all`
   of the scope `agent-session-<id>.scope` of the **user manager of the account**
   — the developer may not signal it, so the launcher is the one that can. The
   launcher has to **verify the state afterwards** and answer `stopped` only when
   the scope is really gone. The verb answers one word (`running` / `stopped` /
   `unknown`) with the exit code 3 when the state is `unknown` or when the stop did
   not reach `stopped`.

   **The verb is DELIVERED**: the upstream pull request
   [#78](https://github.com/gazon1/agent-isolation/pull/78) — *Give the session a
   hard stop that kills the whole scope at once* — is merged, and the commit the
   CI job pins is its commit (`be286f923372c1dbd47d6ea4b03c47abf48a92b2`). The
   contract it implements is the one asked for above: SIGKILL to **every** process
   the scope holds, in one operation, through the cgroup — so a descendant that
   made a POSIX session of its own (`setsid`) and ignores the SIGTERM dies with
   it, and nothing outside that scope is touched. The success is decided the way
   `--stop` decides it: **only by the state AFTER the operation**, read
   independently — `running` or `unknown` after a kill is a failure (exit 3),
   never a success. The scope is asked BEFORE the kill, so a scope that holds
   nothing is not signalled at all — that is what makes a repeated kill safe. The
   whole operation is **bounded**: the kill itself gets 5 s to be answered and the
   state after it what is left of the 2 s settling wait, and the bound is given to
   the command INSIDE the transition into the agent — the process that answers it
   runs as the agent, and the developer cannot signal it. A question that ran out
   of time was NOT answered, so it is never a state and never a cleanup.

   **The client half of the verb is in place**: 10x-chat asks for it as soon as
   the launcher advertises it — the help of the verb is the contract
   (`hardStopIn()`), never a declaration — and the escalation of the SIGKILL
   carries it: the launcher kills the scope, the whole tree of the run goes with
   it, and the state AFTER the kill is the evidence. A launcher that does not
   advertise the verb is asked nothing it cannot answer, and the escalation falls
   back to the group of the processes — which reaches no descendant that left it.

   The **help probe is a syntax pre-check, not a proof of the guarantee**: it
   proves that the verb is **advertised**, and not that the command really ends the
   whole scope. The launcher should publish a **versioned contract of its
   capabilities** (a version and the list of the verbs it offers) so that the
   client does not have to read a help text to know what it may ask for. Until it
   does, the guarantee is proven by the **integration test** of the e2e (the
   scenario that asserts the strong property), and the launcher of the CI job is the
   pinned commit that is audited there. The job now **FAILS** when the launcher of
   the pin does not offer the verb: the strong e2e is mandatory there, so a job
   that quietly measured the limit instead of the guarantee would report a
   boundary it never checked.

   **This is an accepted security limitation of 10x-chat, not a closed item:**
   with the pinned commit, until the verb exists, a descendant that left the group
   of the processes and ignores the SIGTERM may outlive the timeout of the run by
   the timeout of the unit. The run reports it — the scope is not `stopped`, the
   cleanup carries `cleanupError` and `orphaned` — but the process is still there.
   10x-chat does not write a cgroup supervisor of its own to hide the gap, and
   the guarantee of the lifecycle of a run is **not counted as met** with that
   launcher.
3. **The cancel of a launch that has not reached a scope.** The launcher
   publishes the id of its scope **before** it starts the program of the agent,
   so there is a window in which a run is **launching** and not yet bound to a
   scope: the id is not published, there is no scope to name, and the stop of
   the run has no handle through the session API. 10x-chat stops the launcher
   itself in that window (the launcher is a **host-side** program of the
   developer, and the developer may signal it), waits a **bounded** moment for
   an id that may arrive late, and then reports the truth: a launch that never
   reached a scope leaves a cleanup that is **not confirmed** (`cleanupError`
   and `orphaned`) — a scope the launcher may have created and never named
   cannot be confirmed, and cannot be stopped by name.

   The contract we ask for is a verb of the same family, for the launch itself:

   ```
   agent-account run -- <argv>          → publishes the id, then hands over
   agent-account session <id> --stop    → the state AFTER the graceful stop
   ```

   and, for the case of a launch that has not published an id: a way to
   **cancel the launch and say what it left behind** — the launcher knows
   whether it created a scope before it hung, and 10x-chat does not. The answer
   has to be a state, not a silence: `no scope was created` (a confirmed
   cleanup) or `scope <id>` (a scope that can be named and stopped) or
   `unknown` (never a confirmed cleanup).

   Until that verb exists, the window is handled on the host side and the limit
   is reported: the timeout and the cancellation of a run always **end** the
   run, and the run says plainly that the cleanup of a launch that never
   reached a scope is not confirmed.
## What each CLI can actually do

The inventory was taken from the CLIs themselves, not from their documentation.
Every line below was checked on the machine of the migration.

### `chatgpt-use`

| Capability | How | Notes |
| --- | --- | --- |
| ask a question | `ask --json --request-id <id> --busy fail --session <name> -- <prompt>` | one JSON envelope on stdout, one exit code that matches it |
| attach file context | `ask --file <path>` | the contents are prepended as context |
| attach images | `ask --image <path>` | png, jpg, jpeg, gif, webp; plain ask mode only |
| pick a model | `ask --model <name>` | |
| file the chat under a Project | `ask --project <name>` | the name is resolved to an id by the CLI |
| answer with a schema | `ask --output-schema <file>` | one JSON value, validated against a JSON Schema file |
| continue a chat | `resume --session <name>` | |
| cancel a running request | `cancel --session <name> --busy wait` | the cancel waits for the window of ChatGPT instead of refusing it |
| refuse a busy CLI | `--busy fail` | another process is refused and becomes a `busy` failure |
| name the browser session | `--session <name>` | the session of `chrome-use`; the default is the shared `chatgpt-web` |
| record a request | `--request-id <id>` | the receipt lands at `~/.chatgpt-use/requests/<id>.json` |

What it does **not** have:

- **no conversation list** — there is no command that returns the past chats
- **no artifact download** — nothing fetches the code ZIP of a conversation
- **no project membership in the receipt** — the receipt and the ledger
  (`~/.chatgpt-use/ledger.jsonl`) record no project. The filing is observable
  outside of them: the URL of the tab of the session names the project of the
  conversation (`/g/g-p-<id>/c/<conversation>`)
- **no page inspection** — the CLI owns the page; 10x-chat never drives it

`chatgpt-use init` is the one-time setup: it writes the auth token to
`~/.chatgpt-use/auth.json` and prints the next steps. That is the login of
10x-chat now — the CLI no longer opens a browser of its own.

The **version** of the CLI is read before every operation of the adapter
(`ask`, `resume`, `cancel`, `status` and the emergency cancel of an aborted
request): the envelope of the adapter is written against the `0.1.x` line, and
a receipt read in the envelope of another line cannot be read at all. The
version is bound to the **program** that was inspected — the command is
resolved in `PATH` once per backend, and the identity of the file (path,
device, inode, modification time, size) is read before every check, so a CLI
that was replaced in the meantime is probed again instead of being trusted.
The program that answers is that file: the name is never handed to the runner
again, so the program whose version was checked and the program that runs the
request are one program. The file is **opened** and the run is bound to it: on
Linux the child inherits the descriptor and starts the file it holds
(`/proc/self/fd/3`), so a binary that is replaced at its path between the
inspection and the start cannot run a request under a version nobody
checked. The descriptor pins the inode, not the contents: the identity of the
program carries the hash of the file as well, and the file is hashed around
every run — a binary that was written in place is not run, and the answer of a
binary that changed while it answered is not trusted (the submission is then
`unknown`, never `submitted`). The hash is detection, not pinning: the window
between the hash and the start of the child stays open, and closing it would
need an immutable snapshot of the binary. A binary that is missing ('ENOENT')
and a binary that exists but cannot be opened are both refused instead of being
started by their path: the file that answers has to be the file that was
inspected. The check of the version and the run of an operation share one
program, so the binary that answers is the binary that was checked. The help
of the CLI is remembered per program as well — a replaced CLI is asked about
its flags again.

### `chrome-use`

| Capability | How | Notes |
| --- | --- | --- |
| attach to the logged-in Chrome | `chrome-use browsers --json` | `{"data":{"browsers":[{"connected":true,…}]},"success":true}` |
| name the signed-in profile | `chrome-use browsers --who chatgpt.com` | prints the profile, the cookies it holds and whether session cookies are present |
| list the live sessions | `chrome-use session list` | one line per session, with its pid |
| list the tabs of a session | `chrome-use --session <name> tab list --json` | the URL of a tab names the project of the conversation it shows |

`chrome-use read <url>` gets HTTP 403 on ChatGPT — the pages of ChatGPT are
not readable from the outside. The **URL of a tab** is not a page: it names the
project of the conversation that the tab shows, and that is where the filing
under a Project is observable. The session stays the only isolation there is.

### `notebooklm`

| Capability | How | Notes |
| --- | --- | --- |
| the login state | `notebooklm auth check --test --passive --json` | `{"status":"ok"\|"error",…}`, exit 1 on error; the passive probe never rotates a cookie |
| the notebooks | `notebooklm list --json` | |
| the sources of a notebook | `notebooklm source list --json` | |

The credentials of NotebookLM stay in the profile of `notebooklm-py` — the
secrets store of 10x-chat never sees them.

## The upgrade of a dependency

An upgrade of one of the three CLIs is a change of a contract, not a
`bun update`. The procedure:

1. **Read the changelog of the CLI** and check whether the flags 10x-chat
   uses are still there. The list is in `CHATGPT_USE_FLAGS` and
   `NOTEBOOKLM_FLAGS` in `src/core/doctor.ts`.
2. **Run the doctor** against the new version:
   ```bash
   10x-chat doctor
   ```
   A version outside the supported range is reported as `unsupported` with a
   hint — the run is refused until the range is widened, on purpose.
3. **Run the live scenarios** of the end-to-end suite. They are opt-in and
   need a logged-in account:
   ```bash
   TEN_X_CHAT_E2E_CHATGPT_USE=1 bun run test:e2e     # chatgpt-use
   TEN_X_CHAT_E2E_NOTEBOOKLM=1 bun run test:e2e       # notebooklm
   TEN_X_CHAT_E2E_PROVIDERS=1 bun run test:e2e        # the chat round trip
   ```
4. **Widen the range and record the version** in `TESTED_VERSIONS`, when the
   checks pass:
   ```ts
   'chatgpt-use': { tested: '0.2.0', range: '>=0.2.0 <0.3.0' },
   ```
5. **Run the whole check suite** and update the version column of this
   document:
   ```bash
   bun run typecheck && bun run lint && bun run knip && bun run test && bun run build
   ```

A new **minor** line always widens the range to that line only — never to
`latest` — because the doctor has to be able to refuse a version it was not
tested against.

## The decision per consumer of the old browser runtime

Before the browser runtime was deleted, every consumer of it got an explicit
decision: keep it, migrate it to the backend, or remove it. The inventory
lives here now — the old `docs/playwright-inventory.md` described a stack
that no longer exists.

| Consumer | Decision | Reason |
| --- | --- | --- |
| the plain chat (`chat`) | **migrate** | it runs through the `chatgpt-use` backend; one implementation, one set of failure states |
| the review pipeline | **keep (no browser)** | it only depends on the backend contract and on the repository |
| the knowledge provider | **keep (no browser)** | `notebooklm` is a CLI, not a page |
| the login | **migrate** | `chatgpt-use init` writes the token; `chrome-use browsers --who chatgpt.com` reports the signed-in profile |
| `image` | **remove** | `chatgpt-use` uploads images (`--image`), it does not generate them |
| `research` | **remove** | `chatgpt-use ask --mode research` is a different behaviour (a delegation packet, not a research run in the UI) |
| `history` | **remove** | no upstream command lists the past chats |
| `delegate` | **remove** | the RPC to the browser is gone, and no second provider is left |
| `daemon` | **remove** | the shared browser is `chrome-use`'s session, not a daemon of 10x-chat |
| `migrate` | **remove** | it moved browser profiles, and there are no browser profiles left |
| the skill helper (`skills/10x-chat/scripts/chatgpt-files.mjs`) | **remove** | it drove CloakBrowser itself to list, inspect, download and upload; `chatgpt-use` has no command for any of it |
| the proxy of the config file | **remove** | the proxy of ChatGPT is the setting of Chrome, the proxy of NotebookLM is the environment of its CLI |
| the browser profiles (`~/.10x-chat/profiles/`) | **left on the disk** | they are not read and not written any more, and deleting a user's data is not the job of an upgrade |

The removed commands are a **public break of the CLI**: `daemon`, `delegate`,
`history`, `image`, `research` and `migrate` are gone, and the flags that
selected the browser (`--headed`, `--headless`, `--profile`,
`--isolated-profile`, `--save-images`) are refused with an explanation
instead of being ignored.

The browser runtime itself — `src/browser/` (the daemon, the RPC server, the
engine, the stealth options, the proxy support) and `src/providers/` (the
page actions of ChatGPT) — is deleted, together with the dependencies
`playwright`, `playwright-core` and `cloakbrowser`. The package has no
`postinstall` step any more: it downloads nothing.

## The session is the only isolation

A session of `chrome-use` is a **named group of tabs in the Chrome of the
user** — the tabs of an agent open in the background of the user's own
window, in the tab group of the project the session works on (`✦ <project>`;
`AGENT_BROWSER_DEDICATED_WINDOW=1` puts them into a separate agent window
instead). It is not a window of its own and it is not a browser of its own.
The sessions of 10x-chat keep the reviews of two Issues apart, and nothing
else:

- one **stable session per review Issue** — the name is
  `10x-review-<runId>-i<issue>` (the run id is hashed when it is not a plain
  name), so every stage of one review works in the same group of tabs. A
  session is tabs, not a conversation: the backend cannot continue a chat, so
  every stage starts its own conversation and gets the context of the stage in
  its prompt;
- the name fits what the CLI of ChatGPT accepts: at most 64 characters, so a
  long run id and a long Issue number are hashed into the name;
- `--chatgpt-session` overrides the name when a run needs its own;
- a run **without an Issue** gets a session of its own, named after the run
  (`10x-review-<runId>`): two independent reviews do not share the tabs of the
  shared `chatgpt-web` session of the CLI;
- the **concurrency of ChatGPT stays 1**: the sessions isolate, they do not
  parallelize. There is no pool, no lease and no second Chromium.

The sessions are visible to the user: `chrome-use session list` shows them
next to the shared `chatgpt-web`.

## The lifecycle of the browser and of the sessions

The browser is not owned by 10x-chat — `chrome-use` owns it and `chatgpt-use`
drives it. This is the audit of that lifecycle: what creates it, what ends
it, what happens when it breaks, and what 10x-chat does about it. Every line
was read from the CLIs themselves (`chrome-use --help`, `chrome-use session
--help`, `chrome-use close --help`, `chrome-use skills get
core/session-management`) on the machine of the migration.

### What a session is, exactly

| Property | What it is |
| --- | --- |
| the tabs | the tabs of the session are its **lease**: another running session never adopts them, and different projects never share them |
| the group | the tabs live in the tab group of the project (`✦ <project>`), in the window of the user; the tabs of the user are never moved or grouped |
| the cookies | the cookies and the login belong to the **profile** and are shared by every session — a session does not isolate them (only a separately launched browser does) |
| the daemon | the session has a daemon of `chrome-use` behind it; `chrome-use session list` shows the session with its pid |

### The phases

| Phase | What happens | Who does it |
| --- | --- | --- |
| creation | there is no `session create`: the **first command of a name** creates the daemon, the tab group and the tabs | `chrome-use`, on demand |
| discovery | `chrome-use session list` (the live sessions with their pids), `chrome-use session status` (the current owner), `chrome-use session last` (what happened to the recent commands) | `chrome-use` |
| the work | `ask` / `resume` / `cancel` of `chatgpt-use` drive the session; `cancel` is a cancellation of the request, not of the session | `chatgpt-use` |
| hand-off | `chrome-use session handoff` gives the control to the user, `handoff --wait` takes it back and prints what changed | `chrome-use` |
| ending | `chrome-use done` closes the tabs the session opened (the ones to keep are kept for the user), `chrome-use close` closes the browser of the session | `chrome-use` |
| idle | the daemon exits after **10 idle minutes** and leaves its tabs open; after **30 minutes** (`AGENT_BROWSER_GROUP_CLEANUP_MS`) the background cleanup closes the tabs of the ended sessions | `chrome-use` |

`chatgpt-use` has no lifecycle commands of its own: it knows `ask`, `resume`,
`cancel` and `status`, and nothing else. The lifecycle of the browser is the
lifecycle of `chrome-use`.

### What 10x-chat does — and does not do

- 10x-chat **never** starts a browser, never opens a tab of its own, never
  closes one: the tabs of a review are opened by `chrome-use` and are closed
  by its idle cleanup, minutes after the review is over. The user sees them
  in the tab strip until then — that is the upstream behaviour, not a leak of
  10x-chat.
- 10x-chat **never** runs `done` and never runs `close`: `close` closes the
  **browser** of the session, and the browser of the user is not ours to
  close. A run that closed it would take the tabs of the other sessions with
  it.
- 10x-chat **never** hands the session over: the review owns its session
  from the first stage to the last one, and the handoff of a session is a
  decision of the user.

### When the browser breaks

| Case | What upstream does |
| --- | --- |
| the daemon loses its socket | the next browser command stops the unreachable worker and starts a **clean replacement for the same session** — the tabs of the session are found again |
| the browser cannot be rediscovered | the **ownership is retained**: the command asks to reconnect with the original options and to run `close` afterwards |
| `close` cannot confirm a tab as gone | it fails with `close incomplete`, names the tabs and **keeps the session and its tab ownership** — `close` is retried, not forced |
| a command was sent but never confirmed | `session last` reports it as `unknown`: the daemon stopped while it ran, and the side effect may already have happened |

### The scope of the busy gate

The concurrency of ChatGPT is **1 for the account**, not for a session. The
lock of `chatgpt-use` is on the window of ChatGPT: a second process is
refused with the kind `busy` even when it uses a session of its own, and the
message names the pid of the process that holds the window. The backend of
10x-chat always passes `--busy fail` (`src/backend/chatgpt-use.ts`), so a
second process fails at once instead of waiting behind the first one. Inside
one process the requests of 10x-chat run one after the other, in the order
they came, in the queue of `src/backend/queue.ts`.

Two sessions therefore isolate the **chats**, never the **concurrency**: there
is no way to make two ChatGPT windows run at the same time, and 10x-chat does
not try to.

## The prerequisites of the browser

| Prerequisite | What it is | How it is checked |
| --- | --- | --- |
| a Chrome of the user | the real Chrome, with the profile that is signed in to chatgpt.com | `chrome-use browsers --json` (`connected: true`) and `chrome-use browsers --who chatgpt.com` |
| the relay of `chrome-use` | the extension in the Chrome and its native host — the way to the real browser | `chrome-use extension install` (a guided setup), `chrome-use reconnect` re-binds a dropped relay without a reinstall |
| `ab-connect` 0.5.33+ | the native host of the relay; with it, `close` can read the closed tabs back through the relay and confirm that they are gone | `chrome-use close` reports `tabsClosed` and `verifiedAbsent: true` only with the relay |
| the login of ChatGPT | the token of `chatgpt-use`, the signed-in profile of Chrome and the account behind it | `chatgpt-use init` writes the token; `10x-chat login --status` reports the profile and names the account (`chrome-use --browser <profile> site chatgpt/me` reads it) |

The two CLIs are self-contained binaries — there is no runtime to install
next to them. Upstream supports Linux, macOS and Windows; the migration was
verified on Linux (Fedora 44) with Chrome, and the other two systems were
not exercised here.

`10x-chat doctor` checks the parts of this list that are checkable without a
browser: the executable, the version and the flags of each CLI, and the token
of `chatgpt-use` — the file `~/.chatgpt-use/auth.json` that `chatgpt-use init`
writes (the value of the token is never printed). A flag is looked for as a
whole option name: `--busy-timeout` does not prove that the CLI knows `--busy`.
The state of the relay and of the signed-in profile of Chrome is reported by
`10x-chat login --status`.

## The verification of the migration

```bash
bun run typecheck   # no caller of a removed symbol
bun run lint
bun run knip        # no unused dependency left over
bun run test        # the unit tests of the deterministic fake runner
bun run test:e2e    # the CLI flows; the live scenarios are opt-in
bun run build
```
