# Capability matrix of the supported provider

The inventory of what the supported provider of the plain chat can do. It is
the base of the backend contract (`src/backend/contract.ts`): the capabilities
of a backend must not promise more than the provider behind it can deliver.

Read the source, not this document, when the two disagree — the code is the
truth. The date of the inventory is the commit of this file.

`BackendCapabilities.maxConcurrentRequests` is the safe request capacity the
pipeline may use. It is absent/`1` unless a backend explicitly declares higher
capacity. `chatgpt-use` declares `1`: it serializes requests at the backend
boundary, so concurrent callers cannot exceed the configured
account/session. In-process backend instances that target the same configured
command/session share a queue by default; tests may inject an explicit queue to
model a separate session. The review pipeline runs independent reviewer roles
concurrently only when this capacity allows it and otherwise keeps
deterministic serialized execution.

The decision per consumer of the old browser runtime and the versions of the
external CLIs are in [docs/external-clis.md](external-clis.md).

## One backend, one provider

ChatGPT is served by the `chatgpt-use` backend, and the browser runtime of
10x-chat is gone. There is no second implementation of the chat, and no
browser path that could be selected with a flag:

- **Conversation reuse is retired.** The CLI has no "continue this
  conversation" for `ask`, so every run starts a new chat. A request that
  names a stored conversation is refused with `rejected` instead of quietly
  starting a new chat. `--new-chat` is kept as an accepted no-op: the
  backend always starts a new chat.
- **Cancellation is gained.** The backend promises `cancellation: true`
  (`chatgpt-use cancel`), which no browser provider had. A Ctrl+C cancels the
  request of the external CLI and waits for the cancel before the process
  leaves — a request that keeps running holds the account of ChatGPT against
  every other run. The review path waits for the run to end as well, so the
  cancel is over before the process leaves. The cancel is bounded (30 s): a
  cancel that does not answer in time is a `timeout`, not a process that stays.
- **The session is the only isolation.** A named group of tabs of
  `chrome-use` keeps two Issues apart — nothing more. The concurrency of the ChatGPT
  account stays 1.
- **The isolation of the process is the account of the agent.** The CLI is
  agent-controlled, so it runs under the account of the agent and never as the
  developer — a launcher that is not there fails the run instead of falling
  back. See [docs/agent-account-runner.md](agent-account-runner.md).

## The matrix

| Capability of the contract | chatgpt (`chat`) |
| -------------------------- | --------------- |
| `attachments`              | yes     |
| `streaming`                | no — the CLI answers in one piece (`streaming: false`) |
| `cancellation`             | **yes** (`chatgpt-use cancel`) |
| `conversationReuse`        | no — every `ask` is a new chat |
| `modelSelection`           | yes |
| `imageOutput`              | no — the plain `ask` returns text |
| `sessionSelection`         | yes — the request names the session |
| `maxConcurrentRequests`    | 1 — the account of the user is serialized |

## The details behind the cells

### Auth

- **chatgpt** — the browser belongs to `chatgpt-use`: `chatgpt-use init` writes
  the token, `chrome-use browsers --who chatgpt.com` reports the signed-in
  profile. A Cloudflare challenge is a state of its own: the user solves it in
  the visible window of Chrome.

### Model selection

- The model comes from `--model`, from `defaultModel` of the config file or
  from the default of the backend (`Pro`).
- The CLI never opens the picker of ChatGPT: the browser belongs to
  `chatgpt-use`.

### Attachments

- chatgpt sends the paths with the request: `chatgpt-use ask --file` (the
  contents as context) and `--image` (the images as attachments).

### Streaming and completion

- The CLI answers in one piece: no stream of the answer. A cut-off answer is
  explicit: `truncated: true`.

### Cancellation

The **`chatgpt-use` backend can cancel a running request** (`chatgpt-use
cancel`), and the contract of the backend carries it. The request that reaches
ChatGPT is never sent again: the receipt of the request id
(`~/.chatgpt-use/requests/<id>.json`) is the record of what was submitted.

### Conversation reuse

- The plain **ChatGPT chat has no reuse**: the `chatgpt-use` backend cannot
  continue a conversation (`ask` opens a new one every time). The stored
  conversations of an older version are left on the disk, but they are neither
  read nor written any more.

### Image output

- The plain `ask` returns text. The `image` command of the old version is
  gone: `chatgpt-use` uploads images, it does not generate them.

## The mapping to the backend contract

The row of ChatGPT is the backend that serves its chat
(`CHATGPT_USE_CAPABILITIES` in `src/backend/chatgpt-use.ts`).

A backend that promises `streaming: true` writes every piece of the answer
into the `onChunk` of the request. The final answer of the response stays the
whole text.

A backend that promises `structuredOutput: true` answers a request that
carries a JSON Schema with a **validated** structured result
(`response.structured`) — the schema is validated upstream, not by the
application. The capability is absent by default: a backend that leaves it
out answers with free text only, and a pipeline whose stages need a validated
structure refuses it before it asks anything.

A backend that promises `sessionSelection: true` honours the session of a
request — the field names the conversation the answer belongs to. The
capability is absent by default: a backend that leaves it out may ignore the
field and answer in a history nobody chose, and a run whose stages must not
share a history refuses such a backend before it asks anything.

A backend that produces images saves them itself: the request carries the
target directory in `saveDir` — the `images/` directory of the session, unless
the caller asked for another one — and the answer reports the local paths. The
application does not download them — it has no page with the cookies of a
provider.
