# AGENTS.md — 10x-chat

> Chat with web AI agents from the terminal via Playwright browser automation.

## Quick Orientation

| Path | What |
|------|------|
| `src/providers/` | One file per AI provider (chatgpt, gemini, claude, grok, perplexity, deepseek) |
| `src/providers/registry.ts` | Provider name → config + actions mapping |
| `src/providers/submit.ts` | Shared prompt submission helper (composer → type → send) |
| `src/core/orchestrator.ts` | Single + parallel chat execution (`runChat`, `runChatAll`) |
| `src/core/api-orchestrator.ts` | The same chat through the HTTP API of a provider (`runApiChat`) |
| `src/backend/contract.ts` | The provider-independent backend contract (`AiBackend`: `ask`/`status`/`resume`/`cancel`) |
| `src/backend/fake.ts` | The deterministic backend of the tests (`createFakeBackend`) |
| `src/backend/chatgpt-use.ts` | The ChatGPT backend, driven by the `chatgpt-use` CLI (see [docs/chatgpt-use-backend.md](docs/chatgpt-use-backend.md)) |
| `src/backend/registry.ts` | Backend name → backend mapping, the injection point of the contract |
| `src/transport/http.ts` | The shared HTTP client of the API transports (honors the effective proxy) |
| `src/providers/api/` | The API transports of the providers (`registry.ts` maps a provider to its transport) |
| `src/core/failures.ts` | Bot-challenge detection, failure kinds (`antibot`/`unauthorized`/`unavailable`) |
| `src/core/polling.ts` | `pollUntilStable` — waits for streamed response to stop changing |
| `src/core/conversations.ts` | Conversation reuse per git repo + branch: URL extraction, git context, `~/.10x-chat/conversations.json` |
| `src/core/bundle.ts` | Assembles prompt + file context into a markdown bundle |
| `src/pipeline/` | The review pipeline: context, findings, verification, report — no Playwright, no provider modules ([docs/review-pipeline.md](docs/review-pipeline.md)) |
| `src/workflow/` | The development workflow: state, store, transitions, orchestration — the loop of an Issue ([docs/workflow.md](docs/workflow.md)) |
| `src/orca/` | The narrow adapter of the Orca CLI: the worktrees and the agents ([docs/workflow.md](docs/workflow.md)) |
| `src/knowledge/` | The knowledge seam: the `KnowledgeProvider` contract and the NotebookLM provider — no Playwright, no browser ([docs/knowledge.md](docs/knowledge.md)) |
| `src/browser/manager.ts` | Browser launch: shared (daemon), shared-persistent (login), isolated modes |
| `src/browser/daemon.ts` | Long-running Chromium server for cross-invocation reuse |
| `src/browser/state.ts` | `saveStorageState` / `loadStorageState` for cookie persistence |
| `src/cli/` | Commander subcommands: chat, login, status, config, secrets, skill, migrate, review, workflow, knowledge |
| `src/types.ts` | Core types: `ProviderName`, `ProviderConfig`, `ProviderActions`, `ChatOptions` |
| `src/secrets.ts` | The secrets store: named values in the system keyring or in the file (`0600` on Unix) |
| `src/keyring.ts` | The adapter of the system keyring (Linux: the Secret Service) |
| `src/core/credentials.ts` | The proxy and the provider keys of this run (store first, environment second) |
| `src/session/` | Session storage (metadata, bundles, responses) |
| `tests/` | Vitest unit tests |
| `tests/e2e/` | End-to-end scenarios: CLI flows (always) and live provider round trips (opt-in) |
| `docs/verification.md` | The result of the last full check run and the documented exceptions |
| `docs/secrets.md` | The secrets store: CLI, permissions, backup, rotation |
| `docs/usage.md` | Practical setup: proxy, models, headless/Xvfb, conversation reuse |
| `docs/playwright-inventory.md` | The consumers of the browser runtime and the migrate/retain decision per provider |

## Architecture

```text
CLI (Commander)
  └── orchestrator.ts
        ├── bundle.ts          ← assemble prompt + files
        ├── browser/manager.ts ← launch browser (shared daemon or persistent)
        ├── provider.isLoggedIn()
        ├── provider.submitPrompt()
        └── provider.captureResponse() ← pollUntilStable()
```

## Adding a New Provider

1. Create `src/providers/<name>.ts` with `ProviderConfig` + `ProviderActions`
2. Add the name to `ProviderName` union in `src/types.ts`
3. Register in `src/providers/registry.ts`
4. Export from `src/providers/index.ts`
5. If Cloudflare-protected: set `botProtected: true` in config; if the provider only
   works in a visible browser: set `requiresHeaded: true`

Provider actions implement:

- `isLoggedIn(page)` — detect auth state
- `selectModel?(page, model)` — optional; switch model/mode via the provider's UI picker before sending
- `submitPrompt(page, prompt)` — type and send
- `captureResponse(page, opts)` — poll until stable, return text + markdown

## Key Patterns

- **requiresHeaded**: A provider that only works in a visible browser runs headed — the
  decision comes from `ProviderConfig`, not from a list of provider names
- **botProtected**: A Cloudflare challenge is a state of its own (`src/core/failures.ts`),
  not "not logged in": the user is asked to solve it in the window that is already open
  (one attempt, 120 s), and the clearance cookie is saved for the next run
- **One session check**: `checkProviderSession()` — chat, research, image, delegate and
  history all go through it, so a challenge is solved and the session is saved everywhere;
  only a shared run writes `storage-state.json` (`BrowserSession.sharedState`) — an isolated
  or named profile keeps its cookies in its own directory
- **A challenge that appears during the check**: `checkSession()` asks the page for a challenge
  again after `isLoggedIn()` answered "not logged in" — most providers report a late interstitial
  as a lost session, and it must stay an antibot failure, not an `unauthorized` one
- **Failure kinds**: `antibot` / `unauthorized` / `unavailable` — `failureKind()` and
  `failureHint()` turn them into a message the user can act on; `printFailureHint()` prints
  it in every command
- **Shared profile mode** (default): All providers share `~/.10x-chat/profiles/default/storage-state.json`
- **Browser daemon**: `chromium.launchServer` persisted to disk for cross-CLI reuse
- **Tab ref-counting**: Multiple CLI invocations share one Chromium; last tab stops the daemon
- **Force-click**: Some providers need `click({ force: true })` to bypass overlay interception
- **Secrets**: credentials live in the secrets store — the system keyring (the Secret Service of the
  desktop session) or, as a fallback, `~/.10x-chat/secrets.json` (`0600` on Unix), a map of names
  to values. The config file refers to a secret by name (`providerKeys`); the credentials of the
  proxy are the two secrets `proxy.username` and `proxy.password`. The value is never an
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
- **Conversation reuse**: `runChat` opens the conversation stored for the current git repo + branch + provider (`~/.10x-chat/conversations.json`), or a new chat when the provider no longer serves it. The repository is identified by its origin URL, so worktrees and clones of one repo share the chat; without a remote the git common dir is used. `--new-chat` forces a new conversation. Every provider baselines its existing turns in `submitPrompt` so the capture does not return the previous answer
- **Model selection**: Orchestrator calls `selectModel()` before `submitPrompt()` if the provider implements it. Model resolved from `--model` flag → `defaultModel` of the config file → `provider.config.defaultModel` (chat commands only). Gemini supports modes: Fast, Thinking (default), Pro. ChatGPT's current UI has no picker; `selectModel` probes briefly and keeps the current model
- **The transport**: `--transport browser|api` (the browser is the default). The API transport (`src/core/api-orchestrator.ts`) sends the prompt to the HTTP API of the provider with the key of `providerKeys.<provider>` — no browser, no login check, no profile. A capability the transport does not have (attachments, streaming, cancellation) is **rejected**, never ignored. The key never reaches an error message (`redactSecretValues`) — see `docs/transports.md`
- **The `--backend` option**: `chat --backend <name>` runs a chat through a backend of the registry (`src/backend/registry.ts`) instead of a browser — `chatgpt-use` and the `chrome-use-perplexity` POC today. A backend is not a provider and not a transport: `--all`, `--transport` and the browser flags are refused with it. `--new-chat` is accepted (a backend run hands no conversation, so a new chat is what happens either way)
- **The plain ChatGPT chat is served by its backend**: `plainChatBackend()` in the registry maps `chatgpt` → `chatgpt-use`, and `runChat` takes that path unless the run asks for the browser itself (`wantsBrowser()`: `--headed`/`--headless`/`--profile`/`--isolated-profile`/`--save-images`, or `--all`, which passes `providers` down). No other provider is routed this way — a new one is an entry in that map, never "any registered backend". The cost is deliberate: the backend cannot continue a conversation (`conversationReuse: false`), so a stored conversation is named and **kept** (`announceUncontinuableConversation`: the browser path still reopens it) and a request that names one is `rejected` with `not_submitted` — never a silent new chat. The gain is `cancellation: true`, which no browser provider has. Recorded in `docs/capability-matrix.md` and `docs/playwright-inventory.md`
- **The ChatGPT backend**: `src/backend/chatgpt-use.ts` drives the `chatgpt-use` CLI instead of a browser: the CLI owns the window of ChatGPT, its JSON envelope is validated, and the receipt of the CLI (`--request-id`) is the record of a request — an unknown submission state is never a retry. The busy policy: the asks of one process run one after the other, another process is refused by the CLI (`--busy fail`) and becomes a `busy` failure. See [docs/chatgpt-use-backend.md](docs/chatgpt-use-backend.md)
- **The backend contract**: `src/backend/contract.ts` is the provider-independent seam — `ask`, `status`, `resume`, `cancel` over typed requests, responses and failures, without a page, a selector or a session. A failure is never an empty answer: the submission state (`not_submitted`/`submitted`/`unknown`) and the failure kind (`busy`/`unavailable`/`timeout`/`invalid_output`/`cancelled`/`unknown_submission`/`rejected`) say what happened. An empty answer is not a success either — it is `invalid_output`. `runChat(options, { backend })` runs a chat through it instead of a browser. Only the plain ChatGPT chat is migrated so far (`plainChatBackend`); every other provider still runs through the browser — the capabilities of each are in `docs/capability-matrix.md`
- **The review pipeline** (`src/pipeline/`): the owner of a review — it collects the context, asks three isolated reviewers for findings, verifies every finding against the source and writes the report of `skills/10x-chat/workflows/report-format.md`. The reviewers get the **page of the change on GitHub** (the pull request or the comparison of the commits) and never the diff: a pasted diff is a snapshot that also has to fit into the window of the model, a change that is too long is refused by the chat UI. A change that is not on `origin` is refused (`collect-context`), and a repository whose remote is not a URL is the only case that sends a diff. It depends on the backend contract and on the repository only: no Playwright, no provider module. A finding is **not** confirmed because its JSON validates — only the verification pass with evidence confirms it. The verdict is a field of the run (`verdict` of `review.json`) and the exit code of the command: `REQUEST CHANGES` is not a clean exit. The steps have stable ids and their outcomes are persisted in `~/.10x-chat/reviews/<id>/`. Every step carries its wall-clock duration, its bounds, its queue wait and — when it failed — the kind of the failure and whether the request reached the model: the queue wait is stamped by the backend that queues (only it knows when a request reached the front), so `durationMs - queueWaitMs` is the time the provider really worked, and a backend without a queue leaves the field absent instead of claiming zero. The run names its backend, provider and model. The record holds durations, identifiers and outcomes — never a prompt, a diff or a credential. The measurements are the runs themselves: `scripts/review-latency.mjs` reduces them to p50/p95 per size bucket and per stage, and the baseline lives in `docs/review-pipeline.md`. The pipeline never publishes to GitHub. A run has a cost/coverage **profile** (`src/pipeline/profiles.ts`): `quick` (correctness only — the verification and the advisory assessment do not run), `standard` (the full review, and what an omitted profile means), `deep` (the same stages, and no unverified finding of any severity passes the gate) and `critical` (that gate, and the governing Issue is required — a critical run without one is refused at the command line and in `verdictOf`). A profile decides which stages run and how strict the gate is; it never changes a stage, and no profile merges two reviewer roles into one prompt. The stages are **declarative**: `resolveReviewProfile()` (`src/pipeline/stages.ts`) turns a profile of the validated catalog into a frozen plan — the reviewer passes in the order of `coverage.roles`, then the verification, the merge and the advisory assessment — before the first request of the backend, so an unknown profile or a missing prompt fails the run without asking anything. The kinds of a stage are closed and owned by the application (`reviewer`/`verification`/`normalize`/`assessment`): a definition of the catalog selects among them, it never supplies one, and the id of a step is always the id of the application. The gate of the verdict stays out of the stages — `gateOf()` in `src/pipeline/profiles.ts` maps the coverage of a profile to what it may approve, so a profile that does not verify the findings never approves a change. A stage a profile omits keeps its id and is `skipped` with the reason, so the skip is visible and `verdictOf` refuses any run that did not pass every step — which is why `quick`, the only profile that omits a stage, can never approve. `deep` and `critical` run every stage and can approve a change: their strictness is the gate (an *unverified* finding of any severity asks for changes; a confirmed MINOR stays below it), not fewer stages. The profile is written to `review.json` and to the report, and a record without it is read as `standard`. See [docs/review-pipeline.md](docs/review-pipeline.md)
- **The implicit decisions of a review** (`src/pipeline/findings.ts`): besides the defects, every reviewer names what the change decided where the requirements said nothing — the decision, its kind (`behavior_change`/`intended`/`implicit`/`assumption`), the previous behavior or the alternative, the evidence, the consequence, the risk and whether a human has to confirm it. Every one of those fields is required: a decision that leaves one out, or a flag of the human that is not a boolean, is a broken answer and fails the step of the role. The answer of a reviewer must carry the key `decisions`, even when its list is empty: an answer without it did not do the audit and fails the step of the role, a malformed entry fails it too, and two roles that name the same decision name it once (the id of a decision keeps the order of the words and the negation, so a decision and its opposite stay two). A decision is **not** a defect: it is the reading of the reviewers, it is never verified as a finding and it never blocks the merge — the report keeps the two apart in the *Implicit decisions and trade-offs* section. The architecture role is asked one thing more: whether the custom code was needed at all, or whether the existing code, a focused refactoring, the standard library or a dependency of the project would have served better.
- **The answer of a reviewer** (`src/pipeline/findings.ts`): the place of the payload decides which one is the answer, and the number of the entries does not — the answer comes last, and the answer is chosen before it is read: a malformed answer is the answer and it fails the step instead of falling back to an earlier payload. Only the payloads of the top level are read: a payload that is nested in another one is a part of it, and not an answer of its own. A payload that the prose introduces as an example ("for example", "a sample answer", "e.g.") is never the answer, not even when it is the last payload of the text: the word must introduce the payload that follows it — the marker and the payload belong to the same sentence, and a sentence that talks about an example of the problem says nothing about the answer that comes after it. An answer that carries nothing but an example fails the step like an answer that never came; an empty bare list — a pair of brackets in a sentence — answers only when no other payload does. A payload that carries the key of the decisions with a broken list is reported wherever it is: a broken payload does not disappear because another payload answers. The answer of a verifier is chosen by the same rule: a payload that carries more verdicts is not the answer, and a finding confirmed by an example is a finding that nobody verified.
- **The requirements of a review** (`src/pipeline/requirements.ts`): `review --pr <n> --issue <m>` reads the governing Issue through `gh`, hashes its title and its body (SHA-256), and gives the complete current description to the three reviewers and to the verification. The version is compared with the baseline of the last completed review (`~/.10x-chat/requirements/<owner>/<name>/<issue>.json`, owner-only): a changed Issue is named as changed, the Issue is read again after the reviewers ran (`check-requirements`), and a stale run is incomplete and never approves. The baseline moves only when the whole review passed, and a run that observed the Issue earlier never overwrites a newer snapshot — a tie of two observations of the same millisecond keeps the stored one. The read of the Issue has a timeout of its own: a `gh` that never answers must not hang the review. A stored snapshot is read as a baseline only when it agrees with itself: its hash is the hash of its own title and its own body, its moment of observation is a timestamp, and it is the snapshot of the Issue it is stored at. The store is private before every read as well as before every write: the directories are `0700` and the snapshot is `0600`, and it holds no symbolic link — `chmod()` and `readFile()` follow a link, and a link in the store would take the run outside of it. The baseline moves only after the run was written: a review that could not be recorded did not happen, and its Issue was not reviewed.
- **The knowledge seam** (`src/knowledge/`): NotebookLM is a **knowledge provider** — not a `ProviderName`, not a `ProviderActions`, not an `AiBackend` and not a member of the backend registry of the review pipeline. The contract is `KnowledgeProvider` (`src/knowledge/contract.ts`): notebooks, sources, refresh and a question, each with a typed failure (`unavailable`/`unauthorized`/`timeout`/`cancelled`/`rate_limited`/`invalid_output`/`rejected`). The provider drives the `notebooklm` CLI of `notebooklm-py` through the process boundary — no shell, so a title, a URL or a question is an argument and never a command line. The upstream JSON is normalized into the versioned envelope `10x-chat/knowledge/v1`; it is never the public API. The login and the credentials stay in the profile of `notebooklm-py`: the secrets store of 10x-chat never sees them, and the auth probe of `knowledge status` is passive (it never rotates a cookie). A mutation that timed out carries `mayHaveRun` and is never retried blindly. See [docs/knowledge.md](docs/knowledge.md)
- **The development workflow** (`src/workflow/`): the loop of one Issue — the Issue is read, Orca creates a worktree for it, a coding agent implements it, the review pipeline judges the change, the findings go back to the agent, until the review approves it or the workflow blocks. It is **opt-in**: no other command changes because of it, and Orca is not required to use 10x-chat. 10x-chat owns the state (`~/.10x-chat/workflows/<id>/`, `0700`/`0600`, atomic writes — a listing that cannot be read is an error and never an empty store, and the file of the events refuses the links of the store and keeps its `0600`) and the transitions (`src/workflow/transitions.ts`) — every step is persisted before the next one starts, so an interrupted workflow is inspected (`status`), continued (`resume`) and stopped (`stop`) without losing its evidence. The gates of a completion are strict: every step of the review passed, the verdict is `APPROVE`, the head of the worktree did not move under the review, and the Issue is still the version the workflow started with — anything else is `blocked`, never a success. One worker per workflow: the Run is created before the worker, and a worker that is already there is adopted instead of started a second time — even when the answer of the start command was lost: the Run is asked, and the worker that is there is adopted. A worker that has already finished is adopted too: the agent of an interrupted start may have ended before its Dispatch was written down, and a second agent would work in the same worktree. The lost answer of the creation of the Run is the same way: the Runs are asked, and the Run of the objective of the workflow is adopted — but only when it is the only one: two Runs of the same objective are an ambiguity, and the workflow refuses to guess which one is its mailbox. A workflow is resumed with the backend and the model it was started with — the command line still wins, and a backend of the record that is not available is a refusal and not a silent fallback. One worktree per workflow: a worktree of the same Issue is adopted only when its ownership is provable — the mark of the workflow in the comment of the worktree (the workflow writes it when the worktree is created), the record of the workflow that already knows the worktree, or Orca's link of the worktree to the Issue of the workflow with the name and the branch of the Issue; a worktree without such a proof is refused, and two worktrees of the branch of the Issue are an ambiguity that is never guessed. The agent never starts in a checkout with changes that are not committed: the review reads the committed state only — and the worktree is checked again when the review ends, because a change that appears while the review runs was never judged, and the head of the worktree can stay where it is while the worktree gets dirty. The answer of Orca is not the proof of the worktree: a worktree that was just created is checked too — the common directory of its git must be the git of the repository of the Issue, the path must not be the checkout of the user, and the branch must be the branch of the Issue — a branch that cannot be read is a refusal, not a proof. The identity of a checkout is the directory it really is: the git of the checkout resolves the symbolic links, and the main worktree of the repository is the checkout of the user under whatever path names it — a worktree that resolves to it is refused when it is created, when it is adopted and on every run of the record. One registration of the repository in Orca: when the checkout is registered twice, the registration that is the checkout wins, and the ambiguity is refused instead of guessed. The identity of a repository includes its host: a registration of another host is another repository, and the workflow refuses it. The base ref is never guessed: several branches on `origin` and no `origin/HEAD` is a refusal to name `--base`. A checkout without the local branch is not a dead end: the base ref falls back to `origin/<branch>`. A record that cannot be read — a broken JSON, a symbolic link, no permission — is never replaced: the workflow stops with the reason instead of overwriting the evidence. One Issue is one workflow: a second workflow of the same Issue is refused — and a record of the Issue that cannot be read refuses it too, because the broken record may still describe a workflow that runs. The success of the agent is a structural result (`outcome` of the Task or a `worker_done` in the mail) — a terminal state without a result is `unknown` and blocks the workflow. A worker that was stopped is not a worker that failed: the outcome of a stopped Task is `stopped`, and the stop of the workflow owns the outcome — a process that waited for its agent and saw the worker stopped reads the record on the disk again and leaves a workflow that is stopping or over alone, instead of blocking it with the reason "the agent did not finish the task". The review is compared with the commit the worktree started from, not with a ref that may have moved, and every mandatory step of the review must have run — a step that is missing is a step that did not judge the change. Every iteration writes a checkpoint comment in the Orca worktree (the comment of the user is kept) and the report carries the proofs of the implementation: the worktree, the base ref, the full SHAs, the report of the agent, the remaining risks and the checks that were not available. One process per workflow: `start` and `resume` hold the lock of the workflow (the abstract unix socket of `src/core/lock.ts`), `stop` does not — a workflow must be stoppable while another process works on it — and every write of the record is a compare-and-swap under the lock of the state, so a run that finds a different state or a record that another process wrote stops instead of overwriting the other process; the record carries the revision of its write for that. `stop` and the blocking of a failed step read the record on the disk again and change the state of that record, so the identifiers of the other process are never lost. A stop is only a stop when the state of the worker confirms it: a worker that cannot be stopped leaves the workflow `blocked` with the reason. The same rule holds when the Issue changes under the agent: the agent is stopped before the workflow is blocked, because a blocked workflow is terminal and nobody supervises the worker any more — a stop that could not be confirmed is named in the reason of the block. The stop and the start never meet: the stop writes the state `stopping` down before it looks for the workers, and the process that starts an agent reads the state of the record on the disk before the start and after it — an agent that was started in a workflow that is on its way out is stopped again. The ref of the worktree is the one the user named (`--base`), and it is kept in the record of the workflow. The workflow never pushes, never opens a pull request, never merges and never deletes a worktree — the change stays for a human, and an approval of the model is not an approval of a human. The preflight of the runtime is a contract and not a prefix: it must advertise the whole lifecycle of the orchestration (the aggregate contract `orchestration.contract.v1`, or every verb of it) and the worktrees — a runtime that names one verb of the worktrees must name all of them (`worktree.list`, `worktree.create`, `worktree.comment`), and a runtime that names none of them is judged by the family `worktree.*`: the family has to promise the **creation** of a worktree (`worktree.create…`), and the operations of the worktrees are not taken from the names at all — the workflow reads the worktrees of the repository before it creates anything, and a runtime whose worktrees cannot be read is a refusal, not a promise. The message of the mailbox belongs to the Dispatch that names it: a message of another worker of the Run is not the result of this iteration, a message without a Dispatch belongs to nobody that the workflow can prove — only a Run with a single worker may answer it, and a Run with several workers leaves it ambiguous: an ambiguous message never settles an iteration, and a message that arrives late — of the worker of an earlier iteration — never closes the iteration that runs now. The stop reaches a workflow that is over: the workers of its Run are stopped all the same, the state of the workflow does not move, and the reason of the stop is written into the history of the run and into the reason of the block. The approval of the review is bound to the version of the requirements that the review really read (the hash of the review against the hash of the Issue the workflow started with), and the worktree of the record is compared with the worktrees of Orca on every run: the identity of the worktree is proved and not assumed — the id, the path, the branch of Orca, the branch of the git, the common directory of the git against the common directory of the repository that is registered in Orca and the identity of the repository; a worktree that is not there anymore, one that is on another path, one whose branch Orca does not name, one whose checkout belongs to another repository and one whose identity cannot be read are a refusal. One agent works in the worktree: two workers in the Run of the workflow are an ambiguity that is refused, never guessed. The worker of the workflow works in the worktree of the workflow, and the workflow proves it: the checkout the worker names must be the worktree of the workflow — the same directory it really is — and the branch must be the branch of the workflow; a worker that the workflow found and that names neither its checkout nor its branch cannot be identified at all, and it is not adopted. The privacy of the store is enforced before every read and not only after every write: the history of a workflow that was restored with wide permissions becomes private again on the way in, and the file is opened without following a link. The directory of the store is made private before every listing too: the names of the workflows are evidence as well. The identity of a worker comes from what the runtime names — the worktree, the branch and the title of the task of the worker are read from the workers of the Run (`src/orca/client.ts`), and a worker that the workflow refuses is stopped before the workflow is blocked, unless it works provably somewhere else: a blocked workflow is terminal and nobody supervises the worker any more. The corrections go to a worker that received them — the worker whose task carries the title of the corrections is adopted, and a worker of an earlier task that still works in the worktree is stopped, because two agents in one worktree are a change nobody judges. The state of a worker says three different things — stopped, does not work in the worktree any more, unknown — and a worker that succeeded is in the second row and not in the first: the workflow never claims that it stopped an agent that finished on its own. The head of the worktree is compared with the head the agent left behind before the review starts: a commit that appeared between the end of the agent and the start of the review is a change nobody asked for, and it blocks the iteration. The state `stopping` is not a dead end: a `resume` finishes the stop. An unknown list of Orca is a refusal and not an empty list: the adapter throws when the answer of the runtime holds no list at all — a worker or a worktree that is there all the same must be visible, or a second agent starts next to it; a row of a list that cannot be named — a repository or a worktree without an id or a path — is a refusal too, because a worktree that was dropped from the list would be a second worktree for the same Issue; and the field of an answer is read by the priority of the names and not by the order of the keys. The base of the workflow is the remote-tracking ref (`origin/<name>`) and not the local branch, when the base comes from `origin/HEAD`: a change is compared with the base the remote carries. The head the review judged is compared with the head the agent left behind: a review of another commit blocks the workflow — the approval would bind the change to the work of somebody else. The review of an interrupted run is read back instead of judging the change a second time — but only when it judged the same head, the same base, the same version of the requirements and the same reviewer: the binding of the run (its head, its base, the hash of the Issue, the backend and the model) is written down before the review starts, and a run of another reviewer is not the evidence of this one. A blocked workflow is a failure of the command: the code of the exit is 1 — `stop` included, a worker that could not be stopped is not a clean exit — and a workflow that waits for its agent exits with 0. The brief of the agent carries the instructions of the repository (`AGENTS.md` of the worktree) — a rule that says "read AGENTS.md" is not the rule itself, and an `AGENTS.md` that cannot be read is a refusal, not an empty brief. The seams are the Orca adapter (`src/orca/client.ts`), the git of the checkout (`src/workflow/git.ts`), the review, the Issue, the instructions of the repository and the environment of the `gh` CLI. See [docs/workflow.md](docs/workflow.md)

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

CI pipeline (GitHub Actions): checkout → install → typecheck → lint → **test** → end-to-end → build → publish to npm → GitHub Release. The live provider scenarios are a separate, opt-in workflow (`.github/workflows/e2e.yml`) that needs a runner with a logged-in profile.

## Browser runtime

CloakBrowser (a patched Chromium) is the only supported engine — see `src/browser/engine.ts`. The Camoufox/Firefox migration was measured and rejected ([docs/refactor-3-8-camoufox.md](docs/refactor-3-8-camoufox.md), [docs/refactor-4-9-camoufox-production-readiness.md](docs/refactor-4-9-camoufox-production-readiness.md)).

## Config

`~/.10x-chat/config.json` — user preferences (default provider, headless, profile mode, timeout, proxy).

The order of the settings (CLI flag > config file > built-in default), the
rules of the profiles and sessions and the proxy contract live in
[docs/config-contract.md](docs/config-contract.md). A broken config file is an
error, not a fallback — only a *missing* file falls back to the defaults.

## Data

`~/.10x-chat/sessions/<uuid>/` — per-session metadata, prompt bundle, captured response.
`~/.10x-chat/profiles/` — browser profiles (shared default + per-provider isolated).
`~/.10x-chat/secrets.json` — the credentials of the proxy (mode 600, never in the config file); the file store is the fallback of the system keyring.
