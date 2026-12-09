# 10x-chat

> Chat with web AI agents (ChatGPT) from your terminal, through your logged-in browser.

10x-chat drives the [`chatgpt-use`](https://github.com/gazon1/chatgpt-use) CLI, which owns the window of ChatGPT and the login of your Chrome. 10x-chat never starts a browser of its own: it bundles the prompt with the file context, hands it over and reads the answer. The same goes for NotebookLM, which is driven through its own CLI.

## Use with OpenClaw

Paste this into your [OpenClaw](https://openclaw.ai) chat to install as a skill:

```text
https://raw.githubusercontent.com/gazon1/10x-chat/refs/heads/main/skills/10x-chat/SKILL.md
```

## Prerequisites

| Requirement | Version |
|---|---|
| Node.js | ≥ 22 (or Bun ≥ 1.3) |
| OS | Linux x86_64/arm64 — the supported platform (see the note below) |
| `chatgpt-use` | ≥ 0.1.0, < 0.2.0 (tested with 0.1.0) |
| `chrome-use` | ≥ 1.5.0, < 1.6.0 (tested with 1.5.296) |
| `notebooklm` | ≥ 0.8.0, < 0.9.0 (tested with 0.8.6) — only for `10x-chat knowledge` |

> [!NOTE]
> **Linux only.** The lock that guards the secrets store is an **abstract unix socket**, and only the kernel of Linux provides one. On macOS and Windows every command that touches the store fails with `The lock of 10x-chat is an abstract unix socket — it works on Linux only.`

The external CLIs are yours: 10x-chat installs no browser and downloads nothing. `10x-chat doctor` checks all three in one run — the executable, the version, the flags and the login.

## Install

```bash
npm install -g @gazon1/10x-chat
```

The published package contains the compiled CLI — no TypeScript build, no devDependencies and no `postinstall` step on install.

> [!NOTE]
> The fork is published under the scoped name `@gazon1/10x-chat`: the unscoped `10x-chat` on npm belongs to the upstream project, which still ships the integrations that were removed here.

## Quick Start

```bash
# 1. One-time setup of the ChatGPT CLI (writes its auth token)
10x-chat login

# 2. Check that everything is in place
10x-chat doctor

# 3. Send a prompt
10x-chat chat -p "Explain this error" --provider chatgpt

# 4. View session history
10x-chat status
```

> [!TIP]
> Bun starts the CLI faster: `bun run src/bin/cli.ts …` in a checkout, `bunx` for a published package.

## The external CLIs

10x-chat is the glue; the integrations are external programs:

| CLI | What it owns |
|---|---|
| `chatgpt-use` | the ChatGPT session, the login and the answer |
| `chrome-use` | the Chrome of the user — the profile, the cookies and the Cloudflare challenge |
| `notebooklm` | the notebooks, their sources and the grounded answers |

The tested versions, the capability inventory of every CLI and the upgrade procedure are in [docs/external-clis.md](docs/external-clis.md).

```bash
10x-chat doctor              # every CLI: installed? version? flags? logged in?
10x-chat doctor --no-chrome  # skip the check of the Chrome connection
```

The doctor asks no model, changes no notebook and touches no page.

## Proxy

10x-chat has no proxy setting any more — the browser runtime that carried it is gone. The proxy of each integration is configured where that integration lives:

| Integration | The proxy |
|---|---|
| ChatGPT | the setting of Chrome — `chrome-use` drives that Chrome |
| NotebookLM | the environment of the `notebooklm` CLI (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) |

A `proxy` section in the config file of an older version is read, validated and **dropped**; the file is migrated. A `config set proxy …` is **refused** with an explanation instead of being ignored.

## Secrets

The credentials of the user live in the **system keyring** (the Secret Service of
the desktop session) or, as a fallback, in `~/.10x-chat/secrets.json` (`0600` on
Unix). The config file holds the settings of the run, never a credential.

```bash
10x-chat secrets set <name>      # asks for the value, input hidden
10x-chat secrets list             # the names — never the values
10x-chat secrets remove <name>

10x-chat config show              # stored config + effective non-secret state
```

The backend of the store is chosen by `credentialStorage` (`auto`, `keyring`, or
`file`); `TEN_X_CHAT_CREDENTIAL_STORAGE` overrides it. The ChatGPT backend needs
no credential at all: it runs against the logged-in session of the browser.
Details in [docs/secrets.md](docs/secrets.md).

## Login and sessions

`login` runs the one-time setup of `chatgpt-use`; `login --status` reports which
Chrome profile is signed in to ChatGPT and which account that profile holds.

```bash
10x-chat login             # chatgpt-use init
10x-chat login --status    # which Chrome profile is signed in
```

- The login lives in the Chrome of `chrome-use` — 10x-chat keeps no profile of its own.
- A Cloudflare challenge is solved by the user in the window of Chrome that is already open.
- Every run writes its own session (`meta.json`, `bundle.md`, `response.md`) into `~/.10x-chat/sessions/<uuid>/`; `status` lists them, `session <id>` shows one.

### The sessions of a run

A **session** is a named group of tabs in the Chrome of the user, and it is the only isolation there is:

- a **review** gives every stage of one run the same session — the name is `10x-review-<runId>-i<issue>`, so two Issues are two groups of tabs. A session is tabs, not a conversation: every stage starts its own chat (see *Conversation reuse* below);
- `review --chatgpt-session <name>` overrides the name;
- a run without an Issue uses the shared `chatgpt-web` session;
- the sessions are visible to the user: `chrome-use session list`.

The **concurrency of ChatGPT stays 1**: the sessions isolate, they do not parallelize.

## Conversation reuse

There is none: the `chatgpt-use` backend cannot continue a conversation, so every run starts a new chat. `--new-chat` is kept as an accepted no-op.

The conversations of an older version stay in `~/.10x-chat/conversations.json` — they are neither read nor written any more.

## Models

The model is chosen in this order: `--model` → `defaultModel` of the config file → the default of the backend (`Pro`).

```bash
10x-chat config set model Pro
10x-chat chat -p "…" --provider chatgpt --model Instant
```

The model is passed to `chatgpt-use ask --model`. 10x-chat never opens the model picker of ChatGPT: the page belongs to the CLI.

The timeout of a chat is `--timeout` → `defaultTimeoutMs` of the config file → 30 minutes. Pro and Thinking need minutes, not seconds.

The full practical guide — the login, the models, the sessions, the timeouts — is in [docs/usage.md](docs/usage.md).

## Backends

A prompt reaches a provider through a **backend** — a program that answers it
instead of a browser. The ChatGPT backend drives the
[`chatgpt-use`](docs/chatgpt-use-backend.md) CLI, which owns the window of
ChatGPT: no browser is started by 10x-chat, and the login lives in the browser
of `chatgpt-use`.

**It serves the plain ChatGPT chat** — `chat --provider chatgpt` needs no
`--backend`:

```bash
10x-chat chat -p "Explain this"                          # the ChatGPT backend
10x-chat chat -p "Explain this" --backend chatgpt-use    # the same run, named
```

It is the **only** implementation of the chat: there is no browser path that a
flag could select. The capabilities of the backend are in
[docs/capability-matrix.md](docs/capability-matrix.md).

## Commands

### `login [provider]`

Set up the login of a provider — the browser belongs to `chatgpt-use`.

```bash
10x-chat login            # the one-time setup of chatgpt-use
10x-chat login --status   # which Chrome profile is signed in
```

### `doctor`

Diagnose the external CLIs — installed, version, flags, login. Read-only: no
model is asked, no notebook is changed.

```bash
10x-chat doctor
10x-chat doctor --no-chrome
10x-chat doctor --timeout 30000
```

### `chat`

Send a prompt to an AI provider through its backend.

```bash
10x-chat chat -p "Review https://github.com/owner/repo/pull/42 (base <sha>, head <sha>)" --provider chatgpt
10x-chat chat -p "Debug this error: <paste the output>" --provider chatgpt
10x-chat chat -p "Explain this" --dry-run              # Preview bundle without sending
10x-chat chat -p "Explain this" --copy                  # Copy bundle to clipboard
10x-chat chat -p "Long task" --timeout 1800000
```

| Flag | Description |
|------|-------------|
| `-p, --prompt <text>` | **(required)** The prompt to send |
| `--provider <name>` | Provider: `chatgpt` (default: config) |
| `--model <name>` | The model of the request (e.g. `Pro`) |
| `-f, --file <paths...>` | Files/globs to bundle as context |
| `-a, --attach <paths...>` | Images/files to upload as attachments |
| `--copy` | Copy bundle to clipboard instead of sending |
| `--dry-run` | Preview the bundle without sending |
| `--timeout <ms>` | Response timeout in milliseconds (default: 1800000 for ChatGPT) |
| `--backend <name>` | Backend instead of the default of the provider: `chatgpt-use` — see [docs/chatgpt-use-backend.md](docs/chatgpt-use-backend.md) |
| `--new-chat` | Start a new conversation (the backend always does) |

### `review`

Run the review pipeline over a pull request or a branch. The reviewers read the
change on GitHub; the pipeline never publishes to GitHub.

```bash
10x-chat review --pr 42 --issue 17
10x-chat review --pr 42 --profile deep --out review.md
```

| Flag | Description |
|------|-------------|
| `--pr <number>` | The pull request to review (the metadata comes from the `gh` CLI) |
| `--issue <number>` | The Issue that governs the change (its requirements are read from the `gh` CLI) |
| `--base <ref>` / `--head <ref>` | The comparison (default: the default branch of `origin` → `HEAD`) |
| `--backend <name>` | The backend that answers (default: `chatgpt-use`) |
| `--model <name>` | The model the reviewers use |
| `--profile <name>` | `quick`, `standard`, `deep`, `critical` — or a profile of your own |
| `--timeout <ms>` | The timeout of a request |
| `--chatgpt-session <name>` | The ChatGPT session of the run (default: one session of its own for the Issue) |
| `--out <file>` | Write the report to a file as well |

The pipeline, its profiles and its verdict are in [docs/review-pipeline.md](docs/review-pipeline.md).

The packaged profiles and prompts are read-only defaults. To change one,
materialize it in your home first:

```bash
10x-chat review init                      # copy every packaged profile and prompt
10x-chat review prompts reset correctness # restore one packaged prompt
10x-chat review profiles list              # every definition, with its source
```

A repository can carry its own definitions in `.agents/10x-chat/review/` and
its own agent skills in `.agents/skills/`. The definitions of a repository are
**not** read by default: pass `--project-config` to a review or to a listing
command, and they may only **add** definitions — a repository never replaces
a packaged or a user one, and it never switches the verification or the
advisory assessment off. Your home wins over the packaged default. See
[docs/review-custom-pipelines.md](docs/review-custom-pipelines.md).

The prompts are measured against a small, versioned corpus of changes with
known defects. The unit tests of the corpus are offline and deterministic; the
measurement of the model is a separate, manual run:
[docs/review-evaluation.md](docs/review-evaluation.md).

### `knowledge`

NotebookLM as a **knowledge provider** — notebooks, sources and grounded
answers. The `notebooklm` CLI of [notebooklm-py](https://github.com/teng-lin/notebooklm-py)
owns the login and the credentials; 10x-chat never sees them.

```bash
pipx install notebooklm-py
notebooklm login

10x-chat knowledge status --json
10x-chat knowledge notebooks list --json
10x-chat knowledge notebooks create --title "Project research" --json
10x-chat knowledge sources add --notebook <notebook-id> --url https://example.com/article --json
10x-chat knowledge sources list --notebook <notebook-id> --json
10x-chat knowledge sources refresh --notebook <notebook-id> --source <source-id> --json
10x-chat knowledge ask --notebook <notebook-id> --question "Extract key decisions and risks" --json
```

| Flag | Description |
|------|-------------|
| `--json` | Machine-readable output — the versioned envelope and nothing else |
| `--profile <name>` | The profile of `notebooklm-py` to use |
| `--timeout <ms>` | The deadline of the operation (default: 120000) |

See [`docs/knowledge.md`](docs/knowledge.md).

### `status`

List local 10x-chat CLI sessions.

```bash
10x-chat status              # Last 24 hours
10x-chat status --hours 72   # Last 3 days
```

### `session <id>`

View details of a specific session.

```bash
10x-chat session <id> --render   # Pretty-print the response
```

### `config`

View or modify configuration (`config show` prints the stored config plus the
effective non-secret state).

```bash
10x-chat config show
10x-chat config set provider chatgpt
10x-chat config set model Pro
10x-chat config set timeout 600000
10x-chat config set credential-storage keyring
10x-chat config set chatgpt-project chatgpt-use
10x-chat config unset chatgpt-project
```

The order of the settings (CLI flag > config file > default) and the rules of
the config file are documented in [docs/config-contract.md](docs/config-contract.md).

### `secrets`

Store credentials outside of the config file — see [Secrets](#secrets).

```bash
10x-chat secrets list
10x-chat secrets set corp-proxy
10x-chat secrets remove corp-proxy
```

### `skill`

Manage the agent integration skill (for Codex, Claude Code, etc).

```bash
10x-chat skill install   # Install SKILL.md to ~/.codex/skills/
10x-chat skill show      # Display SKILL.md content
10x-chat skill list      # The skills of the repository (.agents/skills/), if it has any
10x-chat skill show <name> # Display one of them
```

### `workflow`

Run the development workflow of a GitHub Issue — Git creates an isolated
worktree, a coding agent works in it, the review pipeline judges the change. See [docs/workflow.md](docs/workflow.md).

## File Bundling

The `--file` flag accepts globs. Files are assembled into a markdown bundle sent as the prompt:

```bash
10x-chat chat -p "Review these" --file "src/**/*.ts" "!src/**/*.test.ts"
```

Security-sensitive files (`.env*`, `*.pem`, `*.key`, etc.) are automatically excluded.

The skill's playbooks do not use it: a reviewer that receives a pasted diff cannot see the surrounding code, the conventions or the CI run. They get the GitHub coordinates instead — repository URL, pull request URL, commit SHAs — and read the code themselves. Nothing is attached either: the pipeline commits and pushes the branch to `origin` before the review, because a reviewer can only read what is on GitHub.

## Data Layout

```text
~/.10x-chat/
├── sessions/
│   └── <uuid>/
│       ├── meta.json        # Session metadata
│       ├── bundle.md        # Prompt bundle sent
│       └── response.md      # Captured response
├── reviews/<id>/            # The record of a review run
├── requirements/            # The baseline of the Issues
├── review/                  # Your own profiles and prompts (review init writes them)
│   ├── profiles/*.yaml
│   └── prompts/*.yaml
├── conversations.json       # Left over from an older version — no longer read
├── profiles/                # Left over from an older version — no longer read
└── config.json              # User configuration
```

`TEN_X_CHAT_HOME` moves the whole directory.

## Agent Integration

10x-chat includes a `SKILL.md` for AI coding agents. Install it with:

```bash
10x-chat skill install
```

This lets agents like Codex or Claude Code use 10x-chat to ask ChatGPT for a second opinion for cross-validation, code review, or debugging help.

The skill ships four playbooks next to `SKILL.md`: `workflows/pr-review.md` (independent role-specific reviewers, a finding schema, verification and a final verdict), `workflows/helix-development.md` (gated checkpoints with acceptance criteria and evidence), `workflows/idea-adoption.md` (an external source turned into reuse-first decisions, a plan and approved Issue drafts) and `workflows/project-context.md` (a reusable brief of the repository). The first two end in the shared report format in `workflows/report-format.md`.

The pipeline is: commit → push the branch → open the pull request → ask the reviewer, with the pull request number and URL in the prompt. The reviewer reads the repository on GitHub itself; no files are sent to the provider.

The publication steps happen **only with the user's word** — a request to review something is not a request to publish it. The playbooks keep the read-only review and the publication apart, so an agent that follows them never pushes without permission.

## Supported Providers

| Provider | Status | URL |
|----------|--------|-----|
| ChatGPT | ✅ chat | chatgpt.com |
| NotebookLM | ✅ knowledge (not a chat provider) | notebooklm.google.com |

A provider that stops answering is usually a changed contract of the CLI behind it — run `10x-chat doctor`.

## Troubleshooting

| Symptom | What to do |
|---|---|
| `chatgpt-use is not installed` | install the CLI — the version range is in [docs/external-clis.md](docs/external-clis.md) |
| `No Chrome profile is connected to chrome-use` | start Chrome with the chrome-use extension — `chrome-use reconnect` re-binds it |
| `Not logged in` although you logged in | the session expired — `10x-chat login` again; `login --status` shows the state |
| `The request was refused: busy` | another request holds the ChatGPT account — the concurrency is 1 by design, wait for it |
| `Invalid config file …` | the config file is broken — it is an error, not a fallback; fix or delete `~/.10x-chat/config.json` |
| `The key "headless" is gone` | the browser runtime was removed — the settings of the browser live in `chatgpt-use` now |

## Development

```bash
bun install
bun run dev login            # Run CLI in dev mode
bun run typecheck             # Type check
bun run lint                  # Lint
bun run knip                  # Unused dependencies and files
bun run test                  # Unit tests
bun run test:e2e              # End-to-end scenarios (CLI flows; the live scenarios are opt-in)
bun run build                 # Build for production
```

The live scenarios need a logged-in account:

```bash
TEN_X_CHAT_E2E_CHATGPT_USE=1 bun run test:e2e   # the chatgpt-use backend
TEN_X_CHAT_E2E_PROVIDERS=1 bun run test:e2e      # the chat round trip
TEN_X_CHAT_E2E_NOTEBOOKLM=1 bun run test:e2e     # the knowledge provider
```

The result of the last full check run — and the exceptions that are documented on purpose — is in [docs/verification.md](docs/verification.md).

## Publishing

Releases are automated via GitHub Actions. Push a version tag to publish:

```bash
npm version patch   # or minor / major
git push --follow-tags
```

Requires `NPM_TOKEN` secret in the GitHub repository settings.

> [!NOTE]
> The fork is published as the scoped package `@gazon1/10x-chat`, because the unscoped `10x-chat` on npm belongs to the upstream project. The release workflow builds `dist/` and publishes it before creating the GitHub Release.

## Disclaimer

This project is provided **for research and educational purposes only**. It
automates web interfaces that may be subject to the terms of service of the
respective providers. You are solely responsible for how you use it, including
compliance with any applicable terms, and you use it at your own risk.

## License

MIT © Mike Chong (upstream) — this fork is maintained by gazon1. See [LICENSE](./LICENSE).
