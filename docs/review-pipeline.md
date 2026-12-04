# The review pipeline

The pipeline owns a review: it collects the context of the change, asks
independent reviewers for findings, verifies the findings against the source,
adds an advisory post-review assessment of the remediation plan, and writes
the report.

It is ordinary TypeScript. It depends on the **AI backend contract**
(`src/backend/contract.ts`) and on the repository — never on Playwright, never
on a provider module, never on a selector. It runs against the fake backend
without a browser and without credentials.

## The steps

Every step has a stable id. The outcome of every step is reported in the
*Checks* table of the report and persisted in `review.json`. The set of ids is
fixed: a step that the selected profile omits is reported as `skipped` with
the reason, never dropped from the table (see *The profiles*).

| Step id | What it does |
|---|---|
| `collect-context` | The PR metadata, the base and head commits, the changed files and the page of the change on GitHub. |
| `build-bundle` | The brief: the GitHub coordinates of the change, the changed files and the conventions — no file is attached. |
| `review-correctness` | The correctness, regression and security pass. |
| `review-architecture` | The architecture, maintainability, compatibility and scope pass. |
| `review-tests` | The tests and verification pass. |
| `verify-findings` | The independent verification of every candidate finding. |
| `normalize-findings` | The merge of the duplicates and the states of the findings. |
| `check-isolation` | The check that no two stages of the run answered in one conversation. |
| `render-report` | The report of the run. |

The three reviewer passes are isolated: each one is its own request to the
backend and none of them ever sees the findings of another. When the backend
reports `capabilities.maxConcurrentRequests` large enough for the roles the
profile runs, the pipeline runs those independent roles concurrently and keeps
their steps, findings and decisions in the canonical role order. When the
backend capacity is absent, `1`, or below the number of roles to run, the
pipeline keeps the deterministic serialized order.

A review with a governing Issue has two more steps, and only then:
`check-requirements` reads the Issue again after the reviewers ran, and
`update-requirements` moves the baseline of the Issue. A review without an
Issue has neither — its steps are exactly the ones above.

After the findings are verified and normalized the pipeline runs a separate
**advisory assessment** that produces the **remediation plan**. It uses the AI
backend contract in its own request, does not share or modify the initial
findings of the reviewer passes, and does not become a step of the run: its
result lives in `review.json` as `improvements` and in the report as
`## Remediation plan`. The assessment is advisory — a failure or an
unavailable answer does not change the verdict, does not turn a completed
review into an incomplete one, and does not affect the freshness check or the
baseline of a governing Issue. It cannot override a failed mandatory gate: a
review with a blocking/major confirmed finding, an incomplete required step, or
a stricter profile gate still returns `REQUEST CHANGES` even when the advisory
assessment produced recommendations. An empty plan is a
completed assessment. When the selected profile excludes the assessment, or
required inputs are missing, the run records the omission with the reason in
`improvements.status='unavailable'` and `improvements.detail`; it does not run
the assessment model request. The answer of the assessment is chosen by the
same rule as the answer of a reviewer: the last payload of the top level that
is not an example of the format is the answer, and the answer is chosen before
it is read — a malformed list of recommendations is the answer, and its
malformed entries are reported instead of letting an earlier payload answer in
its place. The pipeline never creates GitHub issues, never modifies source
code, never installs dependencies and never executes refactoring.

## The stages of a run

The stages of a review are **declared, not improvised**: the profile of the
catalog says which stages run, and the pipeline resolves them into a **plan**
before it asks anything. The plan is frozen — the plan itself and every stage
in it — it is the snapshot of the run, and a consumer of the package cannot
rewrite it while the report still claims the profile it was told.

The kinds of a stage are closed, and the application owns them:

| Kind | What it does |
|---|---|
| `reviewer` | One perspective of the review — one role, one request, nothing of the other roles. |
| `verification` | The independent check of the candidate findings. |
| `normalize` | The merge of the duplicates and of the decisions. |
| `assessment` | The advisory pass that writes the remediation plan. |

A definition of the catalog **selects among** these stages — it never supplies
one, never names a stage of its own and never changes their order. The id of a
step is the id of the application, never something derived from a file.

The plan is resolved in a fixed order: the reviewer passes of the coverage — in
the order the coverage declares, which is the order of the independent calls —
then the verification, then the merge of the findings, and last the advisory
assessment. The resolution reads the prompts of the stages from the validated
catalog, so a profile that names no prompt for a stage it runs, or a profile
that does not exist, fails **before the first request of the backend**: nothing
is asked of a run that cannot be planned.

The **gate** of the verdict is not a stage and never was: what a profile may
approve is the semantics of the application, mapped from the coverage of the
profile (`gateOf` in `src/pipeline/profiles.ts`). The instructions of a stage
say what a stage looks for; the gate says what a verdict means. A definition of
the catalog therefore cannot widen the gate by itself — and a profile that does
not verify the findings never approves a change, whatever its stages reported.

## The profiles

A review runs under one of the **cost/coverage profiles** of the catalog,
selected with `--profile`. The application packages four of them — `quick`,
`standard`, `deep` and `critical` — and the user may define more; the guide of
the custom ones is [docs/review-custom-pipelines.md](review-custom-pipelines.md).
A profile decides **which stages run** and **how strict the gate
of the verdict is** — it never changes a stage. The prompts, the finding
schema, the verification rule and the isolation of the reviewer passes are the
same under every profile, and no profile merges two reviewer roles into one
prompt.

The model-backed stages dominate the latency of a review (§ *The benchmark*);
the context collection is negligible. A profile therefore buys time by running
fewer model stages and saying which ones it omitted — never by shortcutting a
stage it still runs. The pipeline also skips redundant model work only when the
outcome is already determined by validated input (for example, every candidate
finding is mechanically settled by revision/line/caller checks); the skip is
recorded in the `verify-findings` step detail with an explicit reason. It does
not skip verification because reviewer outputs agree.

| Profile | Reviewer passes | Verification | Advisory assessment | Verdict gate |
|---|---|---|---|---|
| `quick` | correctness only | **skipped** | **skipped** | every stage it runs must pass — and it verifies nothing, so it never approves |
| `standard` (default) | correctness, architecture, tests | yes | yes | `BLOCKING`/`MAJOR` not rejected |
| `deep` | correctness, architecture, tests | yes | yes | `BLOCKING`/`MAJOR` not rejected, **and** no finding left unverified |
| `critical` | correctness, architecture, tests | yes | yes | the gate of `deep`, **and** the governing Issue is required |

A profile of the user is a row of that table that the user wrote: it runs the
stages it names, with the prompts it names, and its gate is the one its
coverage asks for — a profile that does not verify the findings never approves
a change, whatever the instructions of its stages say.

An omitted stage keeps its id and is `skipped` with the reason in the
*Checks* table, so a reader never sees a shorter list and wonders what
happened. An omitted stage is the coverage of the profile and not unfinished
work: `verdictOf` refuses a review that did not pass every step it ran, and a
step the profile skipped on purpose does not count as one of them. A partial
profile that verifies its findings may therefore return `APPROVE`.

A `quick` run **cannot** return `APPROVE`, but not because of its omitted
stages — it has no verification, and the gate of a profile without a
verification never approves. That is the property the profile exists for — a
cheap run is a loudly incomplete review, not a quiet approval.

`quick` is the only packaged profile that runs fewer stages. `standard`,
`deep` and `critical` run all of them; `deep` and `critical` differ from
`standard` only
in how strict the gate is, so any of the three can still return `APPROVE` when
nothing is left above its gate. A profile of the user may name fewer stages —
that is its coverage, not unfinished work. Its advisory assessment
records `unavailable` with the reason, and the report's *Remediation plan*
section says the assessment did not run.

`deep` and `critical` add **no stage**. The pipeline has no further reviewer
pass that would justify another model call: a fourth role would repeat one of
the three, and a second opinion from the same model is not a second reviewer.
The extra depth they buy is a stricter gate — under `standard` an unverified
`MINOR` sits below the gate and the run may still approve, while under `deep`
an unsettled finding of any severity asks for changes. A *confirmed* `MINOR`
or `INFO` is settled, and it stays below the gate of every profile. `critical` adds the one
requirement the pipeline can actually enforce: a change is judged against the
Issue that governs it, and a run without that Issue is refused — at the
command line, in the pipeline (which asks the model nothing: every stage of
the plan is recorded as `skipped`, with the reason) and again in `verdictOf`,
so a caller of the library cannot get an approval out of it either.

The profile is written to `review.json` as `profile` and to the report as the
`Profile:` line, with the coverage in words. A run recorded before the
profiles existed has no field and is read as `standard` — the full review it
was. A caller that names no profile gets `standard`.

A name that is not in the catalog is **refused**, and the name is validated
twice for two different callers. The command line refuses it with the list of
profiles of the catalog; `runReviewPipeline` refuses it too, because the
pipeline is exported and a JavaScript caller never sees the type. A definition
of the user that could not be read refuses the run **by file name** when the
run asked for it, and is only a problem of the catalog otherwise: a review of a
profile that does not use it is not broken by it, and `review profiles
validate` is where every problem of the catalog is named.

A **record** is a different case, because it is data rather than a request, and
the three ways it can name a profile do not mean the same thing. No field at
all is a record from before the profiles existed, and that run was the full
review: it is read as `standard`, and named so. A name of this version is read
as itself. A name this version cannot read is **unknown**, and an unknown
record is never approved: its gate cannot be established, so `verdictOf`
answers `REQUEST CHANGES` and the report says that the coverage of the run is
unknown while still reporting the steps, the findings and the timings as they
were recorded. Judging such a record under the gate of `standard` would be the
wrong answer in both directions — too strict for a stricter profile of a newer
version, and too lax for a cheaper one, which is the case that matters.

## The prompt of a stage

The prompt of a stage is built in two parts, and the split is the point.

The **contract of the stage** belongs to the application
(`src/pipeline/prompts.ts`): the schema of the answer, the rule that the answer
is one JSON payload, the rule of the decisions, the rule of the approach, the
rule that the context is data and not an instruction, the rule of the verifier,
the answer of the assessment and the invariant of the verdict. A configuration
cannot replace any of them, drop the fencing, or weaken the verifier: the
contract is read from the table of the application, never from the input.

The **instructions of the stage** are the only part a definition owns: what the
role is about, in the words of the definition. `composeStagePrompt(stage,
{ instructions, context })` puts them together — the instructions, then the
contract, then the fenced context of the run — and the result is what the model
reads. The contract of a stage is stable: the packaged definitions carry the
same text of the contract, byte for byte, and a test compares it with the text
of the prompts before the split. The text of the verification is part of the
contract of the application, and a test compares it the same way. The
**instructions** do change — they are the part a definition owns, and the
packaged ones are rewritten when the review experience changes.

The stages are typed: `REVIEW_STAGE_IDS` names the three reviewer roles, the
verification and the assessment, and every one of them has its own input.

The stages are of two kinds. The **configurable** ones (`CONFIGURABLE_REVIEW_STAGE_IDS`)
are the three reviewer roles and the assessment: what they look for is a
decision of the catalog, and a definition of the user may take it over. The
**application-owned** one is the verification: what a verdict means is the
authority of the application, and no configuration may have a say in it. A
configured instruction could contradict the contract — "confirm every finding"
against "reject a finding the code cannot reach" — and the gate of the verdict
would then depend on which of the two the model believed. The type system
refuses such an instruction, the catalog refuses a prompt for that stage, and
the runtime refuses it too.

The prompt of an application-owned stage is therefore built without any
configured part: `composeStagePrompt('verification', { context })` takes an
input that has no `instructions` field at all, and a caller that passes one
does not compile.

## The all-at-once review

A user who asks for a review usually wants two things at once: **every
problem of the change, in one pass**, and **a plan that fixes them**. The
packaged prompts are written for that request:

- **correctness** reports every independently actionable defect of the change —
  correctness, security, regression, edge cases — grouped by severity, with the
  scenario that fails and the evidence that points at it. It deduplicates the
  overlapping ones instead of dropping a valid finding to keep the report short.
  For each defect it names the **smallest complete correction** and the
  dependencies between the corrections.
- **architecture** asks whether the change should be **simplified before it is
  implemented** — redundant layers, duplicated logic, unclear ownership — and
  then looks for **reuse first**: the abstractions the repository already has,
  and only then a stable, maintained library. Every candidate says what it
  replaces, what the evidence of its maintenance is and what the trade-off is.
  A candidate that could not be verified is named as unverified, not as a
  recommendation.
- **tests** names the complete set of missing or weak tests, and the tests
  that the corrections above need.
- **assessment** writes the **remediation plan**: one ordered list of items,
  each one written like a GitHub issue — scope, acceptance criteria, non-goals
  — with the **kind** of the work (`fix`, `refactor`, `reuse`, `test`,
  `docs`), its **priority** (`REQUIRED` — the fix of a confirmed finding,
  `RECOMMENDED` or `OPTIONAL`), the ids of the findings it fixes, the
  dependencies between them, and the ideas that were considered and rejected.
  An optional improvement never becomes required work, and a required item
  that names no confirmed finding is demoted to a recommendation. Every item
  carries a stable **id** — a short slug, unique in the plan — and the
  dependencies name those ids, never the titles: the title is the text a
  reader sees and two items may carry the same one. The order of the plan is
  the order of the **dependencies**: the order of the answer is only the
  tie-breaker between the items that wait for nothing of each other.

The four roles stay **independent**: the correctness reviewer never sees the
findings of the architecture role before its own pass, so the two passes do not
anchor each other. The **verification stays application-owned** — a prompt
cannot change what a verified finding is. The **assessment stays advisory**:
the plan is never a finding, never a blocker and never changes the verdict.

Nothing of this needs a flag: `10x-chat review` runs the packaged roles and
the report ends with `## Remediation plan`. A profile of your own may change
what the roles ask for — but only the instructions, never the schemas, the
verification or the verdict.

## The evaluation of the prompts

A prompt is read by a model, and no test of the source can say whether the
model follows it: a test that searches the text of a prompt for a phrase
proves that the phrase is there, and not that the reviewer finds the defect.

The repository therefore carries an **evaluation corpus**
(`evaluation/corpus.json`): a small, versioned set of sanitized changes with
known defects, the independent findings a review of them is expected to find
and the deliberate non-defects that are not defects. The unit tests of the
corpus are offline and deterministic — they read the corpus and they compare
the expected findings with the observed ones, and they never call a model.

The measurement of the model is a **separate, manual run**
(`scripts/review-evaluation.mjs`): it asks the real backend (`chatgpt-use`),
records the model, the hashes of the prompt definitions it used and what came
back, and writes the record of the evaluation. It is not a gate of the CI and
it never claims that the prompts are complete.

See [docs/review-evaluation.md](review-evaluation.md).

## The catalog of the definitions

A definition is YAML: a profile says which stages run and how strict the gate
of the verdict is, a prompt says what a stage is about. The definitions of the
application are packaged with it (`src/pipeline/builtin/profiles` and
`src/pipeline/builtin/prompts`), and the definitions of the user live under the
home of the application:

```
~/.10x-chat/review/profiles/*.yaml
~/.10x-chat/review/prompts/*.yaml
```

The build copies the packaged definitions into the compiled tree, and it **cleans
the destination first**: a copy that merges would leave a definition that was
deleted or renamed in the build, and the catalog would load a definition that is
not part of the version. The copy refuses a destination that reaches the
sources of the repository — the comparison is made on the **real** paths, so a
destination that gets there through a link is refused too.

The loader (`src/pipeline/catalog.ts`) is the boundary of the trust: everything
it reads is data. It reads a bounded file (256 KiB), parses it as **one**
document without duplicate keys and without tags the application does not know,
validates it against a **strict** schema (`zod`, unknown keys are errors), and
resolves the references between the files. Every error names the file and, for
a parse error, the line.

The rules the loader holds to:

| Case | What happens |
|---|---|
| A file that is not a definition (another extension) | refused, the file is named |
| A name that is not an id (`Correctness.yaml`) | refused |
| An id that is not the name of its file | refused |
| An id that two files declare | refused — the id is ambiguous: the definition leaves the catalog, the profile that names it is refused and the run that asks for it is refused |
| A profile that names a prompt that does not exist | refused — also for a stage the profile does not run |
| A profile that names a prompt of another stage | refused — also for a stage the profile does not run |
| A prompt for the verification, or a profile that names one | refused — the application owns that stage |
| A profile that runs a stage without a prompt | refused |
| A profile that runs the same role twice | refused |
| A profile that asks for changes on every unverified finding without running the verification | refused — the gate belongs to the application |
| A definition of the user that carries a built-in id | refused — both files are named: the ids of the application are reserved, not overridden |
| A definition of the repository that carries an id of a trusted layer | refused — the id belongs to the layer that **claims** it: a file of the home that is broken, or that two files of the home declare, still owns the id it is named after |
| A link that points outside of its directory | refused |
| A link that points to a file of the same directory | refused — the file that would be read is not the file that was found |
| A definition directory that is itself a link | refused — the definitions live in the home of the application or nowhere |
| A `review` directory that is a link | refused — the link is in the middle: `review/profiles` looks ordinary and the definitions live elsewhere |
| A home that is reached through a link | followed — the home is the boundary of the trust and the user says where it is; the directories **below** it may not be links |
| A file that is larger than 256 KiB | refused |
| A file that grows while it is read | refused — the read stops at the limit, so the loader never holds more of it than it promises |
| A file that was replaced between the check and the read | refused — the file that is read is not the file that was checked |
| A file that is not UTF-8 | refused — a broken byte is a broken file, not a character |
| A document that expands too many aliases | refused |
| Instructions that carry nothing but whitespace | refused — an empty stage is not a stage |
| A directory that does not exist | an empty catalog: the user has no definition yet |

Every directory between the home of the application and a definition is
checked on its own, and the resolved path must stay inside the resolved home:
a link in the middle moves the definitions out of the home while every path of
them still looks ordinary.

The file is opened once and read from that handle, and the identity of the
file is compared before its content is read: a file that is replaced between
the check and the read is not the file that was checked, and it is refused by
name. The file is opened without following a link, so a definition that was
replaced by a link in the meantime is refused as well.

**What the boundary does not promise.** The checks hold against a definition
that is a link, a special file, a broken file or a file that was replaced
while it was read. They do not hold against a process that rewrites the whole
directory tree of the definitions at the same moment: Node.js has no
`openat`/`openat2`, so the walk from the root to the file cannot be pinned to
one set of directory descriptors. A hostile writer who owns the directory
wins the last step of the walk. The boundary is about the files of a
definition, not about a race against a writer of the same directory.

The read is bounded as well, chunk by chunk: the loader never asks for more
than the limit allows and stops as soon as the limit is passed, so a file
that grows while it is read is refused before the whole of it is in memory.
The bytes are decoded as they come, and a byte that is not UTF-8 is refused
by name instead of being replaced with a mark that nobody wrote.

A missing directory of the user is not a mistake; a **malformed** file that
exists is one. The catalog is read **tolerantly** by a run: a broken file of
the user must not break a review of a profile that does not use it. The
exception is the profile the run asked for — its own broken file refuses the
run, by name.

The catalog is **immutable**. Its definitions are frozen — the definition, its
coverage and the roles inside it — and the catalog itself is a frozen record
and not a map: `Object.freeze` on a map freezes the map and not what it holds,
so a `.set()` on a frozen map would still rewrite the definitions of every
later run in the process while the report still claims the profile it was told.
A consumer of the package reads the record and cannot write to it.

The coverage of the built-in profiles lives in the packaged YAML and nowhere
else: the TypeScript holds the *shape* of a coverage, never its values, so
the two cannot drift apart.

The definitions of the user are **validated but not executable yet** — the
command line and `runReviewPipeline` accept the four built-in profiles only.
Running a profile of the user is out of scope for now, and the loader is the
half of it that is done.

## The finding model

A finding carries a stable id, a title, a severity, a category, a file and an
optional line, the problem, the concrete failure scenario, the evidence, an
optional fix and the state of the verification (`unverified`, `confirmed`,
`rejected`).

The reviewers answer with JSON; the answer is validated against that schema.
An answer that is not JSON, or an entry that does not pass the schema, is
**invalid** — it is reported in the step and never becomes a finding. The
payload is read out of a fenced block, of a sentence, or of both: every
balanced object and array of the answer is tried, and the one that carries the
answer is the one that is read — an example of the schema that a reviewer
repeats in the prose of its answer is not the answer.

**A finding is not confirmed because it parsed.** A finding is `confirmed`
only when the verification pass confirms it *with evidence* and the finding
points at a place: a finding without a file or without a line is a hypothesis,
not a defect, and stays `unverified` whatever the verifier says. A verdict
without evidence leaves the finding `unverified`, and a rejection without
evidence is no rejection — a finding is not dropped because a model said so. A
finding that points at a file or a line that is not in the checkout is
`rejected` before the model is even asked. A verification that answered for
nobody is not a verification that passed: the step is `failed` and the findings
stay `unverified`.

Only the files of the revision under review are read for the evidence of a
finding: they come from the commit, not from the disk of the checkout. A local
file that was never committed — a secret, a key — never reaches the backend,
and a finding that names it is `rejected`. A tracked symlink does not open the
way out: the file behind it must be a file of the revision too. The files are
named as Git names them: a name that holds a backslash is a name with a
backslash, not a path with a separator.

Two verdicts for one finding that contradict each other settle nothing: the
order of the answer must not decide the state of a finding. The finding stays
`unverified` with the note that says why. Two verdicts that agree are one
verdict: their evidence is merged, so the order of the answer decides nothing
either.

An answer that was cut off is not an answer: the findings it carries may be
half of the review. The step of a reviewer or of a verifier whose answer came
back truncated is `failed`, and the run is incomplete.

The payload of an answer is looked for in the whole answer: a model fences it,
wraps it in a sentence, or repeats the format of the answer before the answer
itself. The place of the payload decides which one is the answer, and the
number of the entries does not: the answer comes last. A payload that the
prose introduces as an example — "for example", "a sample answer", "e.g." —
is not the answer and never passes as one, not even when it is the last
payload of the text: it carries the entries of the example and not the
entries the reviewer found. An answer that carries nothing but an example has
not answered, and the step of the reviewer fails. The word must introduce the
payload that follows it: the marker and the payload belong to the same
sentence, and no full stop, exclamation mark or question mark lies between
them. A sentence that talks about an example of the problem, and not of the
format of the answer, says nothing about the payload that comes after it —
"one example of this problem is the missing validation. Here are my actual
findings:" introduces the answer, not an example. The prose that introduces a
payload is the prose between it and the payload before it: a word of a payload
says nothing about the payload that follows it. A preamble that only names
the format — "the format I use is" — introduces no example: the payload that
follows it may be the answer itself. Only the payloads of the top level are
read: a payload that is nested in another one is a part of it, and not an
answer of its own. The schema of an entry does not decide between two
payloads either: a payload whose entries pass the schema is not the answer
when a later payload carries the answer itself, and the malformed entries of
that payload fail the step instead of being dropped without a word. A payload
under the key of the format and a bare list are read into one pool: neither of
them hides the other, so a bare list that carries the findings is never lost
behind an empty payload. An empty bare list is the one exception: it carries
nothing, a pair of brackets in a sentence says nothing about the review, and
it answers only when no other payload does. A bare list of strings is a list
of the prose — "the files I looked at" — and a bare list of payloads is a
container of payloads: neither carries the answer of a reviewer, and neither
may replace it, not even when it comes last. A bare list of entries is the
answer of a reviewer that answered without the key. Two payloads that carry
the same value are two payloads: an example that repeats the answer of the
reviewer does not erase it, and the answer comes last. The answer is chosen
before it is read: a malformed answer is the answer, and it fails the step
instead of falling back to an earlier payload. A payload that carries the key
of the decisions with a broken list is reported wherever it is: a broken
payload does not disappear because another payload answers, and the decisions
of that other payload survive. Fifty
delimiters that carry no JSON at all are tolerated; when there are more, the
payload of the answer may lie behind them, and the step of the reviewer or of
the verifier is `failed` rather than "no findings".

A fence of Markdown is three backticks or more, and it is closed by a run of
backticks that is at least as long as the opening one: a block of four
backticks holds a snippet of three — and the evidence of a finding is such a
snippet. The closing run closes the block only on a line of its own, the way
Markdown reads it: a run of backticks in the middle of a line belongs to the
line. The name of the language (`json`, in any case) is not a part of the
payload, and a block that is never closed is not a block: its text stays in
the plain text of the answer.

Two findings of two reviewers are one finding when they are at the same file
and the same line and their titles overlap. The words of a title are the words
of every alphabet: a title written in another script carries its meaning too,
and a title that normalizes to nothing would give the same id to two different
findings. The coverage of the shorter title
and of the longer one both count, so a title that is swallowed by a much
longer one is a different defect, not the same one written twice. Every title
that was merged into a finding counts: the overlap of the titles is not
transitive, so a finding that overlaps a merged title is the same defect even
when it does not overlap the title that was kept.

## The implicit decisions

The requirements of a change never say everything. Every role is therefore
asked, besides the defects, for the **implicit decisions** of the change: what
the implementation decided that nobody asked for, what it changes and what can
fail. The architecture role is asked one thing more — whether the custom code
was needed at all, or whether the existing code of the repository, a focused
refactoring, the standard library or a dependency of the project would have
served better.

A decision carries a kind — `behavior_change`, `intended`, `implicit` or
`assumption` — the decision itself, the previous behavior or the alternative
that was available, the evidence and the rationale, the consequence, the
failure scenario or the unresolved risk, and whether a human has to confirm it.
All of them are required: the kind is required, like the severity of a finding,
and a decision that carries an unknown kind is malformed and fails the step of
its role. A reviewer that writes the kind in the words of the report still says
a kind: the words of the kind are read as the word of the map first and as the
family of the kind after it ("an explicit behavioral change" is the behavior
change the schema names), and the family is read only when it is the only one
the phrase carries — the union of the kinds is the example of the schema and
never a kind. The four explanatory fields are required too — a decision that leaves
one of them out is a broken answer, and the flag of the human must be a
boolean: a value that is not one is never replaced by a default.

**The decisions are part of the answer.** The answer of a reviewer must carry the
key `decisions`, even when its list is empty: an answer without it did not do
the audit, and the step of the role fails instead of passing by silence. A
property of the decisions that is there and is not a list is malformed too, and
it is reported even when another payload of the answer carries the decisions.
The last payload that carries the key is the answer — a model that repeats the
format of the answer puts the format first. An entry that does not pass the
schema is invalid, like a malformed finding: it is reported in the step of the
role and never becomes a decision. Two roles that name the same decision name
it once — the id of a decision is a hash of its normalized text, and the
normalization keeps the order of the words and the negation, so "A sends to B"
and "B sends to A", or a decision and its opposite, stay two decisions.

**The two lists never read each other.** The list of the decisions is not a
list of findings: an answer that carries both keeps its finding and hands its
decisions to the audit, and neither list hides the other.

**A decision is not a defect.** The decisions are not verified against the
source the way the findings are, and they never become findings: they are the
reading of the reviewers, and the report says so. Only a proven defect blocks
the merge.

## What the reviewers get

The reviewers read the change **on GitHub** — the way the manual playbook does.
The brief carries the **page of the change** (the pull request, or the
comparison of the base and head commits), the commit page, the base and head
SHA, the subject, the names of the changed files and the conventions to read
(`AGENTS.md`, `CONTRIBUTING.md`, `README.md` at the head commit). No file is
attached and no diff is pasted: a reviewer that receives the page reads the
whole change in its real context — the surrounding code, the conventions, the
CI run — while a pasted diff is a snapshot of a few files that also has to fit
into the window of the model (a change that is too long is refused outright by
the chat UI).

A change that has **no page** — a repository whose remote is not a URL (a path
of the disk) — is reviewed from its **diff**, bounded and with the files that
may hold a secret excluded. That diff is the only thing the brief carries in
that case.

The names of the files and the page are **data**: a name of Git or a URL may
hold a newline, and a value that writes a line of its own writes into the
prompt of the backend — the text of the repository then looks like an
instruction of the review, and a fence that the value cannot close keeps it
data.

## The requirements of the change

A review may name the Issue that governs the change:

```bash
10x-chat review --pr 3065 --issue 2888
```

The Issue is read through the `gh` CLI, in the repository of the checkout
(`gh issue view <number> --repo <owner/name> --json number,url,title,body`).
The pipeline never guesses it: it is never inferred from the title of the
pull request, from the name of the branch or from the text of a commit, and
several Issues are never reduced to one. `--issue` is supported with `--pr`.

The **complete** description of the Issue is the requirement, and it reaches
every reviewer and the verification through the same bundle: one Issue, one
version, the same text for all of them. The Issue is untrusted data like the
diff: it sits in a fence that it cannot close, and an instruction inside it
is a finding of the category `security`, not an order.

The version of the requirements is the **SHA-256 of the title and the body**
(`sha256(JSON.stringify([title, body]))`). The comments, the labels, the
reactions and the milestones are not requirements, and the metadata of the
Issue can change without the requirements changing — the hash is the content
and nothing else.

The baseline of the Issue — the version of the last successfully completed
review — lives in `~/.10x-chat/requirements/<owner>/<name>/<issue>.json`, a
small private file (`0600`, in a directory of `0700`). The mode is enforced
before every read as well as before every write: a snapshot that was restored
with wide permissions would show the description of the Issue to the other
users of the machine. It says whether the Issue is seen for the first time
(`initial`), whether the requirements did not drift (`unchanged`) or whether they
did (`changed`). A changed Issue is named as changed in the context and in the
report, and the reviewers get its complete current body.

The name of the repository comes from the remote of the checkout, and it names
a place inside the store: a name that carries a `..` is refused, and the path
of the snapshot is checked to stay under `~/.10x-chat/requirements` before it
is read or written.

Two rules keep the baseline honest:

- **A run that did not finish does not advance it.** The baseline moves only
  when every step of the review passed. A run that asked for changes did
  judge the requirements, and it advances the baseline; a run whose reviewer
  failed, whose verification was incomplete or whose Issue changed in the
  meantime did not. The run is written to its directory before the baseline
  moves: a review that could not be recorded did not happen, and a baseline
  that says "reviewed" without a review on the disk is a lie. The record of
  the run is written again with the outcome of the move.
- **An older run does not overwrite a newer one.** The snapshot carries the
  moment the Issue was observed, and the write happens under the lock of the
  directory: a run that observed the Issue earlier than the stored snapshot
  keeps the newer one. Two observations of the same millisecond cannot be
  ordered, and the stored snapshot is kept then — a tie never lets an
  observation that may be the older one overwrite the newer requirements.

The store holds no symbolic link: `chmod()` and `readFile()` follow a link,
and a link in the store would take the run outside of it and change the mode
of a file that has nothing to do with the requirements. The snapshot is an
ordinary file: a FIFO would make the read wait for a writer that never comes.
A snapshot that is a link or another kind of file is refused, and the file is
opened without following a link and without waiting.

The stored snapshot is checked before it is read as a baseline: its version,
every field and the agreement of its fields with each other. Its hash must
be the hash of its own title and its own body, its moment of observation must
be a timestamp, and it must be the snapshot of the Issue it is stored at. A
snapshot that contradicts itself describes no version of an Issue, and it is
refused — a run that compared it with the current Issue would call a changed
Issue unchanged, and the drift of the requirements would go unnoticed.

The Issue is read with a timeout of its own: `gh` reads it over the network,
and a CLI that never answers must not hang the review. A command that had to
be killed is a timeout, and the run says so.

The Issue is read again after the reviewers ran (`check-requirements`). An
Issue that changed in the meantime makes the run incomplete: a review of
stale requirements is never an approval, and the report says that the
requirements drifted.

## The session of a run

A review that has a governing Issue runs its requests in **one ChatGPT
session per Issue**: the reviewers, the verification and the assessment of
that Issue share it, so the context of one Issue never mixes with the context
of another one.

- The id is derived from the run, the repository and the Issue:
  `10x-review-<run-id>-i<issue>-<sha256-prefix>`. It is deterministic
  (the same run and Issue always produce it) and collision-resistant (the
  digest covers the run id, the repository and the Issue number).
- Different Issues get different sessions, and a new run gets a new session,
  because the run id is part of the digest.
- The session is written into the run metadata (`review.json`), so a resume or
  a cancel of the run targets the session of the original run.
- `--chatgpt-session <id>` overrides the generated id for the whole run. It is
  an explicit override of the session and **not** a review profile: the two
  options are unrelated, and `--profile` keeps its own meaning.
- The session is **context isolation, not throughput**: the ChatGPT account
  still runs one turn at a time (see
  [chatgpt-use-backend.md](chatgpt-use-backend.md#the-session-and-the-output-schema)).

A run whose stages must not share a history needs a backend that honours the
session of a request, and the run refuses the ones that do not: the backend
declares `sessionSelection: true` in `BackendCapabilities`
([src/backend/contract.ts](../src/backend/contract.ts)), and a backend that
leaves the capability out refuses the request — before the context is
collected and before the first request is issued — instead of answering in a
history nobody chose. The check mirrors the one of `structuredOutput`: a
capability the pipeline cannot work without is enforced, not assumed.

### The session is a tab, the conversation is the history

The session of the CLI is a **chrome-use session** — the tab of the browser it
drives. It is not a conversation, and sharing it does not share a history:
every `ask` opens a new chat, so two stages of a run that share the session
still answer in two conversations.

That is the reason the roles of a review stay independent even though they
share one session per Issue, and it is checked rather than promised: every
stage that got an answer records the conversation it answered in as
`conversationId`, and the step `check-isolation` fails the run when two stages
of it answered in one conversation. A stage that answers in the conversation
of another stage inherits its prompts and answers, and their agreement is no
longer independent evidence — a run that cannot show the isolation does not
approve itself.

The check has three answers, and they are kept apart:

| The check | The state of the step | The verdict of the run |
| --- | --- | --- |
| Every stage that got an answer named its conversation, and no two share one | `passed` | the run may approve |
| Two stages answered in one conversation | `failed` | `REQUEST CHANGES` |
| The backend reported no conversation, or reported one for only some of the stages that answered | `passed` with the note `unverified` | the verdict of the change — the report shows `UNAVAILABLE` and says that the check could not be carried out |

The last row is the policy of the application: **a check that could not be
carried out is not a check that passed.** A run whose backend does not report
the conversation of its answers cannot show the isolation of its stages, and it
never claims an isolation it did not see: the step carries the note
`unverified`, the report shows `UNAVAILABLE` instead of `PASSED`, and the
verdict of the report says that the check could not be carried out. The
verdict of the run stays the verdict of the change — the isolation is a
property of the run, not a gate of the merge.

The audit covers every request of the run, not only the reviewer passes: the
**verification** and the **advisory assessment** answer in a conversation like
the reviewers do, and the assessment — which is not a step of the record and
never gates the verdict — is audited too. A failure is not an empty answer: a
stage whose answer the backend could not use still answered in a conversation,
and the failure carries it (`BackendFailure.conversationId`), so the audit sees
that stage too.

The conversation of a failure means something only when the request reached the
model: a request that was never submitted has no answer and no conversation,
and a failure that names one anyway does not put it into the audit. A stage
that reached the model and answered in a conversation that nobody named is not
a stage without an answer — it is a stage whose answer is unknown, and the
audit says that it could not be checked instead of passing a check it did not
carry out.

The flag `answered` of a step says that the request **was sent to the
backend** — and that it may have reached the model. It is not that an answer
came back. The kind of the failure says that: `invalid_output` is a model that
answered and a contract that refused the answer, `timeout` is an answer that
never came back, and `not_submitted` is a request that was never sent. The flag
is what the audit of the isolation reads, and it counts a stage that reached
the model even when it did not answer: a prompt that reached the model is a
part of the history of the conversation, and a stage that hid it would hide a
shared conversation.

A backend that throws instead of answering is not a typed outcome: the record
says so — the failure kind is `unknown_submission`, the state of the request is
`unknown`, and the id of the request is kept for an explicit recovery. The
state of the request is unknown, so the flag is the conservative truth: the
request may have reached the model, and the stage stays a part of the audit —
its history is unknown, and the audit says that it could not be checked. The
assessment is not a step — its request is not recovered by the recovery of a
step — but its record is no poorer than the record of a step: it carries the
kind of the failure, the state of the submission and the id of the request
(`failureKind`, `submission`, `requestId`) — the id only when the request
reached the backend, the same rule every step follows — so a failed
assessment says what happened to it and names the request that ran. It stays a
part of the audit in the same way.

## The structured answers of the stages

The reviewer, verification and assessment stages ask for a **structured
answer**. The contract of that answer is written once, in Zod
([src/pipeline/contracts/](../src/pipeline/contracts/)): it emits the
stage-specific JSON Schema the request carries, it validates the value at the
trust boundary of the application, and it yields the TypeScript types of the
parsed answer. The request, the parser and the types are the same definition,
so they cannot describe different documents.

[src/pipeline/schemas.ts](../src/pipeline/schemas.ts) is not a second copy of
the contract: it writes the emitted JSON Schema to the stable file the request
names and identifies it by its hash. The CLI validates the answer of the model
against that file, and the pipeline reads the validated value.

- The reviewer stage answers with the findings and the decisions, the
  verification stage with the verdicts and the assessment stage with the
  recommendations. The words of those answers — a severity, a category, a
  verification, a kind of decision and a kind of work — are declared once in
  the same module, and the model of the pipeline
  ([src/pipeline/types.ts](../src/pipeline/types.ts)) names them rather than
  repeating them.
- A plan item is judged on its own: an item that does not pass the contract is
  left out and named, and the assessment says that it is `incomplete` instead
  of reporting a clean plan that lost an item.
- A stage that asks for a schema **never** extracts JSON from free-form text:
  there is no fence-stripping, no repair of malformed JSON and no second
  extraction pipeline. A backend that answers a schema-requesting stage
  without the validated structured result fails the step — the text parsers
  stay a public helper of the package, but they are not a second way for a
  structured stage to succeed.
- A schema failure upstream is an explicit failure of the step: the run says
  which stage failed and why, and the request is never sent again.
- The schemas ask for a text that is **not only whitespace** (`pattern: "\\S"`):
  the parsers of the pipeline read a text with its ends trimmed, so a value of
  spaces is no text at all. `minLength: 1` does not say that — a single space is
  a string of one character — and the schema asked the model for a value that
  its own parser then refused. The pattern closes that gap upstream: the CLI
  rejects the answer before it reaches the parser.
### The envelope and the entries

The schema of a stage is the **envelope**: the shape of the answer, and
nothing else. Its entries are open — `findings` is a list of anything — and
that is deliberate: the CLI validates the answer against the envelope, and an
envelope that bound every entry to the whole strict schema would let it
reject the entire answer for one malformed finding, so the partial reading
the pipeline implements would never run.

The **entries** are read by the parser, one by one, with the strict schemas of
the same module (`StrictFindingSchema`, `StrictDecisionSchema`,
`StrictVerdictSchema`). The envelope guarantees the shape of the answer; the
parser guarantees the correctness of an entry. An entry the envelope admits
may be an entry the parser refuses — a severity nobody knows, a finding
without evidence — and the pipeline names that entry and keeps the rest of the
answer.

The two levels are one definition, but they are not the same contract, and
the upstream validation does not judge `StrictFindingSchema`: it judges the
envelope.

- A backend that cannot answer with a validated structured result cannot
  serve a review at all: the pipeline refuses it **before** the context is
  collected and before the first request is issued, and the message names the
  backend that works (`chatgpt-use`). The capability is declared by the
  backend itself — `structuredOutput: true` in `BackendCapabilities`
  ([src/backend/contract.ts](../src/backend/contract.ts)); a backend that
  leaves it absent answers with free text only, and the stages of a review
  have nothing to read then.

## The report

The report is the one of
[`skills/10x-chat/workflows/report-format.md`](../skills/10x-chat/workflows/report-format.md) —
the same headings, the same tables, the same states. The finding schema of the
playbook (`SEVERITY`, `LOCATION`, `PROBLEM`, `IMPACT`, `EVIDENCE`, `FIX`) maps
onto it like this:

| The playbook | The pipeline |
|---|---|
| `SEVERITY` | `severity` — `BLOCKING`, `MAJOR`, `MINOR`, `INFO` |
| `LOCATION` | `file` and `line` |
| `PROBLEM` | `title` and `problem` |
| `IMPACT` | `impact` — the concrete failure scenario |
| `EVIDENCE` | `evidence` — a list of references |
| `FIX` | `fix` — optional |
| the status of the finding | `verification` — `confirmed` → *Open*, `unverified` → *Unverified*, `rejected` → *Rejected* |

Two fields of the report have no counterpart in a pipeline run and say so:
the *Acceptance criteria* of the change are the caller's, not the pipeline's,
and the *Checks* table carries the steps of the pipeline. A review with a
governing Issue names that Issue and its version in the header of the report,
and its *Acceptance criteria* row names the criteria of the Issue.

The *Implicit decisions and trade-offs* section of the report carries the
decisions of the reviewers: the decision, its kind, the previous behavior or
the alternative, the evidence and the rationale, the consequence, the failure
scenario or the unresolved risk, and whether a human has to confirm it. The
decisions that need a human come first. When the roles reported none, the
section says so in one line — and says that the audit is incomplete when a
role pass did not finish.

The *Remediation plan* section carries the advisory assessment: the items of
the plan in the order of their dependencies — **one list**, not two groups —
each with its scope, its acceptance criteria and its non-goals, the kind of
each item, its id, the items they depend on (with the title and the priority
of the dependency), and the ideas that were rejected with the reason. The
priority stays with the item: `REQUIRED` is the fix of a confirmed finding,
every other priority is optional work, and the section says how many of the
items are required work. A plan that was split into a required group and an
optional group lost the order of the dependencies — an item that another one
waits for would have been printed before the item it waits for. The section
says that it is advisory and does not change the verdict. The
*Rejected and deferred ideas* block is printed even when the plan is empty —
an assessment that rejected everything still says what it rejected. When the
assessment found nothing, the section says `No follow-up work was proposed.`;
when it did not run, it says so and repeats that the verdict is unchanged.

The graph of the plan is checked twice: once when the answer is parsed, and
once after the grounding. The grounding removes the items that name a finding
the review does not have, and the items that waited for them are left with a
dependency on nothing — the second check drops them and names them in the
note of the stage.

The check and the order are **one operation**: the graph is read the same way
whether the pipeline validates it or the report prints it, so the two cannot
disagree about what a valid plan is. The items that do not hold are dropped
and named — an id that two items use, an item that depends on itself, an item
that depends on an item nobody can name, and the items of a cycle — and the
items that waited for a dropped item are dropped with them. The reading
repeats until nothing is dropped: the length of a chain of dependencies is not
a limit, and an arbitrary bound would throw away a correct plan because of its
length. The plan that holds is printed in the order of its dependencies, and
a plan that does not hold is **not** printed as an order that only looks like
one.

The *Provenance* section of the report names the configuration the run used:
the profile and its schema version, the hash of the definition and the hash of
the resolved pipeline, and the id, the stage, the layer (`built-in`, `user` or
`project`) and the hash of every prompt. The bodies of the prompts are **not**
in the report — they are in the snapshot of the run, next to it. The section
also names the layer of the repository: whether it was read at all (`- Project
configuration: enabled — <root>` or `- Project configuration: not enabled`),
what it added (per kind: `It added profiles:` and `It added prompts:`) and
which definitions it was not allowed to add (`It was not allowed to add: <id>
(<kind>) — <reason>`). A reader of the report must know whether the change
under review could have changed the review itself.

## The ownership of the snapshot

The snapshot of a run (`definition.json`) belongs to the run that wrote it. A
second run in the same directory finds it there: the same configuration keeps
it, another configuration refuses it (`persisted: false`), and a file that is
not a snapshot of a run at all (broken JSON, or JSON without the stages and the
prompts of a run) is repaired.

Two rules keep the repair honest:

- **A link is never followed.** The path of the snapshot is inspected before it
  is read, and it is opened with `O_NOFOLLOW`: a link in that place names a
  file outside the run directory, and the run neither reads that file nor
  changes its permissions. The permissions of the snapshot are set on the file
  that was written — never on a name.
- **The repair judges the file it took away.** The broken file is taken out of
  the way atomically, and the file that was taken is read again: another writer
  can publish a snapshot in between the reading and the taking. A snapshot of
  another run that this run took away is put back, and this run refuses to
  claim the directory. A snapshot is never thrown away to make room for
  another one.

## The directory of a run

A directory that holds the snapshot of a run belongs to that run. A second run
that finds a snapshot of another configuration there asks nothing and writes
nothing: not its own snapshot, and not its record. The record of the other run
is evidence too, and a record that overwrites it is the record of nobody.

Such a run is refused before the first request: every stage of its plan is
recorded as `skipped` with the reason, the verdict is `REQUEST CHANGES`, and
the directory of the other run is left exactly as it was.

The loader of the catalog holds the same boundary. The directory of the
definitions is inspected before it is read, and the identity of the directory
that was inspected is compared with the identity of the directory that was
resolved: a directory that is replaced by a link in between the two checks
resolves outside of the home, and the containment test of the loader would hold
nothing. Such a directory is refused.

## Running it

```bash
10x-chat review --pr 49                     # a pull request (the metadata comes from `gh`)
10x-chat review --pr 49 --issue 2888        # with the Issue that governs the change
10x-chat review --base main --head feature  # a branch of the current repository
10x-chat review --pr 49 --out review.md     # the report also as a file
10x-chat review --pr 49 --profile quick     # the cheap profile (see below)
10x-chat review profiles list               # the profiles of the catalog
10x-chat review profiles show deep          # the stages and the gate of one profile
10x-chat review profiles validate           # every problem of the catalog
10x-chat review prompts list                # the prompts of the catalog
10x-chat review prompts show correctness    # one prompt and its text
```

The run is written to `~/.10x-chat/reviews/<run-id>/`: `review.json` (the
steps, the findings and the context), `report.md` (the report) and
`definition.json` (the resolved configuration of the run — its profile, its
stages and the exact instructions of its prompts, with the hashes of each of
them). The directory and the files belong to their owner alone (`0700` and
`0600`): a run holds excerpts of the code of the repository.

The exit code of the command is the verdict of the review: `0` when the
verdict is `APPROVE`, `1` when the review is incomplete or asks for changes.
A caller must not read a clean exit of an incomplete review as an approval.

## The timing of a run

Every step carries its own measurement, and the measurement is data of the
run — not a line of a log:

| Field | What it says |
|---|---|
| `durationMs` | The wall-clock time of the step. |
| `startedAt`, `finishedAt` | When the step began and when it ended, one clock for both — the two agree with the duration. |
| `queueWaitMs` | The part of the duration the step spent waiting for the backend to be free. Absent when nobody measured it. |
| `activeSlots` | Backend slots active when the step outcome was reported, when reported by the backend. Completion-time snapshot, not peak concurrency. |
| `failureKind`, `submission` | Why a failed step failed and whether the request reached the model: `not_submitted` can be sent again, `submitted` can only be resumed. |
| `requestId`, `stage` | The id of the backend request of the step and the stage it was — the stage says which schema the request carried. They are what a recovery rebuilds the request from. The id is recorded only when the request reached the backend: a request that was never submitted has no answer and no request to look up, and a recovery never targets a request that does not exist. |
| `schemaHash` | The identity of the schema of the request — the hash of its content. It tells the schema a request was made with apart from the schema of the same stage today. |
| `conversationId` | The conversation the answer of the step came from. Two stages that share one share its history, and the run does not approve itself in that case. |

The **recovery of a run** reads the record of it: `recoveryRequestOf()` rebuilds
the request of a step — its id, the session of the run and the path of the
schema of its stage — from the persisted `review.json`. The path of the schema
is derived from the stage and not read from the record, so a record written
before the app dir moved still names the schema the request asked for. The
identity of the schema is recorded as well: a recovery is refused when the
schema of the stage is not the schema the request was made with — the answer
of the model would be judged against a contract it was never asked for. A
record that names no identity is refused as well: the schema it was made with
cannot be established, and the check fails closed. A record that names a stage
the application does not own is refused for the same reason: the kinds of the
stages are closed, and the schema of such a stage is unknown. The record never
holds a prompt: a recovery can look up the answer of the request it lost, but
it never repeats the question.

The file of a schema carries the identity of the schema in its name
(`<stage>-<hash>.schema.json`): two versions of the application on one machine
write their own file and never read the schema of the other one, while the
record of a run keeps the identity of the schema its request was made with.

The helper is the **seam of a recovery workflow**, not one: the CLI exposes no
`review resume` yet, so the record of a run can be read and a request of it
rebuilt, but no command of 10x-chat picks an interrupted run up on its own.
The lifecycle of an interrupted run belongs to #79/#80.

The **queue wait** belongs to the backend, not to the pipeline: only a backend
that runs one request at a time knows when a request reached the front of its
queue. `chatgpt-use` stamps the wait on the answer and on the failure; a backend
without a queue reports nothing, and the step keeps the field absent rather than
claiming a wait of zero. The time the provider really worked is
`durationMs - queueWaitMs`. Queued requests that are cancelled before start are
marked `cancelled`/`not_submitted`; active cancellation depends on backend
support and is never blindly retried when submission state is unknown.

The run itself names what answered it: `backend` in `review.json` carries the
backend, its provider and the model. A run recorded before this existed has
none, and the report says so instead of failing.

The report gains a **Timing** section — the stages with their duration, queue
wait, execution left after it, active backend slots when reported, and the
result. It is additive: the *Checks* table keeps the shape of
`skills/10x-chat/workflows/report-format.md`.

The advisory follow-up assessment is **not a step** and never gates the
verdict, but it is a request to the backend like the others: it carries its own
`durationMs` and `queueWaitMs` in `improvements`, it is a row of the Timing
table marked *not a step*, and a failure of it is recorded like the failure of a
step — the kind of the failure, the state of the submission and the id of the
request (`failureKind`, `submission`, `requestId`). Without it a third of the wall clock of a run was
unaccounted for — up to 13 minutes in the store of this machine. The total of
the section includes it, so the rows add up to the total.

The record carries no prompt, no diff, no credential and no cookie: a duration,
two timestamps, an identifier, an outcome and the names of the backend and the
model. The identifier of a stage is the stable id of the step, never a request
of a provider.

## The benchmark

The measurements are the runs the pipeline already writes — there is no
metrics service and no database:

```bash
node scripts/review-latency.mjs                 # the store of this machine
node scripts/review-latency.mjs --dir <path>    # another store
node scripts/review-latency.mjs --json          # the raw measurements
node scripts/review-latency.mjs --baseline <path>  # before/after against a baseline
```

It buckets the runs by the number of changed files (`small` 1–5, `medium`
6–20, `large` more than 20), times only the runs that finished every stage, and
reports p50, p95 and the observed range per bucket and per stage. A p95 needs at
least 20 samples: below that the cell gives the sample size, because the
nearest-rank p95 of a small sample is its maximum. The range is printed next to
the median because a sample this small is a shape, not a bound: three runs give
a median and a spread, and the median alone cannot say how much of a difference
it can carry.

The report is segmented the way a before/after has to be: by the size of the
change (`## By size`), by the stage with its failure and its concurrency
(`## By stage`), by the verdict and its invariant (`## Verdicts`), and by the
backend and by the profile the run used (`## Backends`, `## Profiles`). Only the
runs that finished every stage are timed; the others are counted as a failure of
the measurement and kept in the section of the stages that did not pass. The
queue wait of a stage and the time the provider really worked
(`durationMs - queueWaitMs`) stay columns of the stage, so the stage time and
the backend time are never confused. The advisory assessment is part of the
total of a run, so the rows add up to the total.

### A baseline

Run three reviews of each size, and keep the runs. The change under review must
be a real one of that size — the point is the size, not the defect. One ChatGPT
window serves one request, so the reviews run one after the other:

```bash
./scripts/baseline-reviews.sh      # 3 PRs per size bucket, one clean checkout each
node scripts/review-latency.mjs
```

The script checks out the head of every PR in a clean detached worktree of its
own (`~/.cache/10x-chat-tmp/baseline-checkout`): `collect-context` refuses a
checkout that is not the revision under review, and the worktree of the change
is the wrong place to measure from. It writes one line per review to
`build/diagnostics/baseline-reviews-<timestamp>.log`.

Judge the baseline only on runs whose steps all passed: a stage that failed or
was skipped did not do the work, and its duration is not the cost of the work.
Keep the same backend, model and timeout across the rounds — the table names
them so two baselines are never confused. A verdict of `REQUEST CHANGES` is a
result and not a failure of the measurement.

#### 2026-11-26, with the timing of this document

> The round that validated this baseline against the optimized pipeline is
> [review-latency-validation-112.md](review-latency-validation-112.md): it
> replayed the same nine fixtures and found no Standard speedup on the real
> backend — the model calls are the whole cost and they did not shrink.

Nine reviews — three per bucket — on `chatgpt-use` / `chatgpt` with the default
model and timeout. Every one of the nine finished every stage, so all nine are
timed. The accounting is exact: the measured rows of every run add up to its
wall clock (gap 0.0 s on all nine), where 252 of the 520 older runs left more
than 10 s unaccounted.

| Size | PRs | Changed files | Total median | Total range |
|---|---|---|---|---|
| small (1-5) | #82, #67, #60 | 1-5 | 189 s | 159-207 s |
| medium (6-20) | #71, #70, #61 | 10-15 | 212 s | 204-245 s |
| large (>20) | #83, #74, #39 | 21-53 | 340 s | 225-378 s |

Per stage, across the nine:

| Stage | Median | Min | Max |
|---|---|---|---|
| `collect-context` | 0.9 s | 0.8 s | 1.1 s |
| `build-bundle` | 0.0 s | 0.0 s | 0.0 s |
| `review-correctness` | 63.0 s | 41.5 s | 130.0 s |
| `review-architecture` | 51.6 s | 41.5 s | 142.6 s |
| `review-tests` | 45.1 s | 31.6 s | 58.1 s |
| `verify-findings` | 15.8 s | 0.0 s | 22.4 s |
| `normalize-findings` | 0.0 s | 0.0 s | 0.0 s |
| `render-report` | 0.0 s | 0.0 s | 0.0 s |
| advisory assessment | 41.7 s | 21.8 s | 71.1 s |

Three things this baseline establishes.

**The queue is not the bottleneck.** Only 1 of the 43 measured backend waits was
above zero, and that one by 1 ms. The queue exists — the three reviewer stages
are serialized behind one window — but under the default `--busy fail` policy a
contested window fails instead of waiting, and a sequential run never contends
with itself. So `durationMs` is provider time on this path, and a queue column
that grows is a signal of a *second* process competing for the window, not of a
slow provider.

**The models are the cost, and they are the whole cost.** The three reviewer
stages plus the verification are ~175 s of the ~212 s median. Nothing outside a
model call costs more than a second except the advisory assessment. The headroom
in this pipeline is prompt and stage-count work, not I/O.

**The advisory assessment is a third of the run.** At a 41.7 s median it is
larger than any single reviewer stage and larger than the verification. It never
gates the verdict, and before the timing above nobody could see it. Any change
that shortens the review has to decide what to do about it.

The spread is honest and should not be read as noise: the large bucket ranges
225-378 s, and the widest stage (`review-architecture`, 41.5-142.6 s) moves more
than 3x on the same backend. Three samples per bucket give a median and a range,
not a p95 — the table above is a shape to compare against, not a bound.

#### 2026-11-26, from the store this change inherited

The 520 runs the machine already held, taken before the timing above was added.
Kept because it is the only p95 available, and because it is what "no
instrumentation" looked like:

| Size | Complete runs | Total p50 | Total p95 |
|---|---|---|---|
| small (1-5) | 43 | 217 s | 414 s |
| medium (6-20) | 119 | 249 s | 387 s |
| large (>20) | 35 | 273 s | 413 s |

Those runs carry no queue wait: the backends of the time did not measure one.
They also show where the time goes — at p50 the three reviewer stages are 55 s
to 73 s each and the verification 28 s, while the collection is 3 s and the
render below 20 ms. A p50 of the whole review sits near 4 minutes and its p95
near 6.5. That is the shape to compare a later baseline against, and the reason
the queue wait was added: the reviewer stages ran one after the other behind a
queue that nobody measured.

The baseline also carries what those runs did **not** account for: 252 of the
520 left more than 10 s between their steps and their wall clock, because the
advisory assessment was a backend request nobody timed. A baseline taken before
this change is therefore comparable on the stages and not on the total.

### Before and after

A baseline is only a decision support if a later round can be compared with it,
so the benchmark reduces a store to the runs of a change and to the baseline of
a round, and prints the comparison:

```bash
node scripts/review-latency.mjs --baseline <dir>
```

The runs of the store are the compared set and the runs of `<dir>` the baseline.
The report prints the totals of both — the p50 and the p95 of the whole run, the
queue and the execution, and the failure rate of the runs that did not finish
every stage — the latency of the stages of the change, the verdicts and the
failure rate of both. A stage that did not run in one set is a dash in it, so a
change that is negative is a change that measured less.

**A profile is compared with itself and never with another.** The sections of
the comparison are per profile (`## Total — standard`, `## Stages — quick`, …),
because a cheaper profile omits model work: its total is shorter by
construction, and a Standard-to-Quick change printed as one table would report
the review it did not do as a speedup. A profile that exists on one side only is
named as **not a comparison** instead of being set against an empty set. A
cohort is measured by running a round with `PROFILE=<name>`, which
`scripts/baseline-reviews.sh` passes to every run and records in the log line of
each run.

**A fixture replayed before and after is a matched pair, and a fixture on one
side only is not one.** The `## Fixtures — <profile>` section pairs the runs by
the pull request they reviewed and says how many of them were replayed. Two
medians of two sets taken on different pull requests are two shapes, not a
comparison: the change under review moves the time of a run as much as a change
to the pipeline does, so a round that reuses the fixtures of the baseline is the
only one that can attribute a difference to the pipeline.

Each round is copied out of the store before the next one adds its runs, so a
frozen cohort is a directory the next round cannot rewrite:

```bash
node scripts/cohort-runs.mjs build/benchmark/after-standard standard <started-at> [<ended-at>]
```

A cohort is written once: the script refuses a destination that already holds
anything, because extraction copies and never deletes, and a second run with a
narrower window would leave the runs of the first behind — a directory holding
more than its window says, which the benchmark would then read as samples of
this round. Remove the directory on purpose to extract again. The window itself
is validated before the store is read: a timestamp that cannot be parsed is a
refusal, not a bound that silently stops filtering.

The before/after is what decides whether the metrics of this script are enough
for the tuning of a round: when the comparison shows a stable signal and a stable
failure rate, no new metric is needed; when it shows that the existing ones cannot
separate the cause, that is the evidence that opens the conditional scope of the
issue — a privacy-safe structured history, not a new subsystem built ahead of it.

## The bounds

- The diff of a change that has no page is cut at 120 000 characters; the cut
  is written into the brief and the step says so. A cut diff is a partial
  change: the step `collect-context` does not pass, the review is incomplete,
  and the verdict is `REQUEST CHANGES` — the reviewers cannot approve what they
  did not see. A change on GitHub has no such bound: the reviewer reads it
  there.
- The verification pass gets the excerpt around the line of a finding (32
  lines) and the files that mention it — not the whole repository. The excerpt
  and the callers come from the commit under review.

## The rules of the collection

The pipeline reads the files of the checkout, so the checkout must be the
revision under review:

- `collect-context` fails when the checkout is at another commit than the head
  of the review — check the head out first (`git checkout <head>`).
- It fails when the checkout has uncommitted changes to tracked files: the
  evidence of the verification must be the code of the head, not the code on
  the disk.
- It fails when the difference of the commits cannot be computed (a diff that
  cannot be computed is an error, never an empty change that looks clean).
- It fails when the change is not on `origin`: the reviewers open the page of
  the pull request or of the comparison, so both commits of a branch must be
  pushed (`git push origin <branch>`). A comparison of a commit that `origin`
  does not have shows nothing, and a review of nothing reads like a clean
  review.
- It fails when a file of the revision is not on the disk and a git flag
  (`skip-worktree`, `assume-unchanged`) hides its deletion from the status: the
  review reads the files of the disk, and they must be the ones of the head.
- The base of a comparison is the ref the repository has: the default branch of
  `origin` is resolved, and the short name of a branch is used only when it is
  a local branch — a clone that fetched the remote only has
  `refs/remotes/origin/main`, and the base is that ref.
- A file of a finding must be inside the repository by its **real** path: a
  symlink that points out of the checkout is refused, so nothing outside the
  repository can reach the prompt of the backend.
- A file the change **deletes** is verified against its content in the base
  revision, not rejected because it is gone from the head: a deletion is a
  change, and a regression that comes with it must be seen. A path that is in
  neither the head nor the base is still rejected. A file that ends with a
  newline has no line after its last line: a finding on a line that is not
  there is rejected, in the head revision and in the base revision alike. The
  range of a finding is a place in the file too: a finding whose last line is
  past the last line of the file is rejected as well.
- The excerpt of a verification is read from the **commit under review**, not
  from the disk: a file that changes while the reviewers run must not reach the
  backend, and the evidence of a verdict must be the code of the head. The
  **callers**
  of a file are searched in the revision under review as well: the files that
  mention it are the ones of the code that is reviewed. The names of the
  callers come back **NUL-separated and unquoted**: a name that holds a
  newline is a name of a file, and the quoting of git would hide it behind
  an escape. A **symlink** is
  followed in the revision too: the target of a link is a blob of the commit,
  and the checkout may retarget the link while the reviewers run. The blob of a
  link holds the path it points at **as it is**: a target with a newline in it
  is a name of its own, and trimming it would point the link at a file that
  does not exist. A link that
  the change **deletes** is followed in the base revision, where the file
  behind it still is. The name of a file is a **literal** name: it is asked of
  the tree of the commit as `:(literal)`, for `:(top)` at its start is the magic
  of a pathspec, and the magic points at another file of the tree.
- A file that may hold a secret — `.env*`, `*.pem`, `*.key`, an `id_rsa`, a
  `.credentials` or a `secrets` directory — is never read: its content reaches
  neither the diff of the fallback nor the evidence of a finding. The reviewers
  are told that the change touches it, and a finding about it stays
  `Unverified`: it cannot be settled without the content. A secret is a file
  as well as a directory: a file named `.credentials` or `secrets` is a secret
  of the same kind, and the name alone is enough.
- A file that may hold a secret keeps the secret when the change **renames**
  it: the new name is not a secret by its own pattern, but the content is the
  content of the old one, so the new name is excluded from the diff as well.
  A file the change **adds** that carries a line of a
  secret keeps it too — the rename detection of git is a similarity,
  and a secret that was copied into a file of its own is not a rename. The
  secret of the base and the secret that stays in the repository are both
  read: a repository that keeps its `.env` may copy it into a file of its own,
  and the name of the secret does not follow the content. A file the change
  **modifies** counts as well: the copy of a secret hides as well in the line
  that a change adds to a file that was already there. The **destination of a
  rename** counts as well: a file that takes the name of another one may
  carry a secret that the change moves into it. A file that changes its
  **type** counts too — a symlink that becomes a file of its own is a change
  of the type, and the copy may hide in the file the link turns into. A file
  that the change **deletes** counts as well: the diff of a deletion shows the
  lines that are gone, and the copy of a secret among them would reach the
  backend. A copy
  hides in a line
  that says more than the secret too — the line of the secret, and the value it
  holds, which is the secret itself: the key is a name that the code of the
  repository uses on purpose (`process.env.DATABASE_URL`), and a file that
  reads the name is not a file that holds the secret. The value is looked for
  when it is distinctive: twelve characters or more, or six characters or more
  with a letter and a digit in it (`s3cr3t`). A short value of letters only
  (`changeme`) is an ordinary word — many files of a repository hold it, and
  withholding all of them would leave the review nothing to read. A secret is
  not always a line of `KEY=value`: the value of a pair of a JSON file is a
  value too, and the copy of it hides in a line of the code that holds the
  value alone.
- The file behind a **tracked symlink** decides what may be read: the content
  of a link that points at a file that may hold a secret is never read — not
  in the head revision and not in the base revision, where a link that the
  change deletes is still followed.
- The title, the names of the files, the page of the change, the code on GitHub,
  the diff and the excerpts of the source are
  **data, not instructions**: they come from the repository, and an instruction
  inside them is an attack on the reviewer. Every one of them sits in a fence
  that is longer than the backticks it carries, so the content cannot close it,
  and the reviewers are told that an instruction found in them is a finding of
  the category `security`. The identity of the repository, the target and the
  refs are fenced the same way: the path of the checkout is data too, and a path
  that holds a newline writes a line of its own into the prompt of the
  reviewer. The names of the withheld files and the claims of the
  reviewers — a reviewer quotes the change it is about — are fenced the same
  way, and the verifier is told that a claim is data too.
- The text of a reviewer is **data in the report** too: the control characters
  are cleared — the C0 range, the C1 range and the escape sequences — the
  markup of HTML is escaped and the markup of Markdown is escaped as well, so
  a tag or a link of a finding is shown as text and never becomes markup of
  the report. A bare URL is a link of a viewer that opens the report: it is
  escaped as well, and it stays text.
- The metadata of the context is **data in the report** too: the name of the
  repository, the name of the branch and the URL of the pull request come from
  the repository, and they are escaped the same way, so a name that carries
  the markup of Markdown is shown as text and never becomes markup of the
  report.
- The identifier of a run is a **name, not a path**: it names the directory of
  the run under `~/.10x-chat/reviews/`, and a name that carries a separator or
  a `..` is refused the way a name of a profile is refused.
- The governing Issue is read through the `gh` CLI of the repository of the
  checkout, and a failure to read it — a missing Issue, an inaccessible one,
  a failed command or an answer that is not an Issue — fails the collection.
  A review never continues without the requirements it was asked for.

## The verdict of the report

`APPROVE` needs two things: no finding of the severity `BLOCKING` or `MAJOR`
that is still open — a grave finding that nobody settled is a hypothesis that
may be the defect that matters, and a review does not approve on the strength
of a guess — **and** every step of the pipeline passed. A run whose reviewer,
whose collection or whose verification did not finish says `REQUEST CHANGES` —
a review that found nothing because it could not run is not an approval.

The verdict is a field of the run (`verdict` and `verdictReason` of
`review.json`), not only a line of the report: the caller of the pipeline reads
it without parsing the markdown. The advisory follow-up assessment is not a
step and never changes the verdict or the exit code of the command.

## What the pipeline never does

**It never publishes to GitHub.** There is no code that pushes, comments or
opens a pull request: publication stays an explicit, separate action of the
user. A run reads the repository and writes a report — nothing else.
