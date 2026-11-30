---
name: 10x-chat
description: Ask another AI model (ChatGPT) from the terminal using your logged-in browser — no API key. Use for a second opinion on a bug, cross-model code review, PR review, gated Helix-style development, or grounded questions over your notebooks. Load when the user mentions 10x-chat or asks how to use it.
---

# 10x-chat

10x-chat sends a prompt to a web AI chat through a real, logged-in browser. It is a CLI over the `chatgpt-use` backend — the browser belongs to that CLI, 10x-chat never drives a page itself. The model reads the code itself — from the GitHub coordinates in the prompt, not from files you send it.

## Why it exists

- **No API key, no per-token bill.** It reuses the subscription the user already pays for (ChatGPT Pro, etc.).
- **A different model, not a bigger context window.** The point is a second opinion: a reviewer that did not write the code, a model with different training data, a cross-check before shipping.
- **One command, scriptable.** Output goes to stdout, so it drops into any agent workflow or CI-ish shell script.

Use it when the user says "ask another model", "get a second opinion", "cross-review this", "review this PR", "does this look right", or when you are stuck and a different model's take is worth more than another pass of your own.

## Install

### The skill (for the coding agent)

```bash
npx skills add gazon1/10x-chat --skill 10x-chat -g -y
```

`-g` installs for the user (all projects), `-y` skips prompts. Without `-g` it lands in the current project. Drop `-g` and add `-a claude-code cursor` (or `-a '*'`) to target specific agents. The bundled installer is equivalent for Codex-style layouts:

```bash
10x-chat skill install        # → ~/.codex/skills/10x-chat
```

Manual fallback: copy `skills/10x-chat/` into the agent's skills directory (`~/.agents/skills/`, `~/.claude/skills/`, `.claude/skills/`, or whatever the agent reads).

### The CLI (Linux only)

```bash
npm install -g @gazon1/10x-chat
10x-chat --version
```

The published package contains the compiled CLI — no TypeScript build, no devDependencies and no `postinstall` step on install. The package downloads nothing.

The fork is published under the scoped name `@gazon1/10x-chat`, because the unscoped `10x-chat` on npm belongs to the upstream project.

The CLI drives three external programs: `chatgpt-use` (the ChatGPT backend), `chrome-use` (the browser it drives) and `notebooklm` (the knowledge provider). Their tested versions are in [docs/external-clis.md](https://github.com/gazon1/10x-chat/blob/main/docs/external-clis.md).

## First run — check before you send anything

```bash
10x-chat doctor              # the state of every external CLI, in one run
10x-chat login --status      # which Chrome profile is signed in to ChatGPT
```

- If ChatGPT is **not logged in**, stop and ask the user to run `10x-chat login` (it writes the token of `chatgpt-use`) and to sign in to ChatGPT in the Chrome of `chrome-use`. Never try to type credentials, solve a CAPTCHA, or reuse the user's cookies yourself.
- A Cloudflare challenge is solved by the user in the window of Chrome that is already open — tell the user, don't retry in a loop.

## Core commands

```bash
# The reviewer reads the repository on GitHub itself — point it at the URLs
10x-chat chat --provider chatgpt -p "Review https://github.com/owner/repo/pull/42 (base <sha>, head <sha>). Report only real problems."

# Preview exactly what will be sent (no model is called)
10x-chat chat -p "..." --dry-run

# The review pipeline: three isolated reviewers, a verification, a report
10x-chat review --pr 42 --issue 17 --profile deep

# Grounded questions over your notebooks
10x-chat knowledge ask --notebook <notebook-id> --question "…" --json

# The development workflow of a GitHub Issue (needs the Orca runtime)
10x-chat workflow start --issue 59
10x-chat workflow status <id>
```

Sessions are saved under `~/.10x-chat/sessions/<id>/`; the response is also printed to stdout, so `> review.md` works.

**In the playbooks below, never send files.** Not `--file` (inlined into the prompt) and not `--attach` (uploaded) — the model has GitHub: give it the repository URL, the target (the pull request URL, or the compare URL of a pushed branch) and the commit SHAs, and it reads the code, the conventions and the CI run itself. A pull request is the best entry point but not the only one — a pushed branch is reviewed by its base and head SHA, and a change that is not on `origin` at all is reviewed **locally** by the coding agent itself, because no file is ever attached to make it visible. The push happens when the user asked for that publication: a request to review is not a request to publish. Outside the playbooks, `--file` and `--attach` stay available: an ordinary chat about a local file is a normal use of the CLI.

## Playbooks

Ready-made workflows live next to this file. They are provider-neutral and language-neutral — they work in any repository, with any build system.

| Playbook | File | Use it when |
|---|---|---|
| PR review | [workflows/pr-review.md](workflows/pr-review.md) | The user asks for a review of a PR, a branch, a patch or a diff. |
| Helix-style development | [workflows/helix-development.md](workflows/helix-development.md) | The user asks for a change to be built and gated by checkpoints. |
| Project context brief | [workflows/project-context.md](workflows/project-context.md) | Reviewers or checkpoints need a reusable, evidence-backed understanding of the repository's architecture, constraints, decisions and verification conventions. Optional: if no brief exists, prepare a temporary context summary from the repository's own docs and source. |
| Idea adoption | [workflows/idea-adoption.md](workflows/idea-adoption.md) | The user brings an external source — an article, a proposal, another project's design — and asks what is worth building here and what the Issues should say. Decides per idea (adopt, adapt, refactor first, reuse, no change, defer, reject), plans the smallest change, drafts the Issues and publishes only the approved ones. |
| Shared report format | [workflows/report-format.md](workflows/report-format.md) | The review and development playbooks end in this report shape. |

**The split of the work:** the coding agent inspects and changes the target repository and runs its checks. 10x-chat supplies the independent reviewers and the protocol that turns their answers into a verdict. 10x-chat is a reviewer interface, not a build executor.

**The automated path:** when the work starts from a GitHub Issue and the machine has an Orca runtime, `10x-chat workflow start --issue <n>` runs the whole Helix loop — the Issue, an isolated worktree, a coding agent, the independent review, the findings back to the agent — until the review approves the change or the workflow blocks. `10x-chat workflow status|resume|stop|report` inspects, continues, stops and reports it. It never pushes, never opens a pull request and never merges: the change stays in the worktree for a human. Details: [docs/workflow.md](https://github.com/gazon1/10x-chat/blob/main/docs/workflow.md).

**The reviewers read the repository on GitHub themselves.** Both playbooks hand the model the GitHub coordinates — repository URL, the target (pull request URL or compare URL), commit SHAs — instead of sending files. The pipeline commits and pushes the branch to `origin` first — with the user's word — then asks for the review. `--file` and `--attach` are not used.

**Project context is separate from review conversations.** When a brief helps, follow [workflows/project-context.md](workflows/project-context.md): give every fresh reviewer the same relevant context (with claims marked `CONFIRMED`, `INFERRED`, `UNKNOWN`, or unverified/stale and sourced where possible), but keep their first-pass findings and conversation history independent. Reuse and freshness checks happen before relying on an existing brief; never rewrite project docs or the brief automatically.

Load the playbook file before starting one of these tasks — it carries the reviewer roles, the finding schema, the evidence rules and the report template.

**Which one:** an external source and the question "what of this should we build, and in what Issues?" is the [idea adoption playbook](workflows/idea-adoption.md) — it ends before any code, with approved Issue drafts. Building an approved Issue is [helix-development.md](workflows/helix-development.md); judging a change is [workflows/pr-review.md](workflows/pr-review.md); the `knowledge` provider only feeds a stage here when a source is long or out of reach, and is never required.

## Workflow recipes

### 1. Review a pull request, a branch, a patch or a diff

For a real review, use the [PR review playbook](workflows/pr-review.md). Pick the target first — a pull request is the best entry point, but it is not the only one:

| Target | How you recognise it | How it is reviewed |
|---|---|---|
| An existing pull request | `gh pr view` prints a number | remotely, by the PR number/URL and the base/head SHA |
| A pushed branch, no pull request | the branch is on `origin`, `gh pr view` prints nothing | remotely, by the base/head SHA and the compare URL — **no pull request required** |
| Local changes only | `git status --short` is not empty, nothing pushed | ask whether to publish; if no, the agent reviews the diff locally |
| A patch or diff only | the user pasted a patch or gave a patch file | the agent reviews the patch locally |

Read the state — this block never publishes:

```bash
REPO=<owner>/<name>               # the repository under review
BASE_REF=$(gh repo view --json defaultBranchRef -q .defaultBranchRef.name)   # never assume main
git fetch origin "$BASE_REF" --quiet
git status --short                 # read it — add the paths of the change by name
BASE=$(git rev-parse "origin/$BASE_REF")
HEAD=$(git rev-parse HEAD)
PR=$(gh pr view --json number,url -q '"#\(.number) \(.url)"' 2>/dev/null || echo "")
```

If the repository has no default branch, take the base from the branch the pull request would open (`gh pr view <branch> --json baseRefName -q .baseRefName`), and if there is none, from `git symbolic-ref --short refs/remotes/origin/HEAD`. An empty `BASE_REF` makes the fetch fail with an error that looks like a network problem.

Publication — **only after the user's word**, and only when the change is not on `origin` yet:

```bash
git add <path> …                   # add those paths by name — never everything at once
git commit -m "<message>" && git push origin <branch>
HEAD=$(git rev-parse HEAD)
```

Then ask for the review — the brief carries the PR coordinates, or the compare coordinates when the branch has no pull request:

```bash
10x-chat chat --provider chatgpt --timeout 1800000 \
  -p "You are reviewing a change of https://github.com/$REPO. Read the code on GitHub yourself:
       Repository:   https://github.com/$REPO
       Pull request: $PR
       Compare:      https://github.com/$REPO/compare/$BASE...$HEAD
       Base: $BASE
       Head: $HEAD
     Report only real problems: bugs, security issues, data loss, broken callers, and risky logic without tests. For each finding give file:line, why it is wrong, and the minimal fix. If there are no blocking issues, say so."
```

- The **pull request** is the best entry point — put its number and URL into the prompt. A reviewer that only gets a branch name does not find the change.
- **A pull request is not required.** A pushed branch is reviewed by its base and head SHA; the reviewer opens the compare URL and the commit page itself — leave the `Pull request:` line empty for that target. Do not ask the user to open a pull request just to make the review possible — a PR is a convenience, not a precondition.
- **Local changes and pasted patches are reviewed locally.** The remote reviewers read the repository on GitHub and no file is ever attached, so they cannot see such a change. Ask the user whether to publish it (commit + push) — only after an explicit "yes" — and if the answer is no, or the push is impossible, the agent reviews the diff or the patch itself, in the same roles and the same finding schema; the report then says explicitly that no independent check on GitHub happened.
- **The read-only review and the publication are separate procedures.** A request to *review* is not a request to *publish*: a request that only asks for a review commits and pushes nothing. Ask the user first — *"The change is not on `origin` yet — may I commit and push it?"* — and run the publication block only after the answer.
- **A pull request is opened only with the user's word — and it is optional.** If the user wants one, ask: *"The branch `<branch>` has no pull request — may I open one?"* Only after the answer comes `gh pr create --base "$BASE_REF" --head <branch> --title "<title>" --body "<what changed>"`. Without that answer nothing is created — and the review still runs on the branch.
- **Never commit what you did not read.** Adding everything at once (the all-files flag of `git add`) sweeps in a leftover file, a local config, a `.env` with credentials. Read `git status --short`, add the paths of the change by name, and read the staged diff before the commit.
- **Every run is a new conversation.** The `chatgpt-use` backend cannot continue a chat, so `--new-chat` is a no-op: the run always starts a new conversation (`docs/capability-matrix.md`).
- Only ChatGPT is a chat provider now: the reviewer passes of a review all run through the `chatgpt-use` backend, one provider, one backend. A cross-model second opinion is no longer available; a grounded cross-check goes through the `knowledge` provider (`10x-chat knowledge ask`).
- The reviewer sees what is pushed to `origin`, so the branch must be pushed before asking — when the user asked for the publication. Nothing is attached to the prompt — the reviewer reads the repository itself.

### 2. Second opinion on a failure

```bash
10x-chat chat --provider chatgpt --timeout 600000 \
  -p "In https://github.com/<owner>/<name> (branch <branch>, commit <sha>) the tests fail like this:

<the failing output, pasted into the prompt>

Identify the root cause. Do not propose a rewrite."
```

The reviewer opens the failing file on GitHub itself — paste only the failing output. If the failure is in a state that is not on `origin`, push it first (with the user's word); there is no attachment fallback.

### 3. Cross-validation of a decision

```bash
# Grounded cross-check: the sources of a notebook against the reasoning of the model
10x-chat knowledge ask --notebook <notebook-id> --question \
  "Compare PostgreSQL advisory locks and a Redis lock for this use case. Name the failure mode of each." \
  --json > /tmp/compare.json
```

### 4. Long-form research

`chatgpt-use` has a research mode of its own — a delegation packet with a sourced
summary:

```bash
chatgpt-use ask --mode research --json --request-id <id> --busy fail -- "State of the art in browser automation anti-bot evasion in 2026"
```

## Agent rules

- **Never send files in the playbooks.** No `--file` (inlined into the prompt), no `--attach` (uploaded). Give the model the GitHub coordinates (repository URL, the target — pull request URL or compare URL — and the commit SHAs) and it reads the code, the conventions and the CI run itself. A pull request is the best entry point, but it is not the only one: a pushed branch without a pull request is reviewed by its base and head SHA, and a change that is not on `origin` at all (uncommitted work, a pasted patch) is reviewed **locally** by the coding agent — with the same roles and the same finding schema — and the report says that no independent check on GitHub happened. The review target has to be committed and pushed to `origin` first when the user asked for that publication — nothing that is not on GitHub can be reviewed by a remote reviewer. In an ordinary chat, `--file` and `--attach` are still the way to show a local file to the model.
- **Check the login first.** `10x-chat doctor` before a batch of runs; a failed run wastes minutes.
- **Keep the brief short.** The prompt carries coordinates, the role and the expected output format — not the code. Use `--dry-run` when unsure what will be sent.
- **Timeout deliberately.** The default is 30 minutes; a reasoning model needs the time. A truncated answer prints a warning — re-run with a larger timeout rather than trusting it.
- **Every run is a new chat.** The backend cannot continue a conversation, so a follow-up is a new chat with the context you put into it.
- **Exit code 1 means failure**, with a hint printed. `busy` → another request holds the account; `unavailable` → retry later or check the backend; `unknown_submission` → look the request up (`chatgpt-use status <id>`), never send it again.
- **Never send secrets.** Do not bundle `.env`, keys, tokens, or private customer data. Treat the session like the user's own browser — it is.

## Providers

| Provider | Chat | Knowledge | Notes |
|---|---|---|---|
| chatgpt | yes (`chatgpt-use` backend) | — | Cloudflare-protected; the browser belongs to `chatgpt-use`, and 10x-chat never drives a page |
| — (notebooklm) | no | yes (`10x-chat knowledge`) | a knowledge provider, not a chat provider |

## Troubleshooting

- **"Not logged in"** → `10x-chat login` and sign in to ChatGPT in the Chrome of `chrome-use` (a human is required).
- **Bot challenge** → leave the window of Chrome open and ask the user to solve it.
- **"busy"** → another request holds the ChatGPT account; wait for it. The concurrency is 1 by design.
- **Empty or truncated answer** → raise `--timeout`, run again.
- **The CLIs are missing or too old** → `10x-chat doctor` says which one and what range is supported.
- **Proxy** → the proxy of ChatGPT is the setting of Chrome, the proxy of NotebookLM is the environment of its CLI. 10x-chat has no proxy setting any more.
