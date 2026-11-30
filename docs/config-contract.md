# Configuration contract

One place that says what 10x-chat reads, in which order, and what happens when
something is broken. Everything in here is enforced by the code — the rules are
not aspirational.

## 1. The order of precedence

For every setting the order is the same:

```text
CLI flag  >  config file  >  built-in default
```

The environment is **not** part of that chain: it only carries the root
directory of the data (`TEN_X_CHAT_HOME`) and the backend of the secrets store
(`TEN_X_CHAT_CREDENTIAL_STORAGE`).

| Setting | CLI | Config file | Default |
|---|---|---|---|
| Provider | `--provider` | `defaultProvider` | `chatgpt` |
| Model | `--model` | `defaultModel` (chat commands) | the default of the backend (`Pro`) |
| Timeout | `--timeout` | `defaultTimeoutMs` (chat only) | 30 minutes (`CHATGPT_DEFAULT_TIMEOUT_MS`) |
| ChatGPT Project | — | `chatgptProject` | none (unchanged behaviour) |
| Review profile | `review --profile` | — | `standard` (the full review) |
| ChatGPT session | `review --chatgpt-session` | — | one per Issue (see §3) |

A CLI flag that is **not given** does not shadow the config file. This is why
`--timeout` has no default value: a flag with a default would always win over
`defaultTimeoutMs` in the config file.

`--profile` means two different things and never crosses commands: on `review`
it names a **cost/coverage profile** — `quick`, `standard`, `deep` or
`critical` (see [review-pipeline.md](review-pipeline.md#the-profiles)); the
browser profile it used to name on `chat` is gone with the browser runtime. A
review profile is a per-run choice with no config file key on purpose: a
stored default would let a cheaper profile become the standing gate of every
review without anybody asking for it again.

## 2. The config file

`~/.10x-chat/config.json` (JSON5: comments and trailing commas are allowed).
`TEN_X_CHAT_HOME` moves the whole directory.

```json5
{
  defaultProvider: 'chatgpt',     // chatgpt
  defaultModel: 'Pro',            // optional
  defaultTimeoutMs: 1800000,      // optional, positive number
  credentialStorage: 'auto',      // optional, auto | keyring | file (§5)
  chatgptProject: 'chatgpt-use',  // optional, ChatGPT-only: project name in ~/.chatgpt-use/projects.json
}
```

`10x-chat config show` prints the stored configuration (never a credential).

`10x-chat config set <key> <value>` writes the keys: `provider`, `model`,
`timeout`, `credential-storage`, `chatgpt-project`. `10x-chat config unset <key>`
removes `credential-storage` and `chatgpt-project`.

`chatgptProject` is the **ChatGPT Project name** as it appears in
`~/.chatgpt-use/projects.json` — the lookup key `chatgpt-use --project`
accepts. The `g-p-…` id underneath it is the real identity; the name is only a
lookup key. The setting is optional and ChatGPT-only. When set, a new ChatGPT
conversation is created in that project; an unresolved name fails explicitly
and never silently creates a chat outside the project. With nothing configured,
current behaviour is preserved exactly; an unconfigured `review` still follows
the `chatgpt-use` CLI default (today that is the CLI's own `chatgpt-use`
project).

There is no credential to configure for the supported provider: the ChatGPT
backend is driven by the logged-in ChatGPT session of the `chatgpt-use` CLI, so
no API key is read or stored.

### The keys of a previous version

Four keys of the browser runtime are **accepted, checked and dropped**:
`providerKeys`, `headless`, `profileMode` and `proxy`. A config file of an
older version keeps loading after the upgrade instead of failing on a setting
that no run consumes any more, and the migration is **persisted**: the file is
written back without them.

A dropped key is still **validated** while it is read: a `proxy` section that
names a proxy with credentials in it, or a `profileMode` that is not
`shared`/`isolated`, is an error — a broken config file must not load
silently.

The keys are **refused** when they are written:

```bash
10x-chat config set headless true         # → 'The key "headless" is gone: …'
10x-chat config set profile-mode isolated # → 'The key "profile-mode" is gone: …'
10x-chat config set proxy http://…         # → 'The key "proxy" is gone: …'
```

They are refused, not ignored: a setting that is silently dropped is a lie
about what the run does. Each refusal names the replacement.

### What is an error

Only a **missing** file falls back to the defaults. Everything else fails
loudly, with the path of the file and the problem in it:

| Situation | Result |
|---|---|
| No config file | the built-in defaults |
| Unreadable file | `Cannot read config file <path>: …` |
| Broken JSON/JSON5 | `Invalid config file <path>: cannot be parsed — …` |
| Unknown key | `Invalid config file <path>: unknown key "…" (known keys: …)` |
| Invalid value | `Invalid config file <path>: "defaultTimeoutMs" must be a positive number …` |

An unknown key is an error on purpose: `profile_mod` would otherwise be
silently ignored and the setting would stay what it was.

The config file is written atomically (temp file + rename), so a crash cannot
leave a half-written file behind.

## 3. The sessions of a run

A **session** is a named group of tabs in the Chrome of the user, and it is
the only isolation there is:

- the **review** gives every stage of one run the same session: the name is
  `10x-review-<runId>-i<issue>` (the run id is hashed when it is not a plain
  name), so two Issues are two groups of tabs. A session is tabs, not a
conversation: every stage of a run starts its own chat. The name is
  in the record of the run (`review.json`).
- `review --chatgpt-session <name>` overrides the name of a run.
- a run **without an Issue** gets a session of its own, named after the run
  (`10x-review-<runId>`): two independent reviews do not share the tabs of
  the shared `chatgpt-web` session of the CLI.

The sessions **isolate, they do not parallelize**: the concurrency of the
ChatGPT account stays 1. The browser belongs to `chatgpt-use`: 10x-chat keeps
no profile of its own, no daemon and no page.

The old modes of the browser runtime — the shared profile, the isolated
profile, the named profile, the daemon that served them — are gone with it.
The directories under `~/.10x-chat/profiles/` are left on the disk: they are
neither read nor written any more, and deleting the data of a user is not the
job of an upgrade.

## 4. The sessions of the CLI

- Every run creates its own session directory `~/.10x-chat/sessions/<uuid>/`
  with `meta.json`, `bundle.md` and `response.md`. Sessions are never reused
  or overwritten — a new run is a new session.
- `meta.json` is written atomically; a crash cannot leave a broken metadata
  file behind.
- `10x-chat session <id>` takes the full id or a unique prefix of it
  (`10x-chat session 3f2a`). An ambiguous prefix is an error that lists the
  candidates, a missing one is an error too.
- A session with broken metadata is skipped by `10x-chat status` (one damaged
  session must not hide the others) and reported by `10x-chat session <id>`
  with the path of the broken file.

## 5. The secrets

The credentials of the supported provider live in the secrets store — the
system keyring (the Secret Service of the desktop session) or the file
`~/.10x-chat/secrets.json` (`0600` on Unix). The setting `credentialStorage`
chooses the backend (`auto` — the keyring when it is reachable, the file
otherwise; `keyring` — the keyring only; `file` — the file only); the
environment variable `TEN_X_CHAT_CREDENTIAL_STORAGE` overrides it.

The secrets `proxy.username` and `proxy.password` of the proxy of the browser
runtime are still **decoded** by the store — an old secrets file must not
become "corrupt" because of an upgrade. The proxy itself is gone: nothing
reads those two secrets any more.

The store, the CLI (`10x-chat secrets …`), the permissions, the platform limits
and the rotation are documented in [docs/secrets.md](secrets.md).

| Situation | Result |
|---|---|
| The store is broken | `Secrets file <path> is corrupt — …` — never an empty value |
| The keyring is required but not reachable | `The system keyring (Secret Service) is not available: …` |
| The config file is broken and a secret is stored or read | `Invalid config file <path>: cannot be parsed — …` (or `Cannot read config file <path>: …`, or an unknown key / an invalid setting of the file) — the store of the secrets is **not** chosen behind the back of the user |

## 6. The proxy of a previous version

The `proxy` section of the config file belonged to the browser: the browser
that carried it is gone, so the section is dropped (see §2). The proxy of each
integration is configured where that integration lives:

| Integration | The proxy |
|---|---|
| ChatGPT | the setting of Chrome — `chrome-use` drives that Chrome |
| NotebookLM | the environment of the `notebooklm` CLI (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) |
