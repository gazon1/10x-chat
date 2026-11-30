# Everyday setup: login, models, sessions, timeouts

This is the practical guide for a repeated local setup. The enforced rules for
the configuration file are in [config-contract.md](config-contract.md); the
secrets store is in [secrets.md](secrets.md); the external CLIs and their
versions are in [external-clis.md](external-clis.md).

## The login

There is no API key to configure: 10x-chat drives the **logged-in Chrome** of
the user.

```bash
10x-chat login            # chatgpt-use init — writes ~/.chatgpt-use/auth.json
10x-chat login --status   # which Chrome profile is signed in to ChatGPT
```

- `login` runs the one-time setup of `chatgpt-use`: it writes the auth token
  to `~/.chatgpt-use/auth.json` and prints the next steps.
- `login --status` asks `chrome-use browsers --who chatgpt.com`, which prints
  the profile, the cookies it holds and whether session cookies are present.
  The verdict is **not** read from that text: the CLI explains its own columns
  in a legend that always names "signed in" and "session cookies present", so
  a text that is read as a proof proves nothing. The proof is the adapter
  `chrome-use --browser <profile> site chatgpt/me`, which answers whether the
  profile is signed in and names the **account** behind it: a signed-in profile
  does not say which account receives the requests. The command exits 1 when no
  profile is signed in, and also when the status could not be established at
  all (a check that failed, a profile that could not be read). "No profile is
  signed in" is a verdict about **every** connected profile: one profile that is
  signed out does not settle the other ones, so a profile that could not be read
  keeps the whole status unknown. A listing that names a connected profile
  without its name is such an unreadable listing: the profile cannot be asked.

The browser belongs to `chrome-use`: 10x-chat never opens a window of its own,
never keeps a profile of its own and never drives the page. A Cloudflare
challenge is solved by the user in the window of Chrome that is already open.

```bash
10x-chat doctor            # the state of every external CLI, in one run
```

## Models

The model is chosen in this order:

```text
--model  >  defaultModel of the config file  >  the default of the backend (Pro)
```

```bash
10x-chat config set model Pro
10x-chat chat -p '…' --provider chatgpt --model Instant
```

The model is passed to `chatgpt-use ask --model`. The CLI never opens the
picker of ChatGPT: the page belongs to `chatgpt-use`.

## The proxy

The proxy of 10x-chat is **gone** — the browser runtime that carried it was
removed ([external-clis.md](external-clis.md)). The proxy of each integration is
configured where that integration lives:

| Integration | The proxy |
|---|---|
| ChatGPT | the setting of Chrome (or the policy of the network) — `chrome-use` drives that Chrome |
| NotebookLM | the environment of the `notebooklm` CLI: `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` |

A `proxy` section in `~/.10x-chat/config.json` of an older version is **read,
validated and dropped** — the file is migrated and the proxy is not used any
more. A URL that carries credentials in it is still an error.

## ChatGPT Project destination

`chatgptProject` in `~/.10x-chat/config.json` files **new** ChatGPT
conversations into an existing ChatGPT Project. The value is the project
**name** as it appears in `~/.chatgpt-use/projects.json` — the lookup key
`chatgpt-use --project` accepts. The `g-p-…` id underneath the name is the real
identity.

```bash
10x-chat config set chatgpt-project chatgpt-use
10x-chat chat -p "Explain this" --provider chatgpt
10x-chat config unset chatgpt-project
```

- The name is resolved against `~/.chatgpt-use/projects.json` before the CLI
  runs. An unknown name fails explicitly; 10x-chat never passes an unknown name
  through, because the CLI would create a project for it.
- The filing belongs to the CLI. 10x-chat does **not** verify the membership
  at runtime; the filing is observable in the URL of the tab of the session
  (see [chatgpt-projects.md](chatgpt-projects.md)).
- The setting is ChatGPT-only. A backend that cannot file a conversation into a
  project rejects the request instead of creating a chat outside the project.
- With nothing configured, behaviour is unchanged. An unconfigured `review`
  still follows the `chatgpt-use` CLI default (today the CLI's own
  `chatgpt-use` project); 10x-chat does not change that by accident.

## Timeouts and cut-off answers

The prompt is sent **once**. What the run does afterwards depends on what the
backend does — a prompt that may have run already is never sent a second time:

| Situation | What the run does |
|---|---|
| The answer was cut off by the timeout | The answer is returned and marked as truncated. The request is **not** sent again — the receipt of `chatgpt-use` says what happened to it. |
| The CLI refused the request as busy | The run fails with `busy` — nothing was sent. |
| The request may have reached ChatGPT | The run fails with `unknown_submission` — look the request up (`chatgpt-use status <id>`) or resume it, never send it again. |

The timeout of a plain chat is the chain `--timeout` → `defaultTimeoutMs` of
the config file → 30 minutes (`CHATGPT_DEFAULT_TIMEOUT_MS`). Pro and Thinking
need minutes, not seconds: a full PR review takes ~11 minutes, and a shorter
budget cuts the answer off mid-answer.

```bash
10x-chat chat -p '…' --timeout 1800000
```

## The sessions

A **session** is a named group of tabs in the Chrome of the user. It
isolates two chats from each other — and nothing more:

- the **review** gives every stage of one run the same session: the name is
  `10x-review-<runId>-i<issue>` (the run id is hashed when it is not a plain
  name), so two Issues are two groups of tabs. A session is tabs, not a
conversation: every stage of a run starts its own chat. The name is
  in the record of the run (`review.json`).
- `--chatgpt-session <name>` overrides the name of a run.
- a run **without an Issue** gets a session of its own, named after the run
  (`10x-review-<runId>`): two independent reviews do not share the tabs of
  the shared `chatgpt-web` session of the CLI.
- the sessions are visible to the user: `chrome-use session list`.

The **concurrency of ChatGPT stays 1**: the sessions isolate, they do not
parallelize. The backend serializes the requests of one account
(`maxConcurrentRequests: 1`), and the CLI refuses a second one (`--busy fail`).
That refusal is **account-wide**: the lock of `chatgpt-use` is on the window of
ChatGPT, so a second process is refused even when it uses a session of its own
— the message names the pid of the process that holds the window.

## Conversation reuse

There is none: the `chatgpt-use` backend has no "continue this conversation",
so every run starts a new chat.

- `--new-chat` is kept as an accepted no-op — the backend always starts a new
  chat.
- The conversations of an older version stay in `~/.10x-chat/conversations.json`.
  They are **neither read nor written** any more: the file is left on the disk,
  and it is not migrated.

## What is not a setting any more

The settings of the browser runtime are **refused** with an explanation, not
ignored:

```bash
10x-chat config set headless true        # → "headless is gone: …"
10x-chat config set profile-mode named    # → "profilemode is gone: …"
10x-chat config set proxy http://…        # → "proxy is gone: …"
```

The commands of the browser runtime are gone as well: `daemon`, `delegate`,
`history`, `image`, `research` and `migrate`.

See [external-clis.md](external-clis.md) for the decision per consumer, and
[chatgpt-use-backend.md](chatgpt-use-backend.md) for the backend itself.
