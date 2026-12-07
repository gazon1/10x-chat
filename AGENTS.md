# AGENTS.md — 10x-chat

> Chat with web AI agents from the terminal — the browser belongs to `chatgpt-use`.

## Quick Orientation

| Path | What |
|------|------|
| `src/provider-name.ts` | The supported provider names (`chatgpt`) and the names of the removed ones |
| `src/core/backend-runner.ts` | The chat execution (`runChat`) — the chat runs through the `chatgpt-use` backend |
| `src/backend/contract.ts` | The provider-independent backend contract (`AiBackend`: `ask`/`status`/`resume`/`cancel`) |
| `src/backend/fake.ts` | The deterministic backend of the tests (`createFakeBackend`) |
| `src/backend/chatgpt-use.ts` | The ChatGPT backend, driven by the `chatgpt-use` CLI (see [docs/chatgpt-use-backend.md](docs/chatgpt-use-backend.md)) |
| `src/backend/registry.ts` | Backend name → backend mapping, the injection point of the contract |
| `src/core/failures.ts` | The hint of a failed backend (`busy`/`unavailable`/`timeout`/…) |
| `src/core/doctor.ts` | The diagnostics of the external CLIs: versions, flags, login |
| `src/core/bundle.ts` | Assembles prompt + file context into a markdown bundle |
| `src/pipeline/` | The review pipeline: context, findings, verification, report — no browser, no provider modules ([docs/review-pipeline.md](docs/review-pipeline.md)) |
| `src/pipeline/contracts/` | The output contract of every stage — one Zod definition that emits the JSON Schema of the request, validates the answer at the trust boundary and yields the types. `common.ts` holds the primitives and the words (severity, category, verification, decision kind, work kind), `reviewer.ts` / `verification.ts` / `assessment.ts` the answer of each stage, and `errors.ts` the notes of a refusal |
| `src/pipeline/parsing/` | What the parsers do with an answer: `json.ts` finds the payloads of a free-form text, `text.ts` reads the identity of a finding and of a decision, and `plan.ts` the graph of the remediation plan |
| `src/pipeline/catalog.ts` | The catalog of the review definitions: the packaged YAML and the YAML of the user, validated against a strict schema ([docs/review-custom-pipelines.md](docs/review-custom-pipelines.md)) |
| `src/pipeline/snapshot.ts` | The resolved configuration of a run: the canonical hashes of the definitions, the pipeline and the prompts |
| `src/workflow/` | The development workflow: state, store, transitions, orchestration — the loop of an Issue ([docs/workflow.md](docs/workflow.md)) |
| `src/workflow/worktree.ts` | The worktrees of the workflows: the git of the checkout owns them — the listing, the creation, the removal and the mark of the owner ([docs/workflow.md](docs/workflow.md)) |
| `src/knowledge/` | The knowledge seam: the `KnowledgeProvider` contract and the NotebookLM provider — no browser ([docs/knowledge.md](docs/knowledge.md)) |
| `src/coding-agent/` | The port of a coding agent: the contract the workflow speaks, the deterministic fake and the DeepAgents sandbox over the account of the agent ([docs/coding-agent.md](docs/coding-agent.md)) |
| `src/coding-agent/contract.ts` | The port itself — no DeepAgents, no LangGraph, no ACP: the bindings, the thread and the invocation, the outcomes and the states of a stop |
| `src/coding-agent/sandbox.ts` | The sandbox: the official `BaseSandbox` of DeepAgents over the account of the agent — `execute`, `uploadFiles` and `downloadFiles` and nothing else |
| `src/coding-agent/deepagents.ts` | The production runtime of the agent: the official `deepagents` graph over the official checkpointer of the threads ([docs/coding-agent.md](docs/coding-agent.md)) |
| `src/coding-agent/production.ts` | The composition root of the agent: the tool-calling model, the runner of the account and the place of the checkpoints ([docs/coding-agent.md](docs/coding-agent.md)) |
| `src/coding-agent/sandbox-commands.ts` | The shell of the sandbox: the commands of the transfers and the markers of their answers — no state |
| `src/coding-agent/sandbox-results.ts` | The reading of the answers of the runner: what a result means and what it is allowed to claim |
| `src/backend/process-runner.ts` | The single subprocess boundary: bounded output, redacted stderr |
| `src/backend/agent-account-runner.ts` | The runner of the agent-controlled programs: the fail-closed integration of the account of the agent into `process-runner.ts` |
| `src/backend/session-lifecycle.ts` | The lifecycle of the scope of a session: the handshake, the state of the launch, the stops of the scope |
| `src/backend/project-preflight.ts` | The preflight of a run: the manifest of the project, the worktree, the refusal |
| `src/cli/` | Commander subcommands: chat, login, doctor, status, session, config, secrets, skill, review, workflow, knowledge |
| `src/types.ts` | Core types: `ProviderName`, `AppConfig`, `ChatOptions` |
| `src/secrets.ts` | The secrets store: named values in the system keyring or in the file (`0600` on Unix) |
| `src/keyring.ts` | The adapter of the system keyring (Linux: the Secret Service) |
| `src/config.ts` | The config file and its migration (the keys of a previous version are dropped) |
| `src/session/` | Session storage (metadata, bundles, responses) |
| `tests/` | Vitest unit tests |
| `tests/e2e/` | End-to-end scenarios: CLI flows (always) and live provider round trips (opt-in) |
| `docs/verification.md` | The result of the last full check run and the documented exceptions |
| `docs/threat-model.md` | The invariants of the account of the agent, the matrix of the mandatory scenarios and the acceptance criteria ([docs/agent-account-runner.md](docs/agent-account-runner.md) is the contract of the boundary) |
| `docs/secrets.md` | The secrets store: CLI, permissions, backup, rotation |
| `docs/usage.md` | Practical setup: login, models, sessions, timeouts |
| `docs/external-clis.md` | The external CLIs: tested versions, the capability audit, the upgrade process, the decision per consumer of the old browser runtime |

## Architecture

```text
CLI (Commander)
  └── core/backend-runner.ts (runChat)
        ├── bundle.ts           ← assemble prompt + files
        └── backend/registry.ts ← the backend of the provider
              └── backend/chatgpt-use.ts ← the `chatgpt-use` CLI (owns the browser)
```

There is **one** chat path: the backend contract. The browser runtime of
10x-chat is gone — the browser belongs to `chatgpt-use` (see
[docs/external-clis.md](docs/external-clis.md)).

## Adding a New Provider

A provider is a **name** and a **backend**:

1. Add the name to `ProviderName` in `src/types.ts` and to `src/provider-name.ts`
   (the supported names and the names of the removed ones)
2. Implement the backend contract (`src/backend/contract.ts`) for it — the
   browser is not an option: a provider that only works in a page needs a CLI
   that owns the page, like `chatgpt-use` does
3. Register the backend in `src/backend/registry.ts` and map the provider to it
4. Extend `src/core/doctor.ts` with the version, the range and the flags of the
   new CLI, and record the decision in [docs/external-clis.md](docs/external-clis.md)

## Key Patterns

- **Failure kinds**: `busy` / `unavailable` / `timeout` / `invalid_output` / `cancelled` /
  `unknown_submission` / `rejected` — `backendFailureHint()` turns them into a message the
  user can act on; `printFailureHint()` prints it in every command
- **The subprocess boundary**: `src/backend/process-runner.ts` is the only place that starts a
  process — no shell, a bounded capture (8 MiB per stream, `truncated?`) and a redacted stderr.
  A **cancellation is never lost**: the signal is read again after the listener is registered,
  and a cancellation that came before the process had spawned waits for the pid — a run that
  was cancelled does not leave its process running. The **timeout and the cancellation are
  one stop**: one state of the requested stop, the first signal goes once, and a stop that
  was asked for before the process was there is delivered when it is there — a stop that
  could not be delivered is never a confirmed cleanup
- **The account of the agent** (`src/backend/agent-account-runner.ts`, with the client of the
  launcher in `src/backend/launcher-client.ts`, the lifecycle of the scope in
  `src/backend/session-lifecycle.ts` and the preflight of the project in
  `src/backend/project-preflight.ts`): a program that an
  agent controls runs under the **account of the agent**, never as the developer — the
  CLIs of the providers (`chatgpt-use`, `notebooklm`) go through `defaultProcessRunner()`,
  and the launcher `agent-account run -- <argv>` starts them. The rule is **fail closed**:
  a launcher that is not there, that is not trusted or that does not run fails the run, it
  is never a silent fallback to the host runner; `TEN_X_CHAT_AGENT_ACCOUNT=off` is the
  explicit opt-out of a developer, and it is **loud** (a warning at the start of the CLI,
  a warning at the first run, `unsupported` in the doctor). The launcher is resolved from
  an **absolute path only** (`TEN_X_CHAT_AGENT_ACCOUNT_BIN` → `/usr/local/bin/agent-account`
  → `/usr/bin/agent-account`), never from the `PATH` of the project, and it must pass a
  trust check (root or the developer owns it, no group/other write, the whole chain of its
  directories). The **fixed commands of the operator** — the setup of the token of a provider, the
  version and the flags of a CLI, the status and the cancel of a request of ours — compose no
  model: they run under the account of the agent through `maintenanceProcessRunner()`, **without
  the policy of a project** and without a directory (the fail-closed mode refuses a run without
  one). That mode is not reachable from the environment and is not the loud UID-only opt-out; the
  programs of the model keep the fail-closed default and the directory of the request. The trusted
  host-side programs — the git and the `gh` of the developer,
  the probes of the doctor that touch the machine of the developer (`chrome-use` and the
  connection to Chrome), the status of the login, the orchestration of the worktrees —
  run through `hostProcessRunner` as the developer. The doctor and the login are
  **split**: the version, the flags and the token of `chatgpt-use` and the login of
  `notebooklm` are asked **under the account**, because that state lives in the home
  of the account. The **lifecycle of a run has one owner**: the seam
  (`src/backend/process-runner.ts`) escalates from SIGTERM to SIGKILL (each signal once) and
  **awaits** the stop; a failed stop is reported as
  `cleanupError` and a group that outlives the forced kill as `orphaned`; a program that ends
  on its own and leaves a live group behind is reported as `leftBehind` — the group is
  stopped on a normal exit too, and `keepGroup` is the named exception (the ChatGPT
  backend keeps the group, because the CLI owns the session of the browser). The **scope
  of the session** of the launcher owns the whole tree of the invocation: the id of the
  session is published by the launcher itself (`agent-account: session: <id>`, before the
  program of the agent starts — the first line of that shape is taken, a line that a
  program writes later is never taken), and the stop of the scope
  (`agent-account session <id> --stop`) is verified by the state AFTER it: `unknown` is
  never a confirmed cleanup. The **two signals are two different stops**: the SIGTERM
  is the graceful one (it stops the scope, which owns the whole tree of the run), and
  the SIGKILL is the hard one — systemd stops a scope by waiting for the unit's own
  timeout before the kernel kills what is left, so a program that ignores the SIGTERM
  would keep the run pending for that whole timeout; the escalation therefore asks the
  **launcher** to kill the scope — the verb `agent-account session <id> --kill`, of a
  launcher that advertises it (the help of the verb is the contract, `hardStopIn()`: the
  capability is measured, never declared — the help proves that the verb is advertised,
  not that it ends the scope: it is a syntax pre-check, and the guarantee itself is
  proven by the e2e): the launcher kills the tree of the run itself,
  the descendants that left the group of the processes included. A launcher that does not
  advertise the verb has only the **group** of the invocation to kill, through the account
  (`agent-account run -- /bin/kill -<SIG> -<pgid>`) — and **only the group**: a
  descendant that left it is in the scope of the session, and a signal to the group does
  not reach it. The hard stop of a scope is the business of the launcher (agent-isolation),
  never a claim of this adapter — and the **default lifecycle of a run needs both
  verbs**: the session API **and** the hard stop (the verb we ask for is
  `agent-account session <id> --kill`). A launcher that has the API and not that verb
  lets an escaped descendant that ignores the SIGTERM outlive the timeout of the run,
  so it **refuses** the run of an agent-controlled program — the refusal comes
  **before the program starts**, and a refusal before the handover is the only refusal
  that leaves nothing behind. The limit stays for the fixed commands of the operator
  and for the explicit group mode: an **accepted security limitation**, reported
  (`cleanupError`, `orphaned`) and written down
  (`docs/external-clis.md`, "What the launcher owes us"). The verb **is** upstream now —
  the commit of the pull request #78 of agent-isolation (`be286f92`) is the one the CI
  job pins, and the job FAILS when the launcher of the pin does not offer it, so the
  strong e2e is mandatory there — but 10x-chat never claims that the scope ends within
  the two seconds of the grace of the runner with a launcher that has no verb. The
  **group of the processes and the scope of the session are two different units of
  the cleanup**: without a lifecycle the group is the unit (a group that is gone is
  a cleanup that is done), and with a lifecycle the scope is the unit — the death
  of the group **neither cancels the escalation nor ends the lifecycle**: the stop
  of the scope is asked for even when the group is already gone, and the report of
  the run is written only after the hard stop of the scope is over (the escalation
  is a promise, not only a timer). The lifecycle of a run is an **explicit state
  machine** (`ScopeState`: `starting` → `running` → `stopping` → `stopped`, plus
  `unknown`), not a set of flags: `stopped` is final, a scope that is being stopped
  is reported as `running`, and `unknown` is never a cleanup. The **launch** is a
  state of its own (`LaunchState`: `starting` → `running` with the id of the scope,
  or `failed`), and it is read through one owner (`session-lifecycle.ts`): a
  `starting` launch has no scope to name, so the stop of such a run stops the
  **launcher** — a host-side program of the developer — and reports the scope as
  unconfirmed, and a `failed` launch never reached a scope at all. The grace period
  between the two signals is armed
  **before** the first stop is awaited: a stop that takes long must not delay the signal
  that follows it. Whether the launcher answers the session API is **measured**
  (`sessionApi` and `hardStop`), never assumed, and the **lifecycle of a run is its own axis**:
  `session` (the default) binds the run to the scope of the session, and a launcher
  **without** the session API **refuses** the run of an agent-controlled program — the
  group of the processes is not a substitute for the scope, because a descendant that
  left the group outlives the stop of it. A launcher with the session API and without the
  hard stop of a scope refuses it as well — the group of the processes is not a substitute
  for the hard stop either. `TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE=group` is
  the explicit opt-out of a developer — the scope of the session is **not** used, whatever
  the launcher offers: it is loud, it is
  **not** the UID-only mode (the isolation says what the agent may reach, the lifecycle
  says what the stop of a run reaches), and every run says which lifecycle it had
  (`lifecycleLevel: 'group' | 'session'`). A launcher that has the API but publishes no
  session id on a run that **succeeded** is a **protocol violation**: the run is not a
  success and it never falls back to the group. A run that **failed** keeps its failure —
  a program that could not be started never reaches the scope, and the launcher
  publishes no id for it. A cleanup that could not be confirmed — a scope that is still
  `running` or `unknown` — is reported as `cleanupError` **and** `orphaned`. The **state of
  a scope is an answer only when the answer ended**: the verb has to exit normally, with
  the code 0, and to print exactly `running` or `stopped` — a launcher that hung, that was
  cancelled, that left a process behind, whose answer was cut off or that failed reports
  `unknown`, and `unknown` is never `stopped`. The exit code of the `--stop` is a
  **verdict**, not an answer: the state asked after the stop is the evidence. The **scope is
  the evidence of the cleanup**: a scope that is `stopped` holds no tree of the run, so the
  cleanup is confirmed whatever the intermediate kill of the group answered — the group
  holds the launcher of the run itself, a process of the **developer**, which the account
  may not signal, so the kill of the group answers with a failure even when it took the
  whole tree down. **Nothing of
  the stop is taken from the output of a program under the account** — a controlled program
  cannot forge the stop, and it does not depend on the directory of the invocation. The
  **launch and the scope are two different units too**: the launcher of the account is a
  **host-side program of the developer**, and it is the only handle of a launch that has
  not handed its control over to a scope yet — the id of the session comes **before** the
  program of the agent starts, so a stop in that window has no scope to name. The runner
  stops the **launcher** itself in that case (`stopTheChild` of the lifecycle hook: the
  launcher is ours, the tree of the run is not), so a timeout or a cancellation always
  ends the run in the bound of the runner — a launcher that hangs before it publishes the
  id of its session does not keep the promise of the run pending for ever. The **order**
  is the other way round, and it is the order of the handover: the launcher is given a
  **bounded moment BEFORE it is signalled** (a launcher that is one step away from
  publishing its id must not be killed before it does — a scope that nobody can name is a
  scope nobody can stop), and only then it is stopped, and a **second bounded moment**
  waits for an id that is published while the launcher is on its way out. The cleanup of
  the scope is **not** confirmed when the id never comes (a scope that was created without
  an id is a scope nobody can name): the run says so (`cleanupError` and `orphaned`). The
  capabilities of the launcher are **measured** (`probeAgentAccount()`), never declared: the
  doctor names the path, the trust verdict and the level of the isolation, and never reports
  `ok` for a guarantee it could not verify — a check that did not end normally (a timeout, a
  cancellation, a cut answer) is **not** a check that passed. The doctor reports the
  **configuration of the runner**, not a wish: a launcher without the session API under
  the default lifecycle is `unsupported` (the runs of an agent-controlled program are
  refused), a launcher with the session API and without the hard stop of a scope is
  `unsupported` as well (the graceful stop of a scope waits for the timeout of the unit,
  and the escalation would reach the group of the processes only), the same launcher under
  the explicit `group` mode is a **degraded** mode that says so out loud, a project
  without a manifest under the default isolation is
  `unsupported` (the runs of it are refused), the same project under the explicit
  `uid-only` mode is `ok` with the warning of the mode, and a project whose policy is in
  force and whose worktree is approved is `ok`. The **two levels** of the
  isolation are told apart everywhere: the **account of the agent** (a separate uid) and the
  **policy of the project** (the manifest of the project, applied by the launcher). The
  capability of `--project` is confirmed by a **real run** of the launcher, never by its
  help text; a manifest that is there and cannot be applied is `unavailable`, not "no
  project". The policy of the project is **required by default** — a run whose project policy
  is not in force is refused — and `TEN_X_CHAT_AGENT_ACCOUNT_ISOLATION=uid-only` is the
  explicit UID-only mode: it warns loudly and the result of the run says
  `isolationLevel: 'uid-only'`. It is a **real opt-out**: the policy of a project is not
  looked for and not passed — the launcher is never asked about one, and the run carries
  no `--project`. The chat path carries the project: the request of the
  backend names the directory of the run. A
  separate UID is **not** a project boundary — the project isolation is the launcher’s.
  The descriptor of the program does **not** survive the handover, so the program runs by
  its path under the account and the guarantee of the file is the one of the shared
  toolchain — the hash of the file around the run stays a diagnostic. The CLI of the
  backend is resolved in the **shared toolchain** (`/usr/local/bin`, `/usr/bin`,
  `/bin`), never in the `PATH` of the developer, and the doctor checks that
  **nobody may replace it** (`chatgpt-use:toolchain`) with the same rule as the
  launcher. The **login** applies the same check before it runs `chatgpt-use init`
  under the account of the agent — one shared mechanism
  (`resolveTrustedToolchainProgram()`), so the login and the doctor never disagree
  about the file they run, and there is no second, weaker check for the login.
  The **backend itself** applies the trust check to the CLI in its own launch path
  (`openProgram()`), before the file is opened and before the version and the help of the
  CLI are probed: the program has to be an **absolute path**, and the file and every
  directory of its path have to be ones the account of the agent may not replace. A
  program that fails the check is **never started** (`unavailable`, `not_submitted`), and
  not a single call of the CLI is made — the backend fails closed on its own, and the
  doctor is not its guarantee. A hash proves that a file did not change between two
  checks, never that it was **trusted**. Linux only. See
  `docs/agent-account-runner.md` and
  `docs/chatgpt-use-backend.md`
- **Secrets**: credentials live in the secrets store — the system keyring (the Secret Service of the
  desktop session) or, as a fallback, `~/.10x-chat/secrets.json` (`0600` on Unix), a map of names
  to values. The names are free (`proxy.username` of a previous version is still decoded, so an old
  file is not "corrupt"); the config file never carries a credential. The value is never an
  argument of a command, never in a log and never in the config file — see `docs/secrets.md`
- **The backend of the secrets store**: `credentialStorage` in the config file (`auto` — the
  keyring when it is reachable, the file otherwise; `keyring` — the keyring only; `file` — the
  file only), the environment variable `TEN_X_CHAT_CREDENTIAL_STORAGE` overrides it. Only a
  **missing** config file falls back to the default: a config file that cannot be read or parsed
  is an error, so a broken file never switches the run to the plaintext file behind the back of
  the user. The secrets of an old file store are migrated into the keyring on the first use —
  compared with the keyring first, written, read back, compared, and only then the file is
  deleted. The keyring is never overwritten by the file: a secret with another value in the
  keyring refuses the migration
- **The lock of the secrets store**: the read-modify-write cycle and the whole migration into the
  keyring (read the file, write the keyring, verify, delete the file) run under the lock of the
  store — the file is read again inside the lock
- **The lock itself** (`src/core/lock.ts`): an **abstract unix socket** (Linux only) — the kernel
  gives the name to exactly one process and takes it away when the holder dies. A file-based lock
  cannot hold it: taking a dead lock over means replacing the file at the path, and there is no
  atomic "replace it, but only if the dead lock is still there" — two processes would both enter
  the critical section. The lock has no protocol: an incoming connection is destroyed at once, so
  a stranger cannot delay the release of the lock
- **The privacy of the store**: the mode of the directory (`0700`) is enforced before every read
  and every write — a directory that cannot be made private refuses the read and the write
- **The input of a secret**: a piped stdin is read as is, a terminal asks with the echo switched
  off (`@inquirer/prompts`, `password()`) — no patching of the private fields of `readline`
- **No conversation reuse**: the backend cannot continue a chat, so every run starts a new one. `--new-chat` is an accepted no-op. The file `~/.10x-chat/conversations.json` of a previous version is left on the disk and is neither read nor written
- **Model selection**: the model is resolved from `--model` → `defaultModel` of the config file → the default of the backend (`CHATGPT_DEFAULT_MODEL`) and passed to the CLI — 10x-chat never opens a picker of ChatGPT
- **The chat path**: there is **one** — the backend. `plainChatBackend()` in the registry maps `chatgpt` → `chatgpt-use`, and `runChat` runs it. The browser flags (`--headed`/`--headless`/`--profile`/`--isolated-profile`/`--save-images`) and the commands of the browser runtime (`daemon`, `delegate`, `history`, `image`, `research`, `migrate`) are **gone** — a public break of the CLI. The cost is deliberate: the backend cannot continue a conversation (`conversationReuse: false`), so a request that names one is `rejected` with `not_submitted` — never a silent new chat. The gain is `cancellation: true`. Recorded in `docs/capability-matrix.md` and `docs/external-clis.md`
- **The ChatGPT backend**: `src/backend/chatgpt-use.ts` drives the `chatgpt-use` CLI instead of a browser: the CLI owns the window of ChatGPT, its JSON envelope is validated, and the receipt of the CLI (`--request-id`) is the record of a request — an unknown submission state is never a retry. The busy policy: the asks of one process run one after the other, another process is refused by the CLI (`--busy fail`) and becomes a `busy` failure. See [docs/chatgpt-use-backend.md](docs/chatgpt-use-backend.md)
- **The backend contract**: `src/backend/contract.ts` is the provider-independent seam — `ask`, `status`, `resume`, `cancel` over typed requests, responses and failures, without a page or a selector. A request may carry the two ChatGPT-specific fields of the next paragraph (`chatgptSession`, `outputSchemaPath`); nothing else of the contract knows about ChatGPT. A failure is never an empty answer: the submission state (`not_submitted`/`submitted`/`unknown`) and the failure kind (`busy`/`unavailable`/`timeout`/`invalid_output`/`cancelled`/`unknown_submission`/`rejected`) say what happened. An empty answer is not a success either — it is `invalid_output`. `runChat(options, { backend })` runs a chat through it. The capabilities of the backend are in `docs/capability-matrix.md`. A backend declares `structuredOutput: true` when it answers a schema-requesting request with a **validated** structured result; the review pipeline refuses a backend without it before it asks anything. A backend declares `sessionSelection: true` when it honours the session of a request; the review pipeline refuses a backend without it before it asks anything, because a backend that ignores the field answers in a history nobody chose
- **The interrupt of the process** (`src/core/interrupt.ts`): a Ctrl+C cancels the request that is running and waits for the cancel (bounded) before the process leaves — a request that keeps running holds the account of ChatGPT against every other run. The grace of the interrupt covers the bound of the cancel of the backend (twice it: the cancel itself and the run that settles after it), so the process never leaves while the cancel is still on its way. The cancel is **explicit** and not a listener of the signal: Node calls the listeners in the order they were registered, and the listener of the command line is registered first, so a listener that exits there cancels nothing. The chat path installs the handler while the request runs (`src/core/backend-runner.ts`), the review path aborts the run instead (`src/cli/review.ts`) and waits for the run to end — the queue waits for the cancel of an active request before it reports its outcome (`src/backend/queue.ts`), so the cancel is over before the process leaves
- **The session of a run**: a named group of tabs in the Chrome of the user (`--session` of `chrome-use`), and the only isolation there is. A review gives every stage of one run the same session — `10x-review-<runId>-i<issue>` (`sessionForIssue()` in `src/pipeline/review.ts`; a run with a governing Issue takes the deterministic name of `reviewIssueSessionId()` instead — see the next paragraph), overridable with `review --chatgpt-session`; the name fits the 64 characters the CLI accepts, so a long run id is hashed. A run **without** a governing Issue takes a session of its own, named after the run (`10x-review-<runId>`, `sessionForRun()`): two independent reviews do not share the tabs of the shared session of the CLI. The sessions isolate, they do not parallelize: the concurrency of ChatGPT stays 1 — the busy gate of `chatgpt-use` is account-wide (`--busy fail`), not per session
- **The session and the schema of a request**: the contract of the backend carries two request fields for ChatGPT — `chatgptSession` (the chrome-use session, passed as `chatgpt-use --session <id>`) and `outputSchemaPath` (a JSON Schema file, passed as `chatgpt-use --output-schema <path>`). The values are argv elements, never a shell string, and they are validated before the process starts (not empty, no leading `-`, no control character) — the model, the attachments and the name of the project are values of options as well, and they are checked the same way. The session is **context isolation, not a throughput pool**: the queue is keyed by the **account** (`accountKey`, by default `chatgpt-use:account`), not by the CLI command — two instances of one account share one queue and the account still runs one turn at a time. The schema is the upstream contract — the CLI validates the answer of the model, and the adapter hands the validated value over as `BackendResponse.structured`; 10x-chat never scrapes JSON out of free text for such a request. The compatibility of the installed CLI is checked before **every operation** (`ask`, `resume`, `cancel`, `status` and the emergency cancel of an aborted request): a version outside the supported `0.1.x` line is a `rejected` failure that names the version, and a flag the CLI does not advertise is a `rejected` failure that names the flag; a `status` of an unsupported CLI is `unknown`, never `submitted`. The version is bound to the **program** that was inspected — the command is resolved in `PATH` once per backend, the identity of the file (path, device, inode, mtime, size) is read before every check, and a CLI that was replaced in the meantime is probed again. The program that answers is that file: the name is never handed to the runner again, so the program whose version was checked and the program that runs the request are one program. The file is **opened** and the run is bound to it: on Linux the child inherits the descriptor and starts the file it holds (`/proc/self/fd/3`), so a binary that is replaced at its path between the inspection and the start cannot run a request under a version nobody checked; the identity is read from the open file, and the help of the CLI is remembered per program as well (identity and subcommand), so a replaced CLI is asked about its flags again. The descriptor pins the inode and not the contents: the identity carries the hash of the file as well, the file is hashed around every run, a program that was written in place is not run (`rejected`, `not_submitted`), and the answer of a program that changed while it answered is not trusted (`invalid_output`, and the submission is `unknown` — the request may have reached the model). The hash is detection and not pinning: the window between the hash and the `execve` of the child stays open, and a write in place during the run that is restored before the check leaves the same hash on both sides — both are limits of the check, and closing them would need an immutable snapshot (a sealed `memfd`) — see `docs/chatgpt-use-backend.md`. A program that is missing and a program that exists but cannot be opened are both refused (`unavailable`, `not_submitted`) instead of being started by their path — on every platform: the weaker guarantee of a platform without `/proc` is about the **start** of the program (it is started by its path, so a replacement between the check and the start answers), never about its presence and never about its check — the contents are hashed there too. A check of the program that cannot be made is a check that did not pass: nothing is run against a program nobody inspected (`rejected`, `not_submitted`). The check of the version and the run of an operation share one program (`ask`, `resume`, `status`, `cancel` and the emergency cancel alike), so the program that answers is the program that was checked. The subset of JSON Schema the adapter reads decides only whether the record of the envelope is the value or the wrapper around it: `type`, `required`, `properties`, `additionalProperties: false` and the compositions of the top level. A closed schema forbids the keys it does not declare, a branch of a group that names only a kind is a branch, the boolean schemas `true` (a schema or a branch that forbids nothing — a root `true` forbids nothing and describes no shape) and `false` (a schema or a branch that accepts nothing — as a branch it is no branch of the group, and a group that holds a satisfiable branch beside it is still satisfiable; as the root it is refused like every impossible schema) are read as well, and a group without a branch it can satisfy forbids every record — such a schema is no schema the CLI can validate, and the request is refused before it is submitted. A schema that forbids every value is refused the same way: a group without a satisfiable branch, a part of a conjunction that forbids every value, a required property whose schema forbids every value and — in a closed schema — a required property the schema does not declare make the whole schema impossible. The rule is one rule: the value under a wrapper key is judged by the whole schema and not by its kind alone, so a document the schema forbids is not the value of the request (`invalid_output`). A schema failure upstream is an explicit `invalid_output` (`schema_violation`, `unparseable` — the upstream kind is kept in `BackendFailure.upstreamKind`) or a `rejected` request (`schema_error`, nothing was submitted), and it is never resubmitted. See [docs/chatgpt-use-backend.md](docs/chatgpt-use-backend.md)
- **The session of a review run**: a review with a governing Issue gets one stable, deterministic ChatGPT session per Issue (`10x-review-<run-id>-i<issue>-<sha256-prefix>`), reused by every stage of that Issue; different Issues and different runs get different sessions. The session is the **tab** of the browser of the CLI, not a conversation: every request of the run opens its own chat, so the roles of the review never see each other's history even though they share the tab. The record names the conversation of every step that reached the backend (`conversationId`) — every stage that got an answer records it, the reviewers, the verification and the advisory assessment alike; a failure is not an empty answer, so a stage whose answer the backend could not use keeps its conversation too (`BackendFailure.conversationId`) — but only when the request reached the model: a request that was never submitted has no answer and no conversation. A stage that reached the model and answered in a conversation that nobody named is a stage whose answer is unknown, so the check says that it could not be carried out instead of passing a check it did not carry out. The step `check-isolation` has three outcomes: `passed` (every answered stage named its own conversation and no two share one), `failed` (two stages answered in one conversation) and `unavailable` (the backend named no conversation, or not for every answered stage). A check that could not be carried out is not a passed check: `unavailable` leaves the step with the note `unverified` and the report shows `UNAVAILABLE` and says that the check could not be carried out, but the verdict of the run stays the verdict of the change — the independence of the roles is checked, not promised, and it never gates the merge. The advisory assessment is audited too, but it never gates the verdict: a note in the step says that it shares its history with a stage of the run. The session is written into the run metadata, so a resume or a cancel targets the original one. The record names the request of every step that reached the backend and the stage it was, so `recoveryRequestOf()` (`src/pipeline/recovery.ts`) rebuilds the request of a step — its id, the session of the run and the path of the schema of its stage — from the persisted `review.json`; the record never holds a prompt. The record also carries the identity of the schema of every request (`schemaHash`, the hash of the schema of the stage): a recovery is refused when the schema of the stage is not the schema the request was made with, and when the record names no identity at all — the check fails closed, because the answer of the model would be judged against a contract it was never asked for. `--chatgpt-session <id>` overrides it for the whole run — an explicit override of the session, not a review profile. The stages of the review ask for a **structured** answer: the contract of the answer is written once in Zod (`src/pipeline/contracts/`) and it emits the stage-specific JSON Schema, validates the value and yields the types; `src/pipeline/schemas.ts` writes that emitted schema to the file the request names and identifies it by its hash. The pipeline reads the validated value instead of extracting JSON from text. See [docs/review-pipeline.md](docs/review-pipeline.md)
- **The review pipeline** (`src/pipeline/`): the owner of a review — it collects the context, asks three isolated reviewers for findings, verifies every finding against the source and writes the report of `skills/10x-chat/workflows/report-format.md`. The reviewers get the **page of the change on GitHub** (the pull request or the comparison of the commits) and never the diff: a pasted diff is a snapshot that also has to fit into the window of the model, a change that is too long is refused by the chat UI. A change that is not on `origin` is refused (`collect-context`), and a repository whose remote is not a URL is the only case that sends a diff. It depends on the backend contract and on the repository only: no Playwright, no provider module. A finding is **not** confirmed because its JSON validates — only the verification pass with evidence confirms it. The verdict is a field of the run (`verdict` of `review.json`) and the exit code of the command: `REQUEST CHANGES` is not a clean exit. The steps have stable ids and their outcomes are persisted in `~/.10x-chat/reviews/<id>/`. Every step carries its wall-clock duration, its bounds, its queue wait and — when it failed — the kind of the failure and whether the request reached the model: the queue wait is stamped by the backend that queues (only it knows when a request reached the front), so `durationMs - queueWaitMs` is the time the provider really worked, and a backend without a queue leaves the field absent instead of claiming zero. The run names its backend, provider and model. The record holds durations, identifiers and outcomes — never a prompt, a diff or a credential. The measurements are the runs themselves: `scripts/review-latency.mjs` reduces them to p50/p95 per size bucket and per stage, and the baseline lives in `docs/review-pipeline.md`. The pipeline never publishes to GitHub. A run has a cost/coverage **profile** (`src/pipeline/profiles.ts`): `quick` (correctness only — the verification and the advisory assessment do not run), `standard` (the full review, and what an omitted profile means), `deep` (the same stages, and no unverified finding of any severity passes the gate) and `critical` (that gate, and the governing Issue is required — a critical run without one is refused at the command line, in the pipeline (which asks the model nothing: every stage of the plan is recorded as `skipped`, with the reason) and in `verdictOf`). A profile decides which stages run and how strict the gate is; it never changes a stage, and no profile merges two reviewer roles into one prompt. The stages are **declarative**: `resolveReviewProfile()` (`src/pipeline/stages.ts`) turns a profile of the validated catalog into a frozen plan — the reviewer passes in the order of `coverage.roles`, then the verification, the merge and the advisory assessment — before the first request of the backend, so an unknown profile or a missing prompt fails the run without asking anything. The kinds of a stage are closed and owned by the application (`reviewer`/`verification`/`normalize`/`assessment`): a definition of the catalog selects among them, it never supplies one, and the id of a step is always the id of the application. The gate of the verdict stays out of the stages — `gateOf()` in `src/pipeline/profiles.ts` maps the coverage of a profile to what it may approve, so a profile that does not verify the findings never approves a change. A stage a profile omits keeps its id and is `skipped` with the reason, so the skip is visible — and an omitted stage is the coverage of the profile, not unfinished work: `verdictOf` refuses a run that did not pass every step it ran (`unfinishedSteps()` in `src/pipeline/stages.ts` is the one notion of it), so a partial profile that verifies its findings may approve, while `quick` still can never approve, because its own coverage has no verification. `deep` and `critical` run every stage and can approve a change: their strictness is the gate (an *unverified* finding of any severity asks for changes; a confirmed MINOR stays below it), not fewer stages. The profile is written to `review.json` and to the report, and a record without it is read as `standard`. See [docs/review-pipeline.md](docs/review-pipeline.md)
- **The catalog of the review definitions** (`src/pipeline/catalog.ts`): the profiles and the prompts are YAML — the packaged ones (`src/pipeline/builtin/`) and the ones of the user (`~/.10x-chat/review/{profiles,prompts}/`). `--profile` is resolved against that catalog, not against a closed union: the four packaged ids stay the same and stay stable, and the ids of the user are names of the catalog too. The catalog is read **tolerantly** by a run — a broken definition of the user does not break a review of a profile that does not use it — but the profile the run asked for is resolved strictly and refuses the run by the name of its file. An id that two files declare is **ambiguous**: the definition of that id leaves the catalog, the profile that names it is refused and the run that asks for it is refused — whichever of the two files is read first. The **packaged** definitions are not tolerated like the ones of the user: a packaged file that is broken, or a package without its definitions, is a broken installation — the load refuses it and every command that reads the catalog says so. The listings (`profiles list`, `prompts list`) warn on stderr when the catalog holds a problem — the list above is not the whole catalog — and `profiles validate` stays the authoritative diagnostic. The commands `review profiles list|show|validate` and `review prompts list|show` are read-only and never write the definitions of the user. The YAML configures the **instructions of a stage** and nothing else: it cannot run code, change the schema of an answer or weaken the gate of the verdict. The loader holds the boundary of the trust: a directory of definitions that is replaced by a link while it is read is refused — the identity of the directory that was inspected is compared with the identity of the directory that was resolved, because the containment test would otherwise hold the directory of the link. The guide is [docs/review-custom-pipelines.md](docs/review-custom-pipelines.md)
- **The snapshot of a run** (`src/pipeline/snapshot.ts`): a run resolves its configuration once, before the first request, and stores it in `definition.json` next to `review.json` (atomic write, `0600`): the profile id and the schema version, the resolved pipeline, the resolved prompt ids with their exact text and the SHA-256 hash of each definition and of the canonical pipeline. The snapshot is frozen all the way down — every stage, every prompt and the coverage with its roles are values of their own, and the snapshot shares no mutable object with the catalog it was resolved from. The atomic write uses a unique temporary name in the directory of the target and removes it when the write fails, so two writers of one run directory never collide and a snapshot that could not be written leaves nothing behind. The snapshot of a run directory belongs to that run: it is published with a link, so a second run never replaces it — the same configuration keeps it, another configuration refuses it (`persisted: false`) and a file that is not a snapshot at all (broken JSON, or JSON without the stages and the prompts of a run) is repaired. The repair is exclusive as well: the broken file is taken out of the way atomically and the repair is published with the same link, so two runs that repair one directory do not write over each other — the first one wins, the other one says that its snapshot is not stored, and a run never claims a snapshot the disk does not hold. Two rules keep the repair honest: the path of the snapshot is inspected before it is read and opened with `O_NOFOLLOW`, so a link in that place is refused and the file it names is neither read nor touched (the mode of the snapshot is set on the file that was written, never on a name), and the repair judges the file it took away — a snapshot of another run that was published in between the reading and the taking is put back, and the run refuses to claim the directory. A directory that holds the snapshot of another run belongs to that run: the second run asks nothing, writes nothing into it — neither its snapshot nor its record — and every stage of its plan is recorded as `skipped` with the reason, so the verdict is `REQUEST CHANGES` and the record of the other run is left as it was. The record carries the compact provenance (ids and hashes, never the bodies of the prompts) and the report shows it in its *Provenance* section. A record without a snapshot is read as before — the built-in coverage of its profile — and is never reinterpreted.
- **The implicit decisions of a review** (`src/pipeline/findings.ts`): besides the defects, every reviewer names what the change decided where the requirements said nothing — the decision, its kind (`behavior_change`/`intended`/`implicit`/`assumption`), the previous behavior or the alternative, the evidence, the consequence, the risk and whether a human has to confirm it. Every one of those fields is required: a decision that leaves one out, or a flag of the human that is not a boolean, is a broken answer and fails the step of the role. The answer of a reviewer must carry the key `decisions`, even when its list is empty: an answer without it did not do the audit and fails the step of the role, a malformed entry fails it too, and the kind is read in the words of the report: the word of the map first, then the family of the kind ("an explicit behavioral change") when the phrase carries one family and not the union of the schema, and two roles that name the same decision name it once (the id of a decision keeps the order of the words and the negation, so a decision and its opposite stay two). A decision is **not** a defect: it is the reading of the reviewers, it is never verified as a finding and it never blocks the merge — the report keeps the two apart in the *Implicit decisions and trade-offs* section. The architecture role is asked one thing more: whether the custom code was needed at all, or whether the existing code, a focused refactoring, the standard library or a dependency of the project would have served better.
- **The answer of a reviewer** (`src/pipeline/findings.ts`): the place of the payload decides which one is the answer, and the number of the entries does not — the answer comes last, and the answer is chosen before it is read: a malformed answer is the answer and it fails the step instead of falling back to an earlier payload. Only the payloads of the top level are read: a payload that is nested in another one is a part of it, and not an answer of its own. A payload that the prose introduces as an example ("for example", "a sample answer", "e.g.") is never the answer, not even when it is the last payload of the text: the word must introduce the payload that follows it — the marker and the payload belong to the same sentence, and a sentence that talks about an example of the problem says nothing about the answer that comes after it. An answer that carries nothing but an example fails the step like an answer that never came; an empty bare list — a pair of brackets in a sentence — answers only when no other payload does. A payload that carries the key of the decisions with a broken list is reported wherever it is: a broken payload does not disappear because another payload answers. The answer of a verifier is chosen by the same rule: a payload that carries more verdicts is not the answer, and a finding confirmed by an example is a finding that nobody verified.
- **The requirements of a review** (`src/pipeline/requirements.ts`): `review --pr <n> --issue <m>` reads the governing Issue through `gh`, hashes its title and its body (SHA-256), and gives the complete current description to the three reviewers and to the verification. The version is compared with the baseline of the last completed review (`~/.10x-chat/requirements/<owner>/<name>/<issue>.json`, owner-only): a changed Issue is named as changed, the Issue is read again after the reviewers ran (`check-requirements`), and a stale run is incomplete and never approves. The baseline moves only when the whole review passed, and a run that observed the Issue earlier never overwrites a newer snapshot — a tie of two observations of the same millisecond keeps the stored one. The read of the Issue has a timeout of its own: a `gh` that never answers must not hang the review. A stored snapshot is read as a baseline only when it agrees with itself: its hash is the hash of its own title and its own body, its moment of observation is a timestamp, and it is the snapshot of the Issue it is stored at. The store is private before every read as well as before every write: the directories are `0700` and the snapshot is `0600`, and it holds no symbolic link — `chmod()` and `readFile()` follow a link, and a link in the store would take the run outside of it. The baseline moves only after the run was written: a review that could not be recorded did not happen, and its Issue was not reviewed.
- **The knowledge seam** (`src/knowledge/`): NotebookLM is a **knowledge provider** — not a `ProviderName`, not a `ProviderActions`, not an `AiBackend` and not a member of the backend registry of the review pipeline. The contract is `KnowledgeProvider` (`src/knowledge/contract.ts`): notebooks, sources, refresh and a question, each with a typed failure (`unavailable`/`unauthorized`/`timeout`/`cancelled`/`rate_limited`/`invalid_output`/`rejected`). The provider drives the `notebooklm` CLI of `notebooklm-py` through the process boundary — no shell, so a title, a URL or a question is an argument and never a command line. The upstream JSON is normalized into the versioned envelope `10x-chat/knowledge/v1`; it is never the public API. The login and the credentials stay in the profile of `notebooklm-py`: the secrets store of 10x-chat never sees them, and the auth probe of `knowledge status` is passive (it never rotates a cookie). A mutation that timed out carries `mayHaveRun` and is never retried blindly. See [docs/knowledge.md](docs/knowledge.md)
- **The port of a coding agent** (`src/coding-agent/`): the workflow speaks to a coding agent through a port that is **application-owned and runtime-free** — `src/coding-agent/contract.ts` imports no DeepAgents, no LangGraph, no Orca and no ACP, so a runtime that changes its types cannot break the workflow. The port is the list of the operations the workflow really performs: start a task, follow the events of a turn, stop it, read the outcome of a turn that ended and release the runtime. A capability that no workflow uses is not in it. The **identities** are told apart on purpose: a **thread** is durable (it survives a resume and a restart of the runtime), an **invocation** is one turn of a thread (a turn that was cut off is over — the thread may continue) and the **bindings** of a run (the workflow, the repository, the worktree, the commit the work started at, the version of the runtime) are immutable while the run lasts: a thread stays bound to its worktree and the agent may not move its own project root, and the runtime snapshots them at its boundary, so a caller that mutates its own object cannot change the bindings of a thread that exists (the commit the work ended at is not a binding — it is the `headCommit` of the outcome of the turn that ended it). The **outcomes** of a turn are named, not thrown: `completed`, `failed`, `cancelled`, `interrupted` and `unknown`; the **submission** of a turn is told apart as well (`not_submitted` may be asked again, `submitted` must not, `unknown` may have run — a blind retry would do the work twice), and the answer of a **stop** has three states because they are three guarantees: `requested`, `stopped` and `unknown` (a descendant of the turn may have outlived the stop). `stopped` is a **confirmed** stop — the turn really ended, its outcome was recorded and it left the running map; a turn that cannot be driven to its end is `unknown`. `close()` releases the runtime and the turns that run: they are stopped, driven to their end and waited for, and a close that comes twice is safe. The stream of a turn may be **stopped by the consumer** (a break, a return(), or the end of its interest): the read of the turn is over, so the invocation is stopped, its outcome is recorded and it leaves the running map — the outcome is `cancelled`, or `unknown` when the turn may have reached the model, and a turn that nobody read at all is released by the `close()` of the runtime. `src/coding-agent/fake.ts` is the deterministic answer of the tests of the workflow: the same script always gives the same events, the same outcome and the same answers about a stop, nothing of it is random and nothing of it waits for a clock, and a turn that is asked for and not scripted **fails** — the fake never invents an answer. The **binding of a thread is written down** beside its checkpointer (`<threadId>.binding.json`, `0600`) and compared field by field on a resume — the checkpointer of LangGraph keeps the history of the thread, not the tree it works in, and a thread that moved to another worktree is refused before the sandbox and the model are touched. The runtime **publishes the scope of a run** (the unit of the cleanup of the launcher) as the event `scope` while the turn runs, and a cleanup that could not be confirmed makes the outcome `unknown` — the end of the stream of the graph is not the end of the work. The **handoff of a scope is durable**: the turn carries an `onScope` callback, the runtime calls it the moment it knows the scope and waits for the answer, and the answer is the proof that the scope is on the disk — the graph of LangGraph gives its next state only when a tool call is over, and a command of the model may run for minutes. A handoff that **fails** is never swallowed: the runtime aborts the turn (the graph and the command of the model are stopped), the outcome is `unknown`, and the sandbox refuses every command after it — a scope that could not be written down is a tree of processes that nobody could stop. The **directory of the checkpoints** is private (`0700`, brought back on every use), and a **binding that cannot be read** is never replaced: only a file that is not there means that the thread was never bound. The **close** of the runtime stops the turns that run, waits for their end and only then closes the checkpointer of every thread: the connection of the official `SqliteSaver` is in `db`, and a release that fails is reported instead of being swallowed.
See [docs/coding-agent.md](docs/coding-agent.md)
- **The sandbox of a coding agent** (`src/coding-agent/sandbox.ts`): the filesystem and the shell of a coding agent are the **official `BaseSandbox` of DeepAgents** over the **account of the agent** — the project implements exactly the three primitives of the protocol (`execute`, `uploadFiles`, `downloadFiles`) and never reimplements `read`/`write`/`edit`/`ls`/`glob`/`grep`/`delete`, and `LocalShellBackend`/`FilesystemBackend` are never instantiated in production. The sandbox has **one** boundary: the **policy of a project**, applied by the launcher. The account of the agent alone is not a boundary — a separate uid separates the agent from the developer, it does not limit what the agent reaches, and a command of the model is a **shell**: the checks of the paths of the adapter do not confine a shell. The sandbox therefore refuses twice: a runner that does not declare the isolation `project` and the lifecycle `session` is refused before anything runs, and **every answer** is checked against the level the run really had (`isolationLevel`, `lifecycleLevel`) — the declaration of the runner is the intent, the level of the result is the proof. There is no silent downgrade to `uid-only`. The **paths of the model** are resolved against the root of the worktree (an absolute path of another project, a traversal and a symlink out of the tree are refused) — a defense in depth, not the boundary: the check and the use of a path are not one atomic act, and the policy of the project is what closes the gap. The **transfers** are runs of the account, and a run that did not really finish is not a transfer: the kind of the path is asked first (the base64 is read without a pipeline — a pipeline answers with the exit code of its last command, and a file that is not there used to look like an empty file), a write goes to a file of the same directory that is **moved** onto the path (the move replaces the path itself, so a link is never written through), a write **makes the parents of the file** (the file tools of the runtime write into a directory that may not be there yet) and the temporary file of a write **stays in the directory of the file** — the move has to be a rename on one filesystem, a copy is not atomic, and a directory that cannot hold it is a refusal, and a timeout, a cancellation, a cut output, an unconfirmed cleanup or a process that outlived the run are all failures — never a success and never a `file_not_found` that would disguise a timeout. The status of the encoding is the status of the command (a cleanup that succeeded must not hide a failed base64 behind its own zero), a file that cannot be read is not a file that is missing, the temporary file of a transfer is the one of the shell (`mktemp` in the directory of the file, a trap that removes it on every way out) and the bounds of the sandbox are checked where they are given — a bound that is not a positive whole number is refused at the construction. A transfer is bounded in time and in size: only a regular file is read (a FIFO without a writer would hold the read until it comes), the copy of the content stops at the bound of a transfer, and every run of the sandbox has a bound — a command that never ends holds the account of the agent against every other run. The name of a path is the name as it is (a space at its beginning or at its end is a part of the name), and a path that cannot be resolved is the error of that path alone. The runtime (`deepagents`) is an **optional peer dependency** (and a devDependency of the repository) and is loaded on demand: a production installation does not pull the langchain stack in, the CLI of a chat must not carry it, and the chat and the review do not need the runtime of a coding agent. The doctor tells a **missing** package, a package whose manifest **cannot be read** and a package whose manifest holds **no version** apart — the hint of the last two is not `install it`, and the workflow of a coding agent is **not production-ready** until the delivery of the runtime is done (#89). The doctor checks the manifest of the package — never the package itself — and the check is optional: it does not fail the doctor, it says what is **configured**, while the boundary is **verified** by the check of the account of the agent (the identity of the account AND the policy of a project) and **unverified** when it could not be measured. The proof of the boundary is a **job**, not a local run: the CI job that installs the launcher runs the scenarios of the sandbox with TEN_X_CHAT_AGENT_ACCOUNT_SANDBOX_E2E=1, and the flag turns a machine that cannot provide the policy of a project into a failure of the job instead of a skipped test — a security job that goes green because it skipped what it had to check is not a security job. The same job runs the **lifecycle** of a run of the agent **together**: the real runtime, the real checkpointer of SQLite, the real launcher and the real sandbox, with a deterministic model — a turn, the durable handoff of its scope, the interruption of the turn, the reopening of the checkpoint of the thread, the recovery that does not start a second agent before the first scope is confirmed stopped, and the stop that confirms every scope. The pieces of the protocol only work together, and a fake for every one of them proves that every one of them works alone. The lifecycle has its own **step** of that job, its own flag (TEN_X_CHAT_AGENT_ACCOUNT_LIFECYCLE_E2E=1) and its own trees: a checkout of the suite and a **linked worktree** of it — the workflow of an Issue never works in the checkout of the user, and the git of the repository owns the worktrees. The launcher **approves** that worktree (`agent-account apply`) before the scenarios run: a tree the launcher does not approve is a tree nobody prepared for the account. The scenarios run in a **project of their own** (TEN_X_CHAT_SANDBOX_E2E_PROJECT), and their fixtures live **outside the temporary directory**: the namespace of the launcher has a private /tmp, and a fixture there would be invisible for the wrong reason. The fixtures are the project of the run, another project next to it (never applied), a file of the host outside every project and a **positive control** (a file of the project the agent does read) — without it a negative scenario would prove nothing, because a command that reads nothing at all would pass every one of them. The checkout of the developer is never written to. See [docs/coding-agent.md](docs/coding-agent.md)
- **The development workflow** (`src/workflow/`): the loop of one Issue — the Issue is read, **Git** creates the worktree of the workflow (`src/workflow/worktree.ts`, `git worktree` under `TEN_X_CHAT_WORKSPACE`), the **DeepAgents** runtime implements the change (`src/coding-agent/deepagents.ts`), the review pipeline judges it, the findings go back to the agent, until the review approves it or the workflow blocks. It is **opt-in**: no other command changes because of it, and **no external runtime is required** — Orca is gone, Git owns the worktrees and the agent is a library of the project. 10x-chat owns the state (`~/.10x-chat/workflows/<id>/`, `0700`/`0600`, atomic writes — a listing that cannot be read is an error and never an empty store, and the file of the events refuses the links of the store and keeps its `0600`) and the transitions (`src/workflow/transitions.ts`) — every step is persisted before the next one starts, so an interrupted workflow is inspected (`status`), continued (`resume`) and stopped (`stop`) without losing its evidence. The gates of a completion are strict: every step of the review passed, the verdict is `APPROVE`, the head of the worktree did not move under the review, and the Issue is still the version the workflow started with — anything else is `blocked`, never a success. **The identity of a worktree is proved, not assumed**: the common directory of its git against the repository of the record, the branch of the workflow, the host of the remote, the path must not be the checkout of the user, the checkout must be clean and the head must be the commit of the base it was created from — a worktree that does not pass the proof is refused. One worktree per workflow: the directory of the worktree carries the id of the workflow as its owner mark, and a worktree of another workflow is never adopted. The agent works in the worktree of the workflow and nowhere else: the root of the project of the agent is the worktree and the agent may not move it. The **root of the worktrees is private** (`0700`, brought back on every use — the mode of `mkdir` is the mode of a directory it creates), and a root that belongs to another user, a link in its place or a parent that the others **or the group** of the developer may write is refused. The helper of both (`src/core/private-dir.ts`) is the same one that keeps the directory of the checkpoints of the agents private. **The branch belongs to the workflow, not to the Issue**: it is `10x-chat/<workflow-id>`, so two runs of one Issue never share a branch and never share a worktree — the second run starts at the commit it asked for, and the branch of the run that is over is never reset. **A blocked workflow is not a stopped workflow**: the state of the business and the state of the processes are two different things, and the worktree of a blocked workflow is never taken over — the scopes of its agent are asked, a running scope is stopped and confirmed, and a scope that is unknown refuses the takeover. **The removal of a worktree is a removal of a directory**: the changes that are not committed, the files that are not tracked and the files that the git ignores are read before the removal (`git status --porcelain --ignored`), and a worktree that holds any of them — or whose state cannot be read — is left alone. The workflow never cleans, resets or stashes the work of the developer.
- **The ledger of the external operations** (the replay safety of a workflow): every side effect of the workflow — an `agent-turn`, a `review` — has an identity (`${id}:${kind}:${iteration}:${sequence}`) and a state (`intent` → `started` → `completed`, or `unknown`), and the **intent is written down before the side effect starts**: an operation that is known to be finished is reused, one that never reached its side effect (`not_submitted`) may be asked again with the same identity, and one that may have reached it (`unknown`) is **never asked again** — a blind retry would do the work twice. A retry is a **new** operation with the next sequence, never the same one. The invocation id (`${id}-i<n>`, `${id}-i<n>-<seq>`) is the key the runtime knows a turn by, so a replay reaches the same turn and not a new one. The movement of the head of the worktree is the proof that a turn may have run: a turn whose worktree moved is not submitted again on its own — the workflow blocks and names it, and a human decides. The **changes that were never committed are work as well**: a head that did not move does not prove that the turn changed nothing, so a dirty worktree blocks the recovery and the changes are not removed — a human commits them (the review reads the committed state only) or removes them. The **files that the git ignores are work as well**: `git status --porcelain` does not name them, and a file that no review reads is a state that a retry inherits — the recovery reads the worktree with `--ignored` (`lossy()` of `src/workflow/git.ts`), and the names are read NUL separated (`-z`): a name with a space or a newline in it is a name and not a line of a text. The **reads of the recovery are fail-closed**: a head that cannot be read, an empty head and a status that failed are doubts and not proofs — the workflow **blocks** and no second agent starts in a worktree whose state nobody could prove. A **stop is confirmed, not announced**: the ids of the scopes of the runs of the agent are written down while the turn runs, and a stop of a workflow that nobody works on asks the launcher about them — a scope that is stopped confirms the stop, a scope that is running is stopped and the state after the stop is the evidence, and a scope that is unknown (or a launcher that cannot be asked) leaves the workflow **blocked** instead of `cancelled`: a cancelled workflow that lied about the agent is worse than a blocked one. The **recovery reconciles the scopes before it asks again**: a clean worktree does not prove that the agent is stopped, so the scopes of the interrupted turn are asked and stopped first, and a scope that cannot be asked blocks the workflow — a second agent never starts in a worktree that another agent may still work in. The **state of a scope is the state of that scope**: one operation of the agent holds many scopes (every run of the agent has its own), they are stopped one by one, and the record keeps the scopes that were confirmed stopped (`stoppedScopes`) — the proof that one scope is over is never the proof that another one is, and a scope that is not in that list is asked again, never skipped.

## Pre-Commit Checklist

Run all steps before every commit. CI will fail if any step fails.

```bash
bun run typecheck                          # 1. TypeScript type check (tsc --noEmit)
bun run lint                               # 2. Lint + format (biome)
bun run knip                               # 3. Unused dependencies (knip)
bun run test                               # 4. Unit tests (vitest)
bun run build                              # 5. Production build (tsc)
```

The end-to-end scenarios of the CLI flows run in CI as well:

```bash
bun run test:e2e                           # CLI flows; the live provider scenarios are opt-in
TEN_X_CHAT_E2E_PROVIDERS=1 bun run test:e2e   # live provider scenarios (needs a logged-in profile)
TEN_X_CHAT_E2E_CHATGPT_USE=1 bun run test:e2e   # live scenario of the ChatGPT backend of chatgpt-use
TEN_X_CHAT_E2E_NOTEBOOKLM=1 bun run test:e2e     # live scenario of the knowledge provider
```

If biome reports fixable issues:

```bash
bun run lint:fix                            # auto-fix lint + format
```

## Release Flow

```bash
# 1. Bump version in package.json
# 2. Commit with descriptive message
git add -A && git commit -m "feat: ..."
# 3. Tag and push — CI publishes to npm on tag
git tag v<version>
git push origin main --tags
```

CI pipeline (GitHub Actions): checkout → install → typecheck → lint → **test** → **test on node** (the real checkpointer of SQLite, which Bun cannot load) → end-to-end → build → publish to npm → GitHub Release. The live provider scenarios are a separate, opt-in workflow (`.github/workflows/e2e.yml`) that needs a runner with a logged-in profile.

## The external CLIs

The browser belongs to `chatgpt-use` (and to `chrome-use`): 10x-chat starts no browser, keeps no profile and drives no page. The tested versions of `chatgpt-use`, `chrome-use` and `notebooklm`, the capability audit, the upgrade process and the decision per consumer of the old browser runtime are in [docs/external-clis.md](docs/external-clis.md). The Camoufox/Firefox measurement of the old runtime is historical ([docs/refactor-3-8-camoufox.md](docs/refactor-3-8-camoufox.md), [docs/refactor-4-9-camoufox-production-readiness.md](docs/refactor-4-9-camoufox-production-readiness.md)).

## Config

`~/.10x-chat/config.json` — user preferences (default provider, model, timeout, credential storage, ChatGPT Project).

The order of the settings (CLI flag > config file > built-in default), the rules of the sessions and the migration of the keys of a previous version (`headless`, `profileMode`, `providerKeys` and `proxy` are dropped, and refused when they are written) live in [docs/config-contract.md](docs/config-contract.md). A broken config file is an error, not a fallback — only a *missing* file falls back to the defaults.

## Data

`~/.10x-chat/sessions/<uuid>/` — per-session metadata, prompt bundle, captured response.
`~/.10x-chat/profiles/` — left over from the browser runtime; no longer read.
`~/.10x-chat/secrets.json` — the credentials of the user (mode 600, never in the config file); the file store is the fallback of the system keyring.
