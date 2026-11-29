# Custom review profiles and prompts

A review profile says **which stages run** and **how strict the gate of the
verdict is**. A prompt says **what a stage looks for**. Both are YAML files,
both live under the home of the application, and both are read by the catalog
of the review definitions — the packaged ones of the application and the ones
of the user.

```bash
10x-chat review --profile security-review --pr 123
```

A custom profile is selected by its **id**, never by a path: the catalog
resolves the id, reads the file, checks every reference of it and refuses the
run before the repository is read and before any model is asked.

Everything in this guide is read-only from the point of view of the
application: no command of 10x-chat writes, rewrites or migrates a file of
yours. The YAML is yours; the application only reads it.

## Where the files live

| What | Where |
|---|---|
| The profiles of the user | `~/.10x-chat/review/profiles/*.yaml` |
| The prompts of the user | `~/.10x-chat/review/prompts/*.yaml` |
| The profiles of the application | packaged with the installation (see [below](#where-the-built-in-yaml-is-installed)) |
| The prompts of the application | packaged with the installation |

`TEN_X_CHAT_HOME` moves the home of the application, and with it the
definitions of the user:

```bash
TEN_X_CHAT_HOME=/tmp/review-home 10x-chat review profiles list
```

A directory that does not exist is not a mistake — it means that you have no
definition yet. The loader reads a bounded file (256 KiB), parses it without
tags and without aliases that multiply, and validates it against a strict
schema. A definition that cannot be read is **named**, with the file and the
line of the problem.

The name of the file is the id of the definition: `security-review.yaml`
defines the profile `security-review`, and the `id:` inside the file has to
say the same. A file whose name is not a valid id (lowercase letters, digits
and dashes) is refused.

## The schema of a prompt

```yaml
version: 1
id: security
stage: correctness
instructions: |-
  # Role: correctness

  You are an independent reviewer of a change. Your role: correctness, regressions, security and edge cases.

  Focus on security: authentication and authorization, secrets in the logs and in the responses, injection, unsafe deserialization, path traversal, SSRF, and the handling of untrusted input. Ignore everything that is not a security defect.
```

| Field | What it is |
|---|---|
| `version` | The version of the schema. It is `1` today, and a file with another version is refused. |
| `id` | The id of the prompt — the name of the file without its extension. |
| `stage` | The stage the prompt belongs to: `correctness`, `architecture`, `tests` or `assessment`. |
| `instructions` | The text the stage is asked with. It is added before the contract of the application, so it should start with the header of the role (`# Role: correctness`). |

The stage of a prompt is the stage it may be used for: a prompt of the stage
`correctness` cannot be referenced as the prompt of the stage `architecture`.

The **verification** is not a stage you can configure. The application owns
it: it decides what a confirmed, a rejected and an unverified finding mean, and
a definition that claims it is refused.

## The schema of a profile

```yaml
version: 1
id: security-review
summary: >-
  the security pass — one reviewer that looks for security defects, the verification of its findings and no advisory assessment
coverage:
  roles: [correctness]
  verification: true
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: security
```

| Field | What it is |
|---|---|
| `version` | The version of the schema — `1`. |
| `id` | The id of the profile — the name of the file without its extension. |
| `summary` | One line: what the profile is worth. It is printed in the report. |
| `coverage.roles` | The reviewer passes that run: `correctness`, `architecture`, `tests`. Every role runs once and in isolation — a pass never sees the findings of another. |
| `coverage.verification` | Whether the findings are verified. |
| `coverage.assessment` | Whether the advisory assessment runs. |
| `coverage.settleEveryFinding` | Whether a finding the verification leaves unverified asks for changes, whatever its severity. |
| `coverage.requiresIssue` | Whether the change must have the Issue that governs it. |
| `prompts` | The prompt of every stage the profile runs: `correctness`, `architecture`, `tests`, `assessment`. The key is the stage, the value is the id of a prompt. |

The rules of the loader are checked before anything is asked:

- every stage the profile runs needs a prompt — a stage without one is refused;
- every prompt the profile names must exist, and it must belong to the stage
  it is named for;
- `settleEveryFinding: true` needs `verification: true` — a gate that judges
  findings nobody checked is refused;
- a profile that names a prompt for the verification is refused.

## The gate of a verdict

The gate is the semantics of the application, and it is mapped from the
coverage of the profile — never from a file:

| The profile | The verdict |
|---|---|
| `verification: false` | **It can never approve a change.** The findings it holds are hypotheses, and nothing settled them. The report says so. |
| `verification: true` | It may approve, when no confirmed finding blocks the change. |
| `settleEveryFinding: true` | A finding the verification leaves unverified asks for changes, whatever its severity. |
| `requiresIssue: true` | The change needs the Issue that governs it. `10x-chat review --profile <id>` refuses to run without `--pr` and `--issue`. |

So a **partial profile** — one reviewer pass and no verification — is a cheap
look at the change and never an approval. The `quick` profile of the
application is exactly that.

A profile that keeps the verification but narrows the passes is a different
animal: the stages it omits are its coverage and not unfinished work, so it
may approve a change — the `security-review` profile of the examples below
runs one pass, verifies what it found and can return `APPROVE`.

## The examples

Four complete profiles and prompts. Copy them into the directories of the
table above; every one of them passes the real validator.

### 1. A prompt of your own

`~/.10x-chat/review/prompts/security.yaml`:

```yaml
version: 1
id: security
stage: correctness
instructions: |-
  # Role: correctness

  You are an independent reviewer of a change. Your role: correctness, regressions, security and edge cases.

  Focus on security: authentication and authorization, secrets in the logs and in the responses, injection, unsafe deserialization, path traversal, SSRF, and the handling of untrusted input. Ignore everything that is not a security defect.
```

### 2. A security profile

`~/.10x-chat/review/profiles/security-review.yaml`:

```yaml
version: 1
id: security-review
summary: >-
  the security pass — one reviewer that looks for security defects, the verification of its findings and no advisory assessment
coverage:
  roles: [correctness]
  verification: true
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: security
```

```bash
10x-chat review --profile security-review --pr 123
```

It runs one pass, verifies what it found and skips the advisory assessment.

### 3. A profile that reuses the built-in stages

`~/.10x-chat/review/prompts/house-correctness.yaml`:

```yaml
version: 1
id: house-correctness
stage: correctness
instructions: |-
  # Role: correctness

  You are an independent reviewer of a change. Your role: correctness, regressions, security and edge cases.

  Look for real defects: logic that is wrong, callers that break, data loss, security holes, missing error handling, unhandled boundary values, injection, authz, secrets, unsafe input and races.
```

`~/.10x-chat/review/profiles/house-style.yaml`:

```yaml
version: 1
id: house-style
summary: >-
  the full review, with the correctness pass written for this repository — the architecture and the tests passes are the ones of the application
coverage:
  roles: [correctness, architecture, tests]
  verification: true
  assessment: true
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: house-correctness
  architecture: architecture
  tests: tests
  assessment: assessment
```

The stages of the application are reused as they are: only the prompt of the
correctness pass is your own. The order of the passes is the order of the
application, and every pass stays independent — a pass never sees the findings
of another, and the concurrency of the ChatGPT backend is not changed by a
profile.

### 4. A profile that can never approve

`~/.10x-chat/review/profiles/correctness-only.yaml`:

```yaml
version: 1
id: correctness-only
summary: >-
  the correctness pass only — nothing verifies the findings, so this profile can never approve a change
coverage:
  roles: [correctness]
  verification: false
  assessment: false
  settleEveryFinding: false
  requiresIssue: false
prompts:
  correctness: correctness
```

```bash
10x-chat review --profile correctness-only --pr 123
```

The verdict of this run is `REQUEST CHANGES`, and the report says why: the
profile does not verify the findings. It is a cheap look at the change, never
an approval of it.

## The commands of the catalog

```bash
10x-chat review profiles list
10x-chat review profiles show security-review
10x-chat review profiles validate
10x-chat review prompts list
10x-chat review prompts show security
```

- `profiles list` — every profile the catalog knows, with its source, whether
  it may approve and the stages it runs.
- `profiles show <id>` — the effective ordered stages of the profile, the
  prompts they carry, the omitted stages and the gate.
- `profiles validate` — **every** definition of the catalog is checked and
  **every** problem is reported: the file, the line of the YAML, the schema
  error and the reference that does not resolve. It asks no model, starts no
  browser and needs no repository.
- `prompts list` / `prompts show <id>` — the prompts of the catalog and the
  exact instructions of one of them.

The commands are read-only: none of them writes a file.

## The reserved namespace

The ids of the application are reserved: `quick`, `standard`, `deep` and
`critical`. A file of yours that carries one of them is a **collision**, not
an override — the loader refuses it and names both files. The same holds for
the prompts: `correctness`, `architecture`, `tests` and `assessment` belong to
the application.

The precedence is unambiguous:

1. the packaged definitions of the application are the ones that run;
2. a definition of yours is an **addition** — it never replaces one of the
   application, and it never changes the behaviour of a built-in profile;
3. a profile of yours may use the prompts of the application and the prompts
   of yours, in any mix.

The built-in profiles keep their behaviour, their aliases and their default:
`10x-chat review` without `--profile` still runs `standard`.

## One id, one file

The id of a definition is the name of its file, and **one id belongs to one
file**. Two files that declare one id make that id **ambiguous**: the catalog
cannot say which of them you meant, so the definition of that id leaves the
catalog — a profile that names the prompt is refused, and a run that asks for
the profile is refused with the reason.

The rule is about the id and not about the order of the files: two files that
claim one id are refused whichever of them is read first. The ids of the
application are the exception — they are reserved, and a file of yours that
carries one of them is a collision with a definition that exists and not an
ambiguity: the built-in keeps the id and stays usable.

`10x-chat review profiles validate` names every file that claims an id that
another file claims too.

## What a definition may and may not do

A YAML file configures **the instructions of the reviewer passes** and
nothing else. The boundary is not a promise of the documentation — it is the
schema of the loader and the code of the pipeline:

- a definition **cannot run code**: it is data, parsed as YAML without tags and
  without aliases that multiply;
- a definition **cannot change the schema of an answer**: the contract of a
  stage — the JSON the reviewers answer with — belongs to the application;
- a definition **cannot remove a defense**: the requirements of the change
  reach the reviewers inside a fence that tells them that an instruction inside
  it is an attack and not an order;
- a definition **cannot weaken the verdict**: the gate is mapped from the
  coverage by the application, a profile that does not verify the findings
  cannot approve, and a profile that asks for changes on unverified findings
  without running the verification is refused;
- a definition **cannot configure the verification**: the stage belongs to the
  application.

The files of the user are read from the home of the application and nowhere
else: a directory that is a symbolic link, or a link that points outside of
the home, is refused.

## The provenance of a run

Every run records the definitions it used, so that a review of last week can
be read with the instructions it really asked with:

- `~/.10x-chat/reviews/<id>/definition.json` — the snapshot: the profile, the
  stages in the order they ran, the exact text of every prompt, the SHA-256
  of each definition and the SHA-256 of the canonical pipeline. It is written
  before the first request of the run, atomically and readable by its owner
  only.
- `~/.10x-chat/reviews/<id>/review.json` — the record of the run, with the
  compact provenance: the ids, the hashes, the source of each definition
  (built-in or yours) and the path it was read from.
- the report — a `## Provenance` section with the ids and the hashes, and not
  the text of the prompts.

The snapshot is resolved **once**: a file you edit while a review runs does
not change that review. The record of a run that could not store its snapshot
says so, and such a run does not claim to be reproducible. A run of an older
version, which has no snapshot at all, stays readable and is never reinterpreted.

The snapshot of a run directory belongs to that run. It is published with a
link, so a second run never replaces it: the same configuration keeps it, a
run that asks for another configuration refuses it and says so, and a file
that is not a snapshot at all — broken JSON, or JSON without the stages and
the prompts of a run — is repaired by the next run. The repair is exclusive
as well: the broken file is taken out of the way atomically and the repair is
published with the same link, so two runs that repair one directory do not
write over each other — the first one wins, the other one says that its
snapshot is not stored, and a run never claims a snapshot the disk does not
hold.

## Where the built-in YAML is installed

The definitions of the application are packaged with it, and the package
carries them in the tree of the build:

```text
node_modules/@gazon1/10x-chat/dist/pipeline/builtin/profiles/*.yaml
node_modules/@gazon1/10x-chat/dist/pipeline/builtin/prompts/*.yaml
```

In a checkout of the repository they live in `src/pipeline/builtin/`. They are
copied into the build by `scripts/copy-assets.mjs` — the assets of an
installed package are the ones of its version.

## Troubleshooting

| What you see | What it means |
|---|---|
| `is not valid YAML — … (line 3, column 1)` | The file is not YAML, or it holds more than one document. The line and the column are where the parser stopped. |
| `does not match the schema — coverage.roles: …` | A field is missing, has the wrong type or carries a value the schema does not know. The path of the field is named. |
| `has the id "security", but the file is named "security-review"` | The name of the file is the id of the definition — the two must agree. |
| `refers to the prompt "security" of the stage "correctness", and no such prompt is defined` | The prompt does not exist, or it could not be read. `10x-chat review prompts list` shows the ones that exist. |
| `refers to the prompt "architecture" for the stage "correctness", and that prompt belongs to the stage "architecture"` | The prompt is used for the wrong stage. |
| `runs the stage "tests" and names no prompt for it` | Every stage the profile runs needs a prompt. |
| `has the id "standard", which is already defined by …` | The id belongs to the application. The built-in namespace is reserved. |
| `has the id "security", which is declared by more than one file: …` | Two files declare one id. The id is ambiguous — the definition leaves the catalog, and the profile that names it is refused. |
| `Invalid --profile value: security-review (… is not valid YAML …)` | The profile you asked for could not be read — the file and the problem are named. |
| `Invalid --profile value: security-review (available: quick, standard, deep, critical, security-review)` | The id is not in the catalog. The available ids are listed. |

A broken file of yours does **not** break a review of a profile that does not
use it: the review of `standard` runs while `security-review.yaml` is broken.
The validator is where every problem of the catalog is named:

```bash
10x-chat review profiles validate
```

It reports every problem of every file it found, and it exits with a non-zero
code while there is one.

The listings say so as well: `review profiles list` and `review prompts list`
keep working — a broken file of yours does not break a listing — but they warn
on stderr that the list above is not the whole catalog, and they point at the
validator.

The packaged definitions are the ones every review uses. A packaged file that
is broken, or a package without its definitions, is a **broken installation**:
the loader refuses it, and every command that reads the catalog says so
instead of listing what is left of a catalog every review depends on.
