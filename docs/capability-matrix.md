# Capability matrix of the current provider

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

The decision per provider — migrate to a backend or retain the browser — and the
inventory of the browser consumers are in
[docs/playwright-inventory.md](playwright-inventory.md).

## The migration of the plain chat

`chat --provider chatgpt` is served by the `chatgpt-use` backend, not by the
browser provider: one implementation, one set of failure states. The browser
provider of ChatGPT stays for the commands that need a page (`image`,
`research`, `login`, `history`) and for a `chat` run that asks for the browser
itself (`--headed`, `--headless`, `--profile`, `--isolated-profile`,
`--save-images`).

Two consequences are deliberate and not accidents:

- **Conversation reuse is retired for the plain ChatGPT chat.** The CLI has no
  "continue this conversation" for `ask`, so every run starts a new chat. A run
  that finds a stored conversation says so and keeps the entry for the browser
  path, which still reopens it; a request that names a conversation is refused
  with `rejected` instead of quietly starting a new chat. The context-window
  continuation of the browser path is the only continuation left.
- **Cancellation is gained.** The backend promises `cancellation: true`
  (`chatgpt-use cancel`), which the matrix records as `no` for every browser
  provider.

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

## The details behind the cells

### Auth

- **chatgpt** — `botProtected: true`: a Cloudflare challenge is a state of its
  own, the user solves it in the visible window. `isLoggedIn` reports the
  challenge itself as an error, not as a lost session.

### Model selection

- A picker with a menu: chatgpt (the level of the composer — Instant…Pro).
- The CLI probes briefly and keeps the current model when the picker is not
  found — it warns, it does not fail the run.

### Attachments

- chatgpt stores the paths and uploads them in `submitPrompt` — the upload
  happens with the send, not before it.

### Streaming and completion

- The CLI answers in one piece: no stream of the answer. A cut-off answer is
  explicit: `truncated: true`.

### Cancellation

The **`chatgpt-use` backend can cancel a running request** (`chatgpt-use
cancel`), and the contract of the backend carries it.

**No browser provider can cancel a running request.** The stop button of
chatgpt and the stop/cancel button of the composer are read as "the answer is
still coming", but they are never clicked.

A backend that promises `cancellation: true` must implement it itself — the
browser providers of today cannot.

### Conversation reuse

- The plain **ChatGPT chat has no reuse**: the `chatgpt-use` backend cannot
  continue a conversation (`ask` opens a new one every time). A stored
  conversation is named when a run finds one — the entry stays, because the
  browser path still reopens it — and a request that names a conversation is
  refused with `rejected`.
- The **browser path of chatgpt** — `image`, `research`, `login`,
  `history` — still implements the three continuation actions:
  `newChat`, `contextWindowFull` and `continueInNewChat` (the new chat starts
  with a summary of the old one).

### Image output

- The plain `ask` returns text; the `image` command generates images of the
  answer through the browser path of the ChatGPT provider.

## The mapping to the backend contract

The row of ChatGPT is the backend that serves its plain chat
(`CHATGPT_USE_CAPABILITIES` in `src/backend/chatgpt-use.ts`); the browser
capabilities of the same provider — image output, streaming, the continuation
of an exhausted chat — belong to the commands that still use the browser and
are not promised by the backend.

| Capability of the contract | chatgpt (`chat`) | chatgpt (browser) |
| -------------------------- | ---------------- | ---------------- |
| `attachments`              | yes     | yes    |
| `streaming`                | no      | yes    |
| `cancellation`             | **yes** | no     |
| `conversationReuse`        | no      | yes    |
| `modelSelection`           | yes     | yes    |
| `imageOutput`              | no      | yes    |
| `sessionSelection`         | yes     | no     |

A backend that promises `streaming: true` writes every piece of the answer
into the `onChunk` of the request — the same convention the browser providers
use today. The final answer of the response stays the whole text.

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
