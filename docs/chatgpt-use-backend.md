# The ChatGPT backend of `chatgpt-use`

The ChatGPT implementation of the backend contract
([src/backend/contract.ts](../src/backend/contract.ts)) that does not touch a
browser itself: it drives the `chatgpt-use` CLI, which owns the window of
ChatGPT, sends the prompt and reads the answer.

The adapter lives in [src/backend/chatgpt-use.ts](../src/backend/chatgpt-use.ts).
It speaks the JSON envelope of the CLI and nothing else — no DOM, no selector,
no browser type crosses the seam.

## From the CLI

```bash
10x-chat chat -p "Explain this"                # the plain ChatGPT chat: this backend
10x-chat chat -p "Explain this" --backend chatgpt-use   # the same run, named
10x-chat config set chatgpt-project chatgpt-use  # optional: file new chats into a ChatGPT Project
```

- **This backend is the plain chat of ChatGPT.** `chat --provider chatgpt` needs
  no `--backend`: it reaches the backend through the registry
  (`plainChatBackend` in [src/backend/registry.ts](../src/backend/registry.ts)).
  It is the **only** implementation of the chat: the browser runtime of
  10x-chat is gone ([docs/external-clis.md](external-clis.md)).
- The backend is not a provider: `--new-chat` is accepted: the run never hands
  a conversation to the backend, so a new chat is what happens either way.
- The backend drives ChatGPT: the provider of the run is `chatgpt`, and
  another one is refused.
- The backend cannot continue a conversation (`conversationReuse: false`). A
  request that names one is refused with `rejected` and the CLI is never
  started. The conversations of an older version stay on the disk — they are
  neither read nor written any more.
- The run is stored like any other session — the history of the runs shows it.
- The failure of a backend has its own hint (`busy`, `unavailable`, `timeout`,
  `unknown_submission`, `rejected`, …), not the hint of a provider run.
- The hint of an unusable answer depends on the state of the request: a
  request that may have reached ChatGPT is never sent again — the receipt of
  the CLI says what happened to it (`chatgpt-use status <request-id>`).

## ChatGPT Project destination

`chatgptProject` in `~/.10x-chat/config.json` names an existing ChatGPT Project
for **new** ChatGPT conversations. The value is the project **name** as it
appears in `~/.chatgpt-use/projects.json` — the lookup key
`chatgpt-use --project` accepts. The `g-p-…` id underneath the name is the real
identity.

- The backend resolves the name against `projects.json` **before** running the
  CLI. An unknown name is rejected (`rejected`, `not_submitted`) with an
  actionable message; 10x-chat never passes an unknown name through, because the
  CLI would create a project for it.
- The filing itself belongs to the CLI: `--project <name>` is what puts the
  conversation under the project. 10x-chat does **not** verify the membership
  at runtime — the receipt and the ledger of the CLI record no project. The
  filing is observable outside of them: the URL of the tab of the session names
  the project of the conversation (`https://chatgpt.com/g/g-p-<id>/c/<conversation>`),
  and the live scenario of `tests/e2e/chatgpt-use.e2e.ts` proves it against a
  real ChatGPT — the conversation of the request lands under the named project,
  while a plain chat of the same CLI carries no project in its URL. The old
  browser-based verification was removed with the browser runtime; see
  [docs/chatgpt-projects.md](chatgpt-projects.md).
- The setting is ChatGPT-only. A backend that cannot file a conversation into a
  project rejects the request; nothing is silently created outside the project.
- With nothing configured, behaviour is unchanged. An unconfigured `review` still
  follows the `chatgpt-use` CLI default — today that is the CLI's own
  `chatgpt-use` project — and 10x-chat does not change that by accident.

## The session of the request

`--session <name>` names the group of tabs of `chrome-use` that the request
runs in — the tabs live in the Chrome of the user. The default of the CLI is
the shared session `chatgpt-web`.

- A **review** gives every stage of one run the same session: the name is
  `10x-review-<runId>-i<issue>` (the run id is hashed when it is not a plain
  name), so two Issues are two groups of tabs. A session is tabs, not a
  conversation: every stage of a run starts its own chat. The name is
  in the record of the run (`review.json`), and `--chatgpt-session` overrides
  it.
- A run **without an Issue** gets a session of its own, named after the run
  (`10x-review-<runId>`): two independent reviews must not share the tabs of
  the shared session of the CLI. The name carries no Issue, so it never
  collides with the session of a run that judges one.
- The sessions **isolate, they do not parallelize**: the concurrency of the
  ChatGPT account stays 1, and the sessions are visible to the user
  (`chrome-use session list`).
- The busy refusal is **account-wide**: the lock of the CLI is on the window of
  ChatGPT, not on the name of the session, so a second process is refused with
  the kind `busy` even when it uses a session of its own.


## How it is called

```bash
chatgpt-use ask --json --request-id <id> --busy fail [--session <name>] \
  [--model <level>] [--timeout <seconds>] \
  [--file <path> | --image <path>]... -- "<prompt>"
```

- The process is started **without a shell**, so a prompt or a path is never
  interpolated into a command line.
- The CLI is an **agent-controlled** program: it runs under the **account of
  the agent**, never as the developer — the launcher of the account starts it
  and hands back its exit status. A launcher that is not there is a failure of
  the run, not a silent run as the developer. See
  [docs/agent-account-runner.md](agent-account-runner.md).
- The **trust of the CLI is checked in the launch path of the backend itself**,
  before the file is opened: the program has to be an **absolute path**, and the
  file and **every directory of its path** (the real path included) have to be
  ones that the account of the agent may not replace — nothing of them may be
  writable by the group or by the others, and the file has to belong to the root
  or to the developer. A program that fails the check is **never started**: the
  request is `unavailable` with `not_submitted`, and not a single call of the CLI
  is made. The check is **not** delegated to the doctor — the backend fails
  closed on its own, before the version and the help of the CLI are probed and
  before anything is submitted.
  A hash proves that a file did not change between two checks; it never proves
  that the file was **trusted**. And a name that carries a path separator is no
  name of the shared toolchain: the path it names is checked like any other
  path. The option `command` is therefore a **path of the shared toolchain**,
  and it is checked exactly like the resolved one.
- The **descriptor of the program does not survive the handover** to the
  account: the launcher sanitizes the environment and the `sudo` of the
  account passes no extra descriptor on, so `/proc/self/fd/3` does not exist
  there. The CLI is therefore started **by its path** under the account
  (`descriptorExecution: false`), and the guarantee of the file is the one of
  the shared toolchain — a directory the account can read and cannot write. The
  hash of the file around the run stays: a program that was written in place is
  not run (`rejected`, nothing was submitted) and the answer of a program
  that changed while it answered is not trusted (`invalid_output`, the
  submission is `unknown`).
- **The cleanup of a run takes the process tree**: the process is started as the
  leader of a process group of its own, so a timeout or a cancellation signals
  the group and takes down the subprocesses the CLI spawned — the browser of a
  session — with it, and no one else; the forced kill follows the grace period.
  The reach of the cleanup is the group **when the run has no lifecycle** — and
  the scope of the session when it has one: the death of the group is then
  neither the end of the lifecycle nor the end of the escalation, the stop of the
  scope is asked for even when the group is already gone, and the report of the
  run is written only after the hard stop of the scope is over. A descendant that
  leaves the group — a session of its own — is out of the reach of the group.
  The group outlives its leader: the escalation follows the group and not the
  leader, and the run is over only when the group is gone — the next invocation
  never starts next to a live subprocess of the previous one. A group that
  outlives the forced kill is reported as such (`orphaned`): the cleanup is not
  confirmed.
- **stdout is machine-readable**: it carries exactly one JSON envelope. The
  diagnostics of the CLI come from stderr and are only used in the message of
  a failure.
- The prompt is the positional argument after `--`, so a prompt that starts
  with a dash is not read as an option.
- A prompt that does not fit into one argument of a process travels through
  the **stdin** of the CLI (`--stdin`): the kernel of Linux limits one
  argument to 128 KiB (`MAX_ARG_STRLEN`) and the command line of Windows to
  32 767 characters, and a prompt that is bigger is refused before the CLI
  sees it. The stdin is read as the context of the request, and the
  positional argument asks for the answer of it. The stdin is never read for a
  prompt that fits into an argument (`--no-stdin`). The CLI reads at most
  **512 KiB** from its stdin and refuses anything bigger before it sends it
  ("Over 512 KiB also fails before anything is sent", the README of
  `chatgpt-use` 0.1.0) — such a prompt is refused by the adapter as a
  `rejected` request, with the size in the message, and no turn is spent.
- The attachments of the request are `--file` (the contents become context);
  the images (png, jpg, jpeg, gif, webp) are `--image` (ChatGPT sees them).
- The model of the request is the level of the composer of ChatGPT
  (`instant`, `medium`, `high`, `extra high`, `pro`, `current`); a name of a
  model of the picker (`GPT-5.5`) is passed as it is.
- When `chatgptProject` is configured, the adapter passes `--project <name>`.
  The name is resolved from `~/.chatgpt-use/projects.json` before the CLI runs;
  an unresolved name is a `rejected` failure and the CLI is not started.
- When the request names a session, the adapter passes `--session <name>`.
- `--output-schema <file>` asks the CLI for **one** JSON value and validates it
  against a JSON Schema file. The states of the CLI are then `completed`,
  `schema_violation`, `unparseable`, `incomplete`, `unavailable`, `failed` and
  `schema_error`: a `schema_violation` and an `unparseable` answer are
  `invalid_output` (the request was submitted), a `schema_error` is a
  `rejected` request (nothing was submitted). A request that may have reached
  ChatGPT is never sent again. The answer of a schema run is the JSON of the
  value — `null` is a value of a schema, not an empty answer.

## The session and the output schema

Two request fields of the contract reach the CLI as flags of the request:

| The field of the contract | The flag of the CLI | What it means |
| --- | --- | --- |
| `chatgptSession` | `--session <id>` | The chrome-use session (the tab of the browser of the CLI) the turn runs in. |
| `outputSchemaPath` | `--output-schema <path>` | A JSON Schema file: the CLI validates the answer of the model against it. |

- **The values are argv elements, never a shell string.** They are validated
  before the process starts: a value that is empty, that starts with `-` (it
  would be read as a flag) or that carries a control character is a `rejected`
  failure with `not_submitted` — the CLI is never started. The same rule holds
  for the values of the other options of the request: the model (`--model`)
  and the attachments (`--file`, `--image`). A model that starts with a dash
  would be read as another flag of the CLI, and a path that starts with one is
  not a file — such a value is refused before any process starts, exactly as
  the session and the schema are. The name of the project (`--project`) is a
  value of an option as well: it is read from the configuration of the CLI
  (`~/.chatgpt-use/projects.json`), and a name that starts with a dash would
  be read as another flag — it is refused before any process starts too.
- **The session is a context boundary, not a concurrency pool.** Two requests
  with distinct sessions still run one turn at a time on one account: the
  in-process queue is keyed by the **ChatGPT account** and the CLI itself
  refuses a second turn (`--busy fail`). A distinct session buys a distinct
  tab (a separate context of the conversation), never a second simultaneous
  turn.
- **The session is a tab, the conversation is the history.** `--session` names
  the chrome-use session — the tab of the browser of the CLI — and every `ask`
  opens a new chat in it. The adapter declares `conversationReuse: false` and
  refuses a request that names a conversation: there is no "continue this
  chat" for `ask`. Two requests that share a session therefore answer in two
  conversations, and neither sees the history of the other. The isolation of
  the independent roles of a review is a property of the **conversation**, not
  of the tab — the review pipeline records the conversation of every step
  (`conversationId`) and fails the run when two stages of it answered in one
  conversation (see
  [review-pipeline.md](review-pipeline.md#the-session-is-a-tab-the-conversation-is-the-history)).
- **The schema is the upstream contract.** 10x-chat does not define a second
  schema DSL: the value is a path to a JSON Schema file, and the CLI validates
  the answer of the model against it. When the request asks for a schema, the
  adapter consumes the **validated** result of the envelope and hands it to the
  caller as `BackendResponse.structured`. The validated value arrives in the
  shape the CLI of 0.1.0 produces: the record of `result` **is** the value
  (`{"result":{"ok":true}}`). The wrapper keys `result.structured`,
  `result.value` and `result.text` are accepted as well — the plain `--json`
  mode of the CLI answers with `result.text`. The two shapes are told apart by
  the schema of the request: a record that the schema does not forbid **is**
  the value — the validated answer is never rewritten, not even when one of its
  properties holds a JSON document. The schema forbids a record that leaves a
  `required` key out or that carries a declared property of another kind: a
  property the schema does not require is optional in its presence, never in
  its kind. A record the schema forbids and that carries no wrapper key holds
  no value at all: the answer is not usable (`invalid_output`), because there
  is nothing to read the value out of. A schema that **forbids** the keys it
  does not declare (`additionalProperties: false`) forbids a record that
  carries one: the extra key is then the marker of the wrapper around the
  value, and the record is not the value itself. A schema that offers
  alternatives
  (`oneOf`, `anyOf`) is carried by any of them, and the kinds the
  alternatives declare hold at the same time as the kind the root declares:
  a value has to be allowed by the root **and** by one of the alternatives,
  so a schema with a root of `type: "object"` refuses an array even when one
  of its alternatives allows one. `oneOf` and `anyOf` are **independent**
  constraints: a schema that names both of them demands a branch of each of
  them, and a value that carries a branch of one of them only does not carry
  the schema. A branch of a group that names **only a kind** — a branch
  without `required` and without `properties` — is a branch: it is carried by
  every record of that kind, and it forbids nothing about the keys of the
  value. A group **without a branch** is a constraint nothing satisfies: the
  schema is no schema the CLI can validate, and a request that names it is
  refused before it is submitted (`rejected`, `not_submitted`) — the turn of
  the model is not spent on a request no answer can satisfy. The boolean
  schemas of JSON Schema are read as well — at the root of the schema and as a
  branch of a group. A root schema that is `false` accepts nothing: no answer
  carries it, and the request is refused before it is submitted, like every
  other impossible schema. A root schema that is `true` forbids nothing and
  describes no shape, so the record the CLI validated is the value. As a
  branch, a branch that is `true` forbids
  nothing and is carried by every value, and a branch that is `false` accepts
  nothing — it is **no branch of the group**, because no value carries it. It
  does not make the group impossible either: a group that holds a branch that
  can be satisfied beside it is still satisfiable, and such a schema is a
  schema the CLI can validate. Only a group that holds **no branch it can
  satisfy** — every one of its branches is `false`, or it names none — is a
  constraint nothing satisfies: such a schema is no schema the CLI can
  validate, and the request that names it is refused before it is
  submitted. The **required properties** of the schema are read the same way:
  a required property whose own schema forbids every value, and — in a closed
  schema (`additionalProperties: false`) — a required property the schema does
  not declare, make the whole schema impossible, and the request is refused
  before it is submitted. A property the schema does not **require** may be
  left out, so an impossible schema under such a property forbids nothing. A schema that
  describes the value only
  through a conjunction (`allOf`) has no root of its own: every part of it
  holds at the same time, so the shape of the value is the shape of the parts
  of it. A part of a conjunction that declares a kind and no key still holds:
  a schema whose parts demand a string does not accept a record. A schema that
  declares no key at all — neither `required` nor
  `properties`, neither in the root nor in a part of it — says nothing about
  the shape of the value: the record the CLI validated **is** the value, and
  the keys it carries are properties of that value, not a wrapper around it.
  A record that the schema forbids
  is the wrapper of it: the value is read out of the wrapper key, and a JSON
  document under that key is the value it holds — when the schema does not
  forbid it. The rule is **one** rule: the document under the wrapper key is
  judged by the whole schema and not by its kind alone, so a document that
  leaves a `required` key out, that carries a declared property of another
  kind or that carries a key a closed schema forbids is not the value of the
  request — the answer is not usable (`invalid_output`). A schema that cannot be read
  leaves the question open — the wrapper keys alone decide. 10x-chat never
  scrapes JSON out of Markdown or free text for such a request.
- **The subset of JSON Schema the adapter reads.** The adapter reads the shape
  of the schema — it does not validate the answer, the CLI does that. It reads
  `type` (of the root, of a branch and of a property), `required`,
  `properties`, `additionalProperties: false` and the compositions of the
  **top level**: `allOf`, `oneOf` and `anyOf`, whose branches are read as
  plain shapes — and the boolean schemas `true` and `false` of a branch. Every other keyword —
  `enum`, `not`, `$ref`, `if`/`then`/`else`,
  `patternProperties` and the rest — is ignored. A composition **inside** a
  composition is not read either, and such a schema says nothing about the
  shape of the value: the record of the envelope **is** the value, and no
  wrapper is read out of it. A shape that is only half read is no shape at
  all — the plain branch of a schema does not decide alone when another branch
  holds a composition of its own. The **exclusivity** of `oneOf` is not read
  either: the adapter does not count the branches a record carries, so a record
  that carries two branches of one `oneOf` is read as carrying the group. The
  exclusivity does not change what the adapter decides — whether the record of
  the envelope is the value or the wrapper around it — and the CLI validates the
  answer itself, so the limitation is stated here instead of being paid for with
  a second reading of the same schema.
- **The kind of the value is checked against the schema.** A schema that
  declares `"type": "object"` describes an object: an array is not the value of
  that schema, and the answer that carries one is not usable
  (`invalid_output`). The same check holds for a primitive: a schema that
  declares a string answers with a string, a schema that declares an array
  answers with an array. The value under the wrapper key is judged by the
  whole rule of the schema (see above), not by its kind alone. An integer is a number:
  a schema that declares a number accepts it, and a schema that declares an
  integer refuses a number that is not an integer. A schema that declares
  no type says nothing about the kind of the value, and a schema that cannot be
  read leaves the kind open too — the value of the CLI is taken as it is.
  `BackendResponse.structured` is present **only** when the request asked for a
  schema: a value that nobody validated against a contract is not a validated
  structured result. A plain `--json` request that gets a structured value
  upstream keeps it as the text of the answer and claims nothing more.
- **The compatibility of the CLI is checked, not assumed.** Before a request
  starts, the adapter reads `chatgpt-use --version`: a version outside the
  supported `0.1.x` line is a `rejected` failure that names the detected
  version and the command that upgrades the CLI. Nothing is sent in that case.
  The version is checked for **every** operation — a request that names no flag
  of the CLI still reads the envelope of it, and the envelope is written
  against the line of the CLI. A request that needs `--session` or
  `--output-schema` reads `chatgpt-use <subcommand> --help` as well: a flag
  the installed CLI does not advertise is a `rejected` failure that names the
  flag, the detected version and the command that upgrades the CLI.
  A probe counts only when it answered: the process started, exited with the
  code `0`, did not time out and was not cancelled. The output of a probe that
  failed is never read as the help or the version of the CLI, and a failed
  probe is not remembered — the next request probes again. The version
  belongs to the **program** that was inspected: the command is resolved in
  `PATH` once per backend, and the identity of the file (its path, the device
  and the inode it lives on, its modification time and its size) is read
  before every operation — a CLI that was replaced in the meantime is a
  different program, and it is probed again. The program that answers is that
  file: the name the caller gave is never handed to the runner again, so the
  program whose version was checked and the program that runs the request are
  one program. The file is **opened**, and the run is bound to the open file:
  on Linux the child inherits the descriptor and starts the file it holds
  (`/proc/self/fd/3`), so the program that runs is the program that was
  inspected even when the file at the path is replaced between the inspection
  and the start — an atomic replacement of the binary cannot slip a program
  of an unknown version into the request. The identity is read from the open
  file, not from the path, so it describes the file that runs. A platform
  without `/proc` starts the program by its path, and the guarantee is the
  weaker one there, and what is weaker is the **start** of the program, not
  its check: there is no descriptor to hand to the child, so it is started by
  its path. The check of the contents is the same rule as everywhere — the
  hash of the file, read where it lives — so a write in place that keeps the
  inode, the size and even the modification time is still caught
  (`rejected`, `not_submitted`). A replacement between the check and the start
  answers, and the code says so. The **help** of the CLI belongs to the program it was
  read from as well: the cache of the help is keyed by the identity of the
  program and by the subcommand, so a replaced CLI is asked about its flags
  again.
  The descriptor pins the **inode** of the file, not its contents: a program
  that is written in place keeps its inode, its size and even its modification
  time. The contents are what tell the two apart, so the identity of the
  program carries the hash of the file as well, and the file is hashed around
  every run of the operation. A program whose contents changed while it was
  inspected is not run at all (`rejected`, `not_submitted`), and the answer of
  a program that changed while it answered is not trusted (`invalid_output`,
  and the submission is `unknown` — the request may have reached the model,
  and nobody established that it did).
  The hash is **detection, not pinning**, and it is detection of a change that
  is still there when it is checked — it does not pin the contents through the
  run. Two windows follow from that, and both are limits of the check:
  the hash before the run is separated from the `execve` of the child, so a
  program written in place inside that window answers; and a program written in
  place **during** the run and restored before the check leaves the same hash
  on both sides, so the answer of that run is accepted. What the descriptor
  guarantees is the **file** — an atomic replacement at the path cannot
  redirect the run to another inode; what the hash guarantees is that a change
  which persists is reported instead of being trusted. Closing the two windows
  needs an immutable snapshot of the program (a sealed `memfd` of the verified
  binary, so that what executes is a copy nobody else can write), which this
  adapter does not do: it is a deliberate limit, not a claim of integrity.
  A program of the CLI that is missing (`ENOENT`) and a program that exists but
  cannot be opened are both refused (`unavailable`, `not_submitted`): each of
  them would be started by its path, and the file that answers would not be the
  file that was inspected.
  The check and the run of an operation share **one** program — `ask`,
  `resume`, `status`, `cancel` and the emergency cancel of an aborted request
  alike — so the file that answers is the file whose version was checked. A command that resolves to no file is not remembered as a program:
  the operation is refused with the diagnostic that says how to install one, and
  a CLI that is installed later is resolved then. The check covers `status` and `cancel` as well: a receipt read in
  the envelope of an unsupported CLI is a receipt whose fields cannot be
  read, so the state of the request is `unknown` — never `submitted`. The
  emergency cancel of an aborted request checks the version too: a cancel
  that is sent to an unknown program cancels nothing, and the turn of the
  model keeps the account of ChatGPT against every other run.
- **The supported version is the `0.1.x` line, not one patch release.** The
  adapter accepts every `0.1.y` of the CLI: the flag syntax and the envelope
  of the line are the contract this adapter is written against, and a patch
  release of the same line does not change them. This is an explicit
  decision, not an omission — a release of the line that changes the flags or
  the envelope needs a new adapter, and the check that refuses a version
  outside the line is the place where the new line is named.
- **A schema failure is explicit and never retried.** The upstream statuses
  `schema_violation` and `unparseable` become the contract kind
  `invalid_output` with the upstream kind kept in `BackendFailure.upstreamKind`;
  `schema_error` becomes a `rejected` request, because it happened before the
  request was submitted; `incomplete` stays a `timeout`. A request that
  reached the model is never sent again — a retry is an explicit orchestration
  decision with a new request id.
- **A failure keeps the conversation of its answer.** A failure is not an empty
  answer: when the envelope names a `conversation_id`, the failure carries it in
  `BackendFailure.conversationId`. A caller that audits the isolation of the
  stages of a run sees the stage whose answer was unusable — otherwise the
  audit would look at the successful stages only. The conversation of a failure
  means something only when the request reached the model: a request that was
  never submitted has no answer and no conversation, and a failure that names
  one anyway does not carry it.

## The envelope

```json
{"status":"completed","request_id":"…","conversation_id":"…","result":{"text":"…"}}
{"status":"completed","request_id":"…","conversation_id":"…","result":{"ok":true}}
{"status":"busy","request_id":"…","error":{"kind":"busy","message":"…","submitted":"no"}}
```

The second envelope is the answer of a request with `--output-schema`: the
record of `result` is the validated value itself. The first one is the answer
of a plain `--json` request: `result.text` carries the text.

The schema decides what the value is: a schema may describe a record with
keys, an array, a primitive (`"ok"`, `42`) or an object without required keys,
and the value the CLI validated against it is the answer of the request. A
value of a kind the schema does not declare is not the value of that schema,
and the answer is not usable.

The envelope is validated, not trusted: a JSON that is not an object, a
completed answer without a text, a completed answer without the id of the
request and the answer of another request are all `invalid_output`. An output
that was **cut off** is not a whole envelope either — the runner bounds the
output of a process, and a half of an envelope is no answer (`invalid_output`).
The same holds for the receipt of `status` and for the answer of `cancel`.
Only the stdout is the envelope: the stderr holds the diagnostics of the CLI,
so a cut stderr says nothing about the answer and does not make it unusable
(the two streams have their own flags in the result of the runner).

| The kind of the CLI                        | The kind of the contract      | The state         |
| ------------------------------------------ | ----------------------------- | ----------------- |
| `busy`                                     | `busy`                        | as reported (`not_submitted` when the prompt was not sent) |
| `unavailable`, `login_required`, `session_unavailable`, `page_blocked`, `rate_limited`, `not_submitted` | `unavailable` | `not_submitted` |
| `cancelled`                                | `cancelled`                   | `submitted`       |
| `incomplete` (the reply was cut off)      | `timeout`                     | `submitted`       |
| `schema_error` (the schema was refused before the request ran) | `rejected` | `not_submitted` |
| `schema_violation`, `unparseable`         | `invalid_output`              | `submitted`       |
| `duplicate_request`                        | `invalid_output`              | as reported       |
| `submit_unknown`, or a state that is unknown | `unknown_submission`        | `unknown`         |
| everything else                            | `invalid_output`              | as reported       |

One failure does not come from the CLI at all: a request that names a
conversation (`conversationId`) is `rejected` — `not_submitted`, and the CLI is
never started — because `ask` cannot continue one.

A state that the CLI reports as unknown is **never** a retry: the request may
have reached ChatGPT, so it must be looked up (`status`) or resumed
(`resume`) — never sent again.

## The request id and the receipt

The id of the request is the receipt of the CLI:
`~/.chatgpt-use/requests/<id>.json`. It is written from before the submission
to the end of the turn, and it is what `status`, `resume` and `cancel` read.

The CLI accepts letters, digits, `.`, `_` and `-` in an id. Every other byte of
the id of the request is escaped (`_` and its hex code), so two requests never
share a receipt; an id that is too long for the CLI becomes a hash of it, and
the hash carries a trailing `_` — the escape never ends that way, so the two
names cannot collide.

- `status` prints the receipt: the state of the request, whether it reached
  ChatGPT (`yes`, `no`, `unknown`) and the conversation it belongs to. A
  request without a receipt was never submitted. The call is bounded (30 s):
  a receipt that never comes leaves the state of the request unknown, not a
  process that stays.
- `resume` waits for the reply of a request whose caller lost it — **the
  prompt is not sent again**. It is the way to recover an interrupted run.
- `cancel` stops the generation behind a request. A request that is already
  finished cannot be cancelled (`cancelled: false`). The call is bounded
  (30 s) as well.

`status`, `resume` and `cancel` are the primitives of the backend contract:
the adapter implements them and the tests cover them, but the command of
10x-chat runs `ask` only today. The recovery workflow of the application — a
run that was interrupted and a session that can be picked up again — comes
with the migration of the providers.

## The busy policy

One ChatGPT window serves one request.

- **Inside one process** the asks are serialized: the second one waits for the
  first one. The backend reports `maxConcurrentRequests: 1` and enforces it at
  the backend boundary (not only in the review pipeline). The queue is keyed by
  the **ChatGPT account**, not by the command: two backend instances that
  drive one account share that in-process queue by default, whatever the CLI
  is called and whatever runner drives it. Two spellings of one command are
  one account, and one account runs one turn at a time. The key of the account
  can be set with the `accountKey` option; pass an explicit `queue` option only
  when you intentionally model a separate session boundary (tests do this).
- **Across processes** the CLI itself refuses the second one
  (`--busy fail`), and the refusal becomes a `busy` failure of the contract
  (`not_submitted` — the prompt was never sent). The in-process queue cannot
  coordinate separate OS processes, so concurrent process-level callers against
  the same account/session are still bounded by the CLI's own busy policy.

A queued request whose `AbortSignal` is already aborted, or becomes aborted
before it reaches the front of the queue, is removed and fails as `cancelled`
with `not_submitted`. An active request is cancelled through the backend's
normal cancellation path (`chatgpt-use cancel`) when possible; the backend
never blindly retries an unknown submission. The queue **waits for that cancel**
before it reports the outcome of the request: the caller may leave the process
right after the outcome, and a cancel that is still on its way would leave the
request of the external CLI alive — it holds the account of ChatGPT against
every other run.

A Ctrl+C is that abort: the command line cancels the request of the backend
and waits for the cancel before the process leaves. The review path waits for
the whole run to end — the run cannot end before the cancel of the request is
over — and leaves with the code of the signal (130 for a Ctrl+C, 143 for a
SIGTERM). The wait is bounded — an interrupt always ends the process, and a
backend that does not answer its cancel does not hold it: the cancel itself
has a timeout (30 s), a cancel that runs out is a `timeout` failure, and the
queue reports the outcome of the aborted request either way.

The cancel waits for the window of ChatGPT (`--busy wait`), it does not
refuse it: the abort kills the process of the request first, and the cancel
needs that window to stop the generation behind the request. The order of the
listeners of a signal is the order of their registration, and the listener of
the command line is registered first: the cancel is therefore explicit
(`src/core/interrupt.ts`), not a listener that races with the exit.

The wait inside the queue is measured and stamped on the answer and on the
failure (`queueWaitMs` and `activeSlots` of the contract). `activeSlots` is a
completion-time snapshot (including the request), not peak concurrency — a
caller that times a review can tell a slow provider from a request that waited
behind another one (see [review-pipeline.md](review-pipeline.md#the-timing-of-a-run)).

## What it supports

| Capability            |      | Why                                                     |
| --------------------- | ---- | ------------------------------------------------------- |
| Attachments           | yes  | `--file` and `--image`                                  |
| Streaming             | no   | the CLI answers in one piece                            |
| Cancellation          | yes  | `chatgpt-use cancel`                                    |
| Conversation reuse    | no   | `ask` has no "continue this conversation"                |
| Model selection       | yes  | the level of the composer                               |
| Image output          | no   | the plain `ask` mode returns text                       |
| Named sessions        | yes  | `--session` — the isolation of two Issues               |
| Schema answers        | yes  | `--output-schema` — one JSON value, validated           |

The matrix of every provider is [docs/capability-matrix.md](capability-matrix.md).

The `review` mode of the CLI and its agent loop are not used: the review
pipeline belongs to 10x-chat.

## The tests

The unit tests use a fake process runner — no browser, no login, no clock:

```bash
bun run test -- tests/backend-chatgpt-use.test.ts
```

The live scenario drives the real CLI and needs a logged-in ChatGPT:

```bash
TEN_X_CHAT_E2E_CHATGPT_USE=1 bun run test:e2e
```
