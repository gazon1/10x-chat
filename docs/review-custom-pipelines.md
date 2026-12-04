# Custom review profiles and prompts

A review profile says **which stages run** and **how strict the gate of the
verdict is**. A prompt says **what a stage looks for**. Both are YAML files,
and all of them are read by the catalog of the review definitions — the
packaged ones of the application, the ones of your home and — only when you
ask for it — the ones of the repository you work in.

```bash
10x-chat review --profile security-review --pr 123
```

A custom profile is selected by its **id**, never by a path: the catalog
resolves the id, reads the file, checks every reference of it and refuses the
run before the repository is read and before any model is asked.

Everything in this guide is read-only from the point of view of the
application: no command of 10x-chat writes, rewrites or migrates a file of
yours — except the two commands of the lifecycle, `10x-chat review init` and
`10x-chat review prompts|profiles reset`, which write **into the home of the
application** and never into a repository.

## Where the files live

| What | Where |
|---|---|
| The editable copies of the built-in definitions | `~/.10x-chat/review/profiles/*.yaml`, `~/.10x-chat/review/prompts/*.yaml` |
| The profiles of your own | the same directory, any name |
| The prompts of your own | the same directory, any name |
| The profiles of a repository | `<worktree>/.agents/10x-chat/review/profiles/*.yaml` |
| The prompts of a repository | `<worktree>/.agents/10x-chat/review/prompts/*.yaml` |
| The packaged defaults of the application | packaged with the installation (see [below](#where-the-built-in-yaml-is-installed)) |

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

## The three layers of the catalog

The catalog reads three layers. Two of them are trusted, and the third one is
not:

| The layer | Where it is read from | What it is | When it is read |
|---|---|---|---|
| **built-in** | the package of the application | the defaults of every review | always |
| **user** | `~/.10x-chat/review/{profiles,prompts}` | your copies, editable | always |
| **project** | `<worktree>/.agents/10x-chat/review/{profiles,prompts}` | what the repository asks for | **only with `--project-config`** |

A **trusted** layer replaces the definitions of the layers below it **id by
id**: a file `correctness.yaml` of your home replaces the packaged prompt
`correctness`. The replacement is by id, not by file: the name of the file is
the id, and the `id:` inside it has to agree. The layer of a repository is the
exception — it only ever **adds** (see [below](#the-layer-of-a-repository-is-not-trusted)).

Three rules follow from it, and they are the whole of the precedence of the
trusted layers:

- **the same id in two trusted layers is an override, not a collision** — the
  higher trusted layer wins, and the commands say which layer a definition
  comes from (`built-in`, `user` or `project`);
- **the same id in two files of one layer is an ambiguity** — the id leaves the
  catalog and the validator names the files that claim it;
- **a broken file of a higher layer shadows the id** — the catalog never falls
  back to the definition of a lower layer silently. A review that ran the
  packaged prompt instead of your broken copy would run a review you did not
  ask for.

The layer of a definition is named everywhere: `review profiles list` and
`review prompts list` show it in the `SOURCE` column, `review profiles show`
and `review prompts show` print it, and `10x-chat doctor` checks the whole
catalog of the machine — the home and the repository of the working directory.

### The layer of a repository is not trusted

The code that is reviewed must not be able to change the review itself: a
pull request that ships a `correctness.yaml` would otherwise rewrite the
instructions of the reviewers and the gate of the verdict. The layer of a
repository is therefore **additive and opt-in**:

- **it is not read by default** — a review reads the packaged definitions and
  the ones of your home. The command reads the layer of the repository only
  when you ask for it:

  ```bash
  10x-chat review --project-config --pr 150
  10x-chat review profiles list --project-config
  10x-chat review prompts list --project-config
  ```

- **it never replaces a trusted definition** — an id that the built-in layer
  or your home already owns is **refused**, and the refusal is named: the
  built-in prompt is the one that runs, and the report says that the
  repository was not allowed to replace it. An id is owned by the layer that
  **claims** it, not only by the layer that defines it: a file of your home
  that is broken, or that two files of your home declare, still owns the id
  it is named after. A repository that took such an id over would turn a
  broken override of yours into the definition that runs — the refusal names
  the owner and says whether the id is defined (`which is already defined by
  the … layer`) or only claimed (`which the … layer claims`);

- **it may not weaken what the application owns** — a profile of the repository
  that turns the **verification** or the **advisory assessment** off is
  **refused and named**, not repaired in silence. The verification of the
  findings and the assessment belong to the application: a repository that
  switched them off would decide the verdict of its own review. The rest of
  the coverage is yours to choose — the roles, `settleEveryFinding` and
  `requiresIssue` are free, because you name the profile yourself;

- **a broken file of the repository is a problem of the repository** — it never
  removes a definition of a trusted layer. The trusted definition stays where
  it is;

- **the ambiguity of two files of the repository never touches a trusted
  definition** — the id that two files claim leaves the catalog, and the ids of
  the trusted layers stay theirs.

A run that read the layer says so in its *Provenance* section:

```text
- Project configuration: enabled — /home/you/project
  - It added profiles: security-review
  - It added prompts: security
  - It was not allowed to add: correctness (prompts) — has the id "correctness", which is already defined by the built-in layer — a repository may not replace a definition
```

The additions are named **per kind**: a profile and a prompt live in two
namespaces, and a repository may add both of the same id — a list of bare ids
cannot say which is which.

A run that did not read it says that too — the absence of the layer is part of
the provenance of a review.

### The editable copies of the built-in definitions

The built-in definitions are the defaults of the application, and they are
read-only in the package. `10x-chat review init` materializes them into the
home of the application, where they become yours to edit:

```bash
10x-chat review init
```

The command is **idempotent**: it writes what is missing and leaves every file
that is already there alone — an edit is never overwritten by an
initialization. The copies are written atomically (beside their final name and
moved onto it) and privately (`0600` for a file, `0700` for a directory), and a
directory that is a symbolic link is refused: the definitions may not live
outside of the home of the application.

When a built-in definition is lost or botched, it comes back from the package:

```bash
10x-chat review prompts reset correctness   # one prompt
10x-chat review profiles reset standard      # one profile
10x-chat review prompts reset --all          # every built-in prompt
10x-chat review profiles reset --all         # every built-in profile
```

The reset replaces the file of the id it was asked about and nothing else —
your own definitions are not touched, and the bulk reset needs the explicit
`--all` flag.

A **competing definition** of the same id is removed with it: a file
`correctness.yaml` next to `correctness.yml` makes the id ambiguous, and the
reset leaves the home with exactly one file of it. A competing definition is a
file that claims the id — the extension is `.yaml` or `.yml` — and the rules
are the rules of the catalog:

- a **regular file** of that id is removed;
- a **link** of that id is removed as a link: the link itself is gone, and the
  file it names is never touched;
- a **directory** of that id (or anything else that is not a regular file) is
  an **obstacle**: the reset never removes a tree, it says that the catalog
  still holds an error because of it, and it exits with a failure — it does
  not report a success that leaves the directory broken.

A file that does **not** claim the id is not a definition at all: `correctness.md`,
`correctness.backup` and a directory `correctness.notes/` belong to you, the
catalog looks away from them, and the reset leaves them alone: it restores a
definition, it does not clean the directory.

The two rules are the same rule: after a **successful** reset the catalog
loads without an error, and a file that is not a definition never was one.

### The definitions of a repository

A repository can ship its own review definitions and its own skills. They live
under the `.agents` directory of the **worktree root** — the directory that
holds `.git`, found by walking up from the working directory, so a command that
runs in a nested directory finds the repository of its own:

```text
<worktree>/.agents/10x-chat/review/profiles/<id>.yaml
<worktree>/.agents/10x-chat/review/prompts/<id>.yaml
<worktree>/.agents/skills/<name>/SKILL.md
```

A skill is a directory with a `SKILL.md` in it, in the format of the Agent
Skills: a frontmatter with a `name` that matches the name of the directory and
a `description`, and the instructions below it.

```bash
10x-chat skill list           # the skills of the repository
10x-chat skill show <name>    # the text of one of them
```

A skill of a repository is **data**: it is read and shown, and it is never
executed, because the repository holds it. A file that is a symbolic link, a
file that is not a regular file, a file that is not valid UTF-8 and a file
larger than 256 KiB are refused, and a frontmatter without a name or without a
description is a problem the doctor names.

The identity of the file is taken before it is opened and compared with the
one it has when it is read: a `SKILL.md` that was replaced between the check
and the read is refused by name, and so is a skill whose directory was
replaced in the meantime. The skill that is shown is the skill that was
checked.

The definitions of a repository are read through the same boundary: a file that
is a link — even a link to a file of the same directory — a file that is not a
regular file, a file that is not valid UTF-8, a file that is larger than 256 KiB
and a file that was replaced while it was read are all refused by name. A path
that points outside of the worktree is not a definition of the repository, and
it is refused as well.

The boundary holds against a definition that is a link, a special file or a
file that changed while it was read. It does not hold against a process that
rewrites the whole directory tree at the same moment: Node.js cannot pin the
walk from the root to the file to one set of directory descriptors
(`openat`/`openat2` do not exist there). The boundary is about the files of a
definition, not about a race against a writer of the same directory.

A directory that is not inside a repository has no project definitions and no
project skills, and that is not an error: the catalog holds the packaged
defaults and the ones of your home, exactly as before.


## The schema of a prompt

A prompt says what a stage is about, and the application decides what a stage
means. The format of a prompt has **one** shape, and the **version** of the
file names it: a **structured** prompt, which names the title and the objective
of the role, the ordered workflow of the steps with their checklists, and the
boundaries of the stage.

```yaml
version: 2
id: security
stage: correctness
role:
  title: security
  objective: >-
    You are an independent reviewer of a change. Focus on security: authentication and authorization, secrets in the logs and in the responses, injection, unsafe deserialization, path traversal, SSRF, and the handling of untrusted input. Ignore everything that is not a security defect.
workflow:
  - instruction: Read the repository before you judge — inspect the current state of the code the change touches, before you propose a correction.
    checklist:
      - the callers and call sites of the change
  - instruction: Report all the independently actionable defects of the change.
  - instruction: The smallest complete correction of every finding — not a patch of the symptom, not a redesign.
boundaries:
  owns:
    - correctness
    - security
  excludes:
    - architectural redesign
```

| Field | What it is |
|---|---|
| `version` | The version of the format — `2`. A file of any other version is refused, by the name of the version it carries. |
| `id` | The id of the prompt — the name of the file without its extension. |
| `stage` | The stage the prompt belongs to: `correctness`, `architecture`, `tests` or `assessment`. |
| `role.title` | The title of the role — the heading of the instructions the stage is asked with. |
| `role.objective` | The objective of the role — the first paragraph of the instructions. |
| `workflow` | The ordered steps of the work: each one carries an `instruction` and an optional `checklist` of the points the step asks to check. The steps are numbered in the order of the file, and the number is how a step is named. |
| `boundaries.owns` | The work the stage owns — the kinds of defect it looks for. |
| `boundaries.excludes` | The work the stage does not own — the redesigns and the plans. |

The prompt is rendered into the instructions of the stage before the run: the
steps are numbered in the order of the file, the checklist of a step is nested
under it, and the boundaries become the owns and excludes of the role. The
rendering is deterministic and readable — no template, no evaluation, no
interpolation of anything but the values the author wrote.

A prompt of the version 1 format — a document whose whole is one `instructions`
string — is not read: the application has one format of a prompt, and a file of
another version is refused by the name of the version it carries.

#### The copies `review init` left behind

`review init` writes an editable copy of every built-in definition into
`~/.10x-chat/review/`, and it never overwrites a file that is already there.
That rule is right for a file you edited and wrong for one you never touched:
after an upgrade, an untouched copy of a version 1 prompt is exactly the file
this version refuses, and a home full of them used to come up with an **empty
catalog** — every built-in profile referring to a prompt that could not be read.

The copy of an older built-in definition is therefore recognised by **the bytes
a release shipped** (`src/pipeline/superseded.ts` holds their SHA-256), and it
is not an edit:

| What the file is | What happens |
|---|---|
| An untouched copy of a built-in definition of an older format | The packaged definition runs in its place, the copy is named, and `review prompts reset <id>` replaces it with the current bytes |
| A copy of a built-in definition that you edited | Left exactly as it is — the format is refused with the migration, and the file is yours |
| A prompt you wrote yourself in an older format | Left exactly as it is — the refusal names the version and the shape to write instead |

Nothing is guessed: a copy is recognised only when its bytes are the ones a
release wrote **and** the file is named after the id those bytes declare. A file
that carries the content of one definition under the name of another is not a
copy — it is a file you moved, and it is read as yours.

The commands say which copies are left: `review prompts list`,
`review prompts validate` and `review profiles validate` name them, and
`review init` names the ones that are behind — it replaces nothing, because a
file of the home is never replaced by a command the user did not name:

```bash
10x-chat review prompts list    # names every copy that is not the one that runs
10x-chat review init            # names the copies that are behind
10x-chat review prompts reset correctness  # replaces one copy with the packaged definition
```

The format versions of prompts and profiles are versioned independently: the
prompt format is `2`, and the profile format is `1`.

The stage of a prompt is the stage it may be used for: a prompt of the stage
`correctness` cannot be referenced as the prompt of the stage `architecture`.

### Migrating a prompt of the version 1 format

The version 1 format is **no longer supported**. A file of it is refused by
the name of its version, and the refusal says which format to write instead.
The file is never converted: the old format was a single block of prose, and
there is no algorithm that recovers a workflow from prose. The migration is a
**manual** task — you read what the old prompt said, and you write the
structure that means it.

#### What version 1 was

One field, and one only:

```text
version: 1
id: house-security
stage: correctness
instructions: |-
  # Independent security reviewer

  Look only for security defects: injection, authz, secrets, unsafe input, and
  never a missing null check — that is the correctness pass.

  Check the callers of every function the change touches, and report only what
  you can prove from the source. Do not propose a redesign of the module.

  Answer with the JSON below, without prose around it: { "findings": [...],
  "decisions": [...] }
```

#### What each version 2 field is for

| Field | What it is for | How to write it |
|---|---|---|
| `role.title` | The heading of the instructions — the name of the role as the model meets it. | The old heading, if it had one; otherwise the name of the stage and the role in one line. |
| `role.objective` | The whole task in one paragraph, before the steps: who the model is and what it judges. | The opening paragraph that says what the role is for. It is a summary — the details belong in the steps, not here twice. |
| `workflow[].instruction` | **One** piece of the work the stage performs: a thing to look for, to check, or to do. | One paragraph of the old text that names one piece of work. Split at the point where the subject changes; never merge two pieces into one step. |
| `workflow[].checklist` | The points under a step — what that step must not forget. | The list the old text already carried, if it carried one; the examples inside a paragraph, when they are a list of things of one kind. |
| `boundaries.owns` | The kinds of work the stage owns — what it is allowed to report. | The kinds of defect the old text named as its own, as words: `security`, `correctness`, `tests`. When the old text named none, name the kind the stage is for. |
| `boundaries.excludes` | The work the stage must **not** do: the redesigns, the other roles' work, the follow-up plan. | Every prohibition the old text stated — "do not propose a redesign", "that is the correctness pass", "do not create issues". A prohibition left in a step reads as a suggestion; a boundary reads as a limit. |

Two rules decide where a sentence goes:

1. **A prohibition is a boundary, never a step.** "Do not ...", "never ...",
   "that is <another role>'s work" belong in `boundaries.excludes`. A step
   asks for work; a boundary forbids it.
2. **A step is one piece of work.** If a paragraph carries two verbs that act
   on different things ("check the callers" and "report only what you can
   prove"), it is two steps — or one step and one rule, when the second is the
   standard the first is judged by.

#### The same prompt as version 2

```yaml
version: 2
id: house-security
stage: correctness
role:
  title: Independent security reviewer
  objective: >-
    You are an independent reviewer of a change. Look only for security
    defects, and prove each one from the source.
workflow:
  - instruction: Look only for security defects.
    checklist:
      - injection and unsafe deserialization
      - authentication and authorization
      - secrets in the logs and in the responses
  - instruction: Check the callers of every function the change touches.
  - instruction: Report only what you can prove from the source.
boundaries:
  owns:
    - security
  excludes:
    - the correctness pass and its missing null checks
    - a redesign of the module
```

Why each piece of the old text landed where it did:

- The heading became `role.title`, and the opening sentence
  `role.objective` — the role, in one paragraph.
- "Look only for security defects" stayed a step: it is the work. Its list of
  kinds became its `checklist` — the same words, now nested under the step
  they belong to.
- "Check the callers ..." is a second kind of work, so it is a second step.
- "Report only what you can prove from the source" is the standard a finding
  is judged by. It is a step of its own and not a boundary: it asks for work,
  it does not forbid any.
- "never a missing null check — that is the correctness pass" **left the
  workflow**: it is the other role's work, so it is a boundary, together with
  "do not propose a redesign".
- The JSON block of the old prompt **is not migrated at all**. The schema of
  the answer is the contract of the application: it is added to every prompt
  whether the definition carries it or not, and a copy of it in a definition
  is a copy that drifts from the real one.

#### Check the migration before you run it

A migrated prompt is not correct because it validates: the schema proves the
shape, not the meaning. Render it and read it as the model will:

```bash
10x-chat review prompts show house-security
```

Then walk the old prompt sentence by sentence and find each one in the
rendered text:

- every **requirement** of the old text is an `instruction` or an item of a
  `checklist`, in the words that still mean it;
- every **condition or exception** ("only when", "unless", "except") is still
  attached to the requirement it limits;
- every **prohibition** is in `boundaries.excludes`, and no prohibition is
  left inside a step;
- every **example** the model must follow is still there — an example that was
  dropped is a requirement that was dropped;
- the old answer schema, if it had one, is **not** in the definition: the
  application's contract closes the prompt, and the copy would only disagree
  with it.

The rendered prompt ends with the contract of the application — the schema of
the answer, the rules and the fencing of the untrusted data. That part is not
yours to migrate and never was.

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
| `version` | The version of the schema — `1`. A file with another version is refused by the name of the version it carries. |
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

A profile of the **repository** is held to one rule more: it may not turn the
`verification` or the `assessment` off. Those two belong to the application,
and a repository that switched them off would decide the verdict of its own
review — so such a profile is refused and named, not repaired in silence. The
rest of the coverage is yours: the roles, `settleEveryFinding` and
`requiresIssue` of a profile of the repository are free, because you name the
profile yourself.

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
version: 2
id: security
stage: correctness
role:
  title: security
  objective: >-
    You are an independent reviewer of a change. Focus on security: authentication and authorization, secrets in the logs and in the responses, injection, unsafe deserialization, path traversal, SSRF, and the handling of untrusted input. Ignore everything that is not a security defect.
workflow:
  - instruction: Read the repository before you judge — inspect the current state of the code the change touches, before you propose a correction.
    checklist:
      - the callers and call sites of the change
  - instruction: Report all the independently actionable defects of the change.
  - instruction: The smallest complete correction of every finding — not a patch of the symptom, not a redesign.
boundaries:
  owns:
    - correctness
    - security
  excludes:
    - architectural redesign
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
version: 2
id: house-correctness
stage: correctness
role:
  title: Independent house correctness reviewer
  objective: >-
    You are an independent reviewer of a change. Your role: correctness, regressions, security and edge cases.
workflow:
  - instruction: Read the repository before you judge, and report all the independently actionable defects of the change.
    checklist:
      - logic that is wrong, callers that break, data loss
      - security holes, missing error handling, unhandled boundary values
      - injection, authz, secrets, unsafe input and races
boundaries:
  owns:
    - correctness
    - security
  excludes:
    - architectural redesign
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
10x-chat review prompts validate
10x-chat review prompts list
10x-chat review prompts show security
```

- `profiles list` — every profile the catalog knows, with its source, the path
  it was read from, its format version, whether it may approve and the stages
  it runs.
- `profiles show <id>` — the effective ordered stages of the profile, the
  prompts they carry, the omitted stages, the format version and the gate.
- `profiles validate` — **every** definition of the catalog is checked and
  **every** problem is reported: the file, the line of the YAML, the schema
  error and the reference that does not resolve. It asks no model, starts no
  browser and needs no repository.
- `prompts validate` — the same check as `profiles validate`, for a reader who
  is migrating a prompt: every problem of **every prompt** is reported in one
  run, never the first one, and the copies of an older built-in definition that
  are still in the home are named separately from the files you have to
  rewrite.
- `prompts list` / `prompts show <id>` — the prompts of the catalog and the
  exact instructions of one of them, with their path and their format version.

The **format version** of a definition is the `version` of its own file. The
commands report it, so that a file of a newer version is visible before it is
run, and a file of a version this application does not read is refused by the
name of that version.

The commands are read-only: none of them writes a file. The two commands of
the lifecycle — `10x-chat review init` and `10x-chat review prompts|profiles
reset` — are the only ones that write, and they write into the home of the
application.

## The ids of the application are overridable

`quick`, `standard`, `deep` and `critical` are the ids of the packaged
profiles; `correctness`, `architecture`, `tests` and `assessment` are the ids
of the packaged prompts. They are **not reserved**: a file of yours that
carries one of them **replaces** the definition of that id — the copy in your
home, or the copy in the repository, whichever layer is higher.

So the precedence is unambiguous:

1. the packaged definitions of the application are the ones that run;
2. a definition of yours with the id of a packaged one is an **override** of
   that id, nothing else — the other ids keep the packaged definition;
3. a definition of yours with an id of its own is an **addition**;
4. a profile of yours may use the prompts of any layer, in any mix.

The packaged profiles keep their behaviour, their aliases and their default:
`10x-chat review` without `--profile` still runs `standard`. Only the
definition of the id you overrode changes.

## One id, one file per layer

The id of a definition is the name of its file, and **one id belongs to one
file inside one layer**. Two files of the **same** layer that declare one id
make that id **ambiguous**: the catalog cannot say which of them you meant, so
the definition of that id leaves the catalog — a profile that names the prompt
is refused, and a run that asks for the profile is refused with the reason.

The rule is about the id and not about the order of the files: two files that
claim one id are refused whichever of them is read first.

Across layers the same id is an override and not an ambiguity (see the
section above) — the ambiguity is only ever inside one layer.

`10x-chat review profiles validate` names every file that claims an id that
another file of the same layer claims too.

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
  compact provenance: the ids, the hashes, the source of each definition, the
  **layer** it was read in (`built-in`, `user` or `project`) and the path it
  was read from.
- the report — a `## Provenance` section with the ids, the hashes, the layer
  and not the text of the prompts.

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

The packaged files are **read-only defaults**. To edit one, materialize it
into your home first:

```bash
10x-chat review init          # writes every packaged profile and prompt
10x-chat review prompts reset correctness   # restores one packaged prompt
```

Nothing is written by the installation and no package lifecycle script runs:
the copies appear when you ask for them. See *The editable copies of the
built-in definitions*.

## Troubleshooting

| What you see | What it means |
|---|---|
| `is not valid YAML — … (line 3, column 1)` | The file is not YAML, or it holds more than one document. The line and the column are where the parser stopped. |
| `does not match the schema — coverage.roles: …` | A field is missing, has the wrong type or carries a value the schema does not know. The path of the field is named. |
| `has the id "security", but the file is named "security-review"` | The name of the file is the id of the definition — the two must agree. |
| `refers to the prompt "security" of the stage "correctness", and no such prompt is defined` | The prompt does not exist, or it could not be read. `10x-chat review prompts list` shows the ones that exist. |
| `refers to the prompt "architecture" for the stage "correctness", and that prompt belongs to the stage "architecture"` | The prompt is used for the wrong stage. |
| `runs the stage "tests" and names no prompt for it` | Every stage the profile runs needs a prompt. |
| `has the id "standard", which is already defined by …` | The id is defined in two layers. That is an **override**, not an error: the higher layer wins and the commands name its source. |
| `has the id "security", which is declared by more than one file: …` | Two files of the **same** layer declare one id. The id is ambiguous — the definition leaves the catalog, and the profile that names it is refused. |
| `has the id "security", which the user layer claims — a repository may not replace a definition` | The id is **claimed** by a file of your home that could not be read, or that two files of your home declare. The repository may not take it over: a broken override of yours is not an invitation to the repository. |
| `Invalid --profile value: security-review (… is not valid YAML …)` | The profile you asked for could not be read — the file and the problem are named. |
| `Invalid --profile value: security-review (available: quick, standard, deep, critical, security-review)` | The id is not in the catalog. The available ids are listed. |
| `carries the format version 3, which this version of the application does not read — the prompt format is 2.` | The file declares a prompt format this version of the application does not read — the prompt format is version 2. The definition is refused, and the id it carries still shadows the lower layer. A version 1 file carries the sentence that says what to write instead. |
| `carries the format version 2, which this version of the application does not read — the profile format is 1.` | The file declares a profile format this version of the application does not read — the profile format is version 1. The definition is refused, and the id it carries still shadows the lower layer. |
| `is not a regular file` | A `.yaml` or a `.yml` of a definition is a directory, a link or something else. Only the names that claim an id are read, and they are read strictly. |
| `The reset of "correctness" was applied, but … is a directory` | A directory claims the id `correctness`. The reset never removes a tree: remove the directory yourself and run the reset again. |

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
