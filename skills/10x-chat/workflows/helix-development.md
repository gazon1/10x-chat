# Helix-style development playbook

Use it when the user asks for a change to be built in a repository — feature, fix, refactor, migration — and wants it gated: small checkpoints, verification, independent review, and evidence before the next step.

**Division of labour.** The coding agent (you) inspects and changes the target repository and runs its checks. 10x-chat supplies the independent adversarial review and the discipline around when to proceed. 10x-chat never edits the repository and never runs its build.

**The reviewer reads the repository on GitHub itself — no files are sent at all.** Give it the repository URL and the commit SHA of the checkpoint; it opens the files, the conventions and the surrounding code on its own. A pasted diff is a worse reviewer than one that can read the change where it lives.

- The prompt carries the **GitHub coordinates** — repository URL, branch, commit SHA — plus the checkpoint's goal and acceptance criteria. Nothing else.
- **No files are attached.** No `--file` (inlined into the prompt), no `--attach` (uploaded).
- The checkpoint must be **on `origin`** before the review: the pipeline commits and pushes the branch (step 6), when the user asked for that publication. **A pull request is not required** — a pushed branch without a PR is reviewed by its base and head SHA, exactly as in the PR-review playbook. If the checkpoint cannot be pushed at all, the independent review does not run: the checkpoint stays open and the report says the review was `UNAVAILABLE`. A provider that cannot open the repository must say so; that role is then `UNAVAILABLE`, not silently skipped.

## The automated path: `10x-chat workflow`

The steps below are the manual playbook. When the work starts from **a GitHub Issue** and the repository has an **Orca** runtime, the same loop can run itself:

```bash
10x-chat workflow start --issue 59
```

It reads the Issue, creates an isolated worktree for it, starts a coding agent in it, reviews the change with the review pipeline, sends the findings back to the agent and repeats — until the review approves the change or the workflow blocks. `10x-chat workflow status|resume|stop|report` inspect it, continue it, stop it and print its report.

Use the automated path when the task is an Issue of the repository and the environment has Orca; use the manual playbook below when the task is not an Issue, when the agent is not the one of Orca, or when the user wants to steer every checkpoint. **The automated path never publishes**: it does not push, does not open a pull request, does not merge and does not delete the worktree — the change stays for a human, and the approval of the model is not the approval of a human. Details: [docs/workflow.md](https://github.com/gazon1/10x-chat/blob/main/docs/workflow.md).

## 1. Understand before touching

- Read the target repository's own instructions: `AGENTS.md`, `CLAUDE.md`, `README`, `CONTRIBUTING`, and the CI configuration. They define the conventions, the commands and the definition of done. They outrank your defaults.
- Follow [project-context.md](project-context.md): reuse a current **Project Context Brief** when one exists, or prepare a temporary context summary from the repository's existing documentation and source if it does not (the workflow must still work). Before reuse, check referenced sources for existence and drift and mark stale/missing claims unverified; treat contradictions and `CONFIRMED`/`INFERRED`/`UNKNOWN` status as defined there. Do not rewrite project docs or the brief automatically.
- Map the architecture: the entry points, the layers, where the change belongs, the neighbouring code that a change here would break.
- Learn the **verification conventions**: the exact commands the repository documents for tests, lint, types and build — and how they are run in CI (working directory, flags, environment).
- Restate the task in your own words, with the acceptance criteria the user implies. If the task is ambiguous in a way that changes the design, ask now — a wrong assumption here costs a whole checkpoint.

## 2. Assess the approach before you plan

Before splitting the work, decide **how** the task should be solved. Consider these options in order and stop at the first that solves it:

1. **Reuse** an existing abstraction or implementation in the target repository.
2. **Use the standard library** and built-in platform capabilities of the language or runtime.
3. **Reuse an existing project dependency** already in the manifest.
4. **Evaluate an external library or maintained tool** — only if the first three do not solve the problem.
5. **Implement custom functionality** only when the previous options do not adequately solve it.

Answer three questions and write the answers down:

- **Refactor first?** Is there existing code that should be simplified or refactored before adding functionality? Can duplication or an incorrect abstraction be removed instead of adding another layer? Is the refactoring necessary for the task, or merely aesthetic?
- **Reuse instead of implementing?** Does an existing dependency already solve the problem? Is there a stable, maintained library or tool that covers most of the requirements? Would adopting it be simpler and safer than maintaining a custom implementation?
- **Evaluate the real cost** (for a proposed external solution): maintenance activity and release history; compatibility with the project's language/runtime versions; license; security and known limitations; documentation and API stability; integration and migration cost; whether it introduces more complexity than it removes. **Do not recommend a dependency merely because it exists.**

Record exactly one decision:

| Decision | When |
|---|---|
| `REFACTOR FIRST` | Existing code is simplified or a wrong abstraction is removed, and the task rides on that. |
| `REUSE EXISTING SOLUTION` | An existing abstraction, standard-library capability or dependency covers the task. |
| `IMPLEMENT DIRECTLY` | Nothing above solves the problem; custom code is the smallest correct answer. |
| `NO CHANGE NEEDED` | The task requires no change — say so plainly and stop. |

The decision belongs to the plan and is written before the first checkpoint:

```markdown
### Approach
- Decision: <REFACTOR FIRST | REUSE EXISTING SOLUTION | IMPLEMENT DIRECTLY | NO CHANGE NEEDED>
- Approach: <one sentence>
- Considered: <existing code, dependencies, libraries or tools>
- Rejected: <alternative> — <why>
- Preliminary refactoring: <none, or what it is>
- Effect on scope and maintenance: <one sentence>
```

If no suitable alternative exists, state that explicitly rather than inventing one.

A preliminary refactoring named in the Approach block is part of the plan — its own checkpoint when it is separable from the rest — and not the speculative refactoring that step 4 forbids.

## 3. Split the work into ordered checkpoints

A checkpoint is small enough to review in one pass and to revert in one step. Reuse the project context (and its invariants, contracts and verification conventions) when planning checkpoints and when scoping their acceptance criteria; include only the relevant, status-marked context for the work at hand. The plan carries the **Approach** block of step 2 — the decision and the rejected alternatives stay visible in it, and the checkpoints implement that decision rather than a different one.

Each checkpoint states five things:

| Field | Content |
|---|---|
| **Goal** | One sentence: what becomes true when this checkpoint is done. |
| **Scope** | The files or areas it touches — and nothing else. |
| **Acceptance criteria** | Checkable conditions (behaviour, contract, output). |
| **Verification** | The exact commands or manual procedure that prove the criteria, taken from the repository's conventions. |
| **Non-goals** | What this checkpoint deliberately does *not* do (later checkpoints, unrelated cleanup, speculative generality). |

Template:

```markdown
### Checkpoint 2 — <name>
- Goal: <one sentence>
- Scope: <files / areas>
- Acceptance criteria:
  1. <checkable condition>
  2. <checkable condition>
- Verification: `<exact command>` → <what a pass looks like>
- Non-goals: <explicitly excluded work>
```

Order the checkpoints by dependency, not by convenience. A checkpoint that leaves the repository in a broken state is not a checkpoint — each one ends green (or is explicitly gated as a WIP with a human decision).

## 4. Implement only the current checkpoint

- Stay inside the declared scope. No speculative refactoring, no unrelated cleanup, no "while I was here" changes.
- Follow the conventions of the surrounding code, not the conventions of another project you know better.
- Write the code the checkpoint asks for; keep the diff reviewable.
- If the checkpoint turns out to need a much larger change, stop, split it further, and record the new checkpoint list.

## 5. Run the repository's own checks

Run the checks that cover the change, using the repository's documented tooling — its test command, its linter, its type checker, its build. Use the repository's environment (its package manager, its container, its config).

Scope the run to what the checkpoint touches where the tooling allows it, but a full run is the default when the change is cross-cutting.

Record for each check: the exact command, the exit code, and the relevant output. Four states exist, and they are not interchangeable:

- `PASSED` — ran, exit code 0.
- `FAILED` — ran, non-zero exit code, or a test failure.
- `SKIPPED` — deliberately not run, with the reason.
- `UNAVAILABLE` — cannot run here (no display, no dependency, no network, no toolchain). Not the same as a pass.

A check that is `FAILED` or `UNAVAILABLE` stays visible in the report. It is never rewritten into a pass, and "probably fine" is not a result.

## 6. Commit, push and — only on request — open the pull request

A review needs a target the reviewer can open, so the checkpoint goes to `origin` first — commit it and push the branch. **Publication needs the user's word**: the read-only check and the publication are two separate procedures, and the commands of the second one run only after the user said yes.

**A pull request is a convenience, not a precondition.** There are three targets, exactly as in the PR-review playbook:

| Target | How you recognise it | The reviewer reviews it by |
|---|---|---|
| **A — a pull request exists** | `gh pr view` prints a number | the PR: number, URL, base/head SHA, the diff and the discussion |
| **B — the branch is pushed, no pull request** | the branch is on `origin`, `gh pr view` prints nothing | base/head SHA, the compare URL and the commit page |
| **C — the checkpoint is still local** | `git status --short` is not empty and the change is not on `origin` | ask about publication first |

Read the state first — this block never publishes:

```bash
git status --short                 # read it: only the files of this checkpoint
git branch --show-current
gh pr view --json number,url -q '"#\(.number) \(.url)"' 2>/dev/null || echo "no pull request"
```

**Publication — only after the user's word:**

```bash
git add <path> …                   # add those paths by name — never everything at once
git commit -m "<message in the repository's style>"
git push origin <branch>
git rev-parse HEAD
```

**Never commit what you did not read.** Adding everything at once (the all-files flag of `git add`) sweeps in everything in the working tree — a leftover file, a local config, a `.env` with credentials. Read `git status --short` first, add the paths of the checkpoint by name, and read the diff (`git diff --cached --stat`) before the commit. A file that looks like a secret (`.env`, `*.pem`, `credentials*`, a token in a config) stops the commit and goes to the user.

**Target A — a pull request exists.** Nothing is committed, nothing is pushed, no PR is created. Take the coordinates from it:

```bash
gh pr view <n> --json number,url,baseRefOid,headRefOid \
  -q '{number: .number, url: .url, base: .baseRefOid, head: .headRefOid}'
```

**Target B — the branch is pushed, no pull request.** The base of the comparison is the **default branch of the repository** — resolve it, never assume `main`:

```bash
BASE_REF=$(gh repo view --json defaultBranchRef -q .defaultBranchRef.name)
git fetch origin "$BASE_REF" --quiet
BASE=$(git rev-parse "origin/$BASE_REF")
HEAD=$(git rev-parse "origin/<branch>")
```

If the repository has no default branch, take the base from the pull request the branch would open (`gh pr view <branch> --json baseRefName -q .baseRefName`), and if there is none, from `git symbolic-ref --short refs/remotes/origin/HEAD`. **Never leave `BASE_REF` empty** — an unset variable makes the fetch fail with an error that looks like a network problem.

The reviewer opens the compare URL `https://github.com/<owner>/<name>/compare/<base-sha>...<head-sha>` and the commit page `https://github.com/<owner>/<name>/commit/<head-sha>` itself. **Do not hold the review back for a pull request, and do not treat its absence as a blocker.**

**Target C — the checkpoint is still local.** The reviewer reads the repository on GitHub, so it cannot see an unpushed checkpoint. Ask the user: *"The checkpoint is not on `origin` yet — may I commit and push it?"*

- **Yes** → publish (the block above), then continue with target **A** or **B**.
- **No, or the push is impossible** (no rights, no remote, nothing to push) → publish nothing. The checkpoint stays local and the independent review is `UNAVAILABLE` — with the reason in the report. The checkpoint itself is not lost: the local analysis of the change still happens and is labelled as such, exactly as the local review path of the PR-review playbook describes it.

**Opening the pull request is optional and happens only with the user's word.** If there is no pull request, ask: *"The branch `<branch>` has no pull request — may I open one?"* Only after the answer comes the creation:

```bash
gh pr create --base <base> --head <branch> --title "<title>" --body "<what this branch changes>"
```

Without that answer nothing is created — and the review still runs as target **B**.

Pushing the branch and opening the pull request are part of the pipeline, when the user asked for them. Merging, tagging a release or deploying is never (step 10).

## 7. Independent adversarial review of the checkpoint

Ask 10x-chat for an adversarial review of *this checkpoint*, in a fresh conversation (`--new-chat`), pointing it at the repository. Give the reviewer the same relevant project context as defined in [project-context.md](project-context.md) (reused brief or temporary summary), with claims marked `CONFIRMED`/`INFERRED`/`UNKNOWN` or unverified/stale and sourced where possible — and no other reviewer's findings or conversation history:

```bash
10x-chat chat --provider chatgpt --new-chat --timeout 900000 \
  -p "You are an adversarial reviewer. Your job is to find the ways this change fails.
Assume it is wrong until the code proves it.

Read the code yourself on GitHub — do not guess and do not ask for the files:
  Repository:   https://github.com/<owner>/<name>
  Pull request: #<n> — https://github.com/<owner>/<name>/pull/<n>
  Compare:      https://github.com/<owner>/<name>/compare/<base-sha>...<head-sha>
  Commit:       https://github.com/<owner>/<name>/commit/<sha of the checkpoint>
  Branch:       <branch>
  Base:         <base-sha>
  Head:         <sha of the checkpoint>
  Conventions:  read AGENTS.md and CONTRIBUTING.md at that commit

If the checkpoint has no pull request, review the compare URL and the commit page instead of the pull request page.
Open every changed file at the head SHA and the code around it. Look for: wrong logic, unhandled edge cases, missing error handling, races, security holes, broken callers, violated conventions of this repository, missing tests, and scope that creeps beyond the stated goal.
For each finding: SEVERITY (BLOCKING | MAJOR | MINOR | INFO), LOCATION (file:line), PROBLEM, IMPACT (the concrete failure scenario), EVIDENCE (the code that shows it), FIX (the minimal correction).
Also state explicitly whether the acceptance criteria below are met by the code as written.
Acceptance criteria:
<the checkpoint's criteria>
If you find nothing blocking, say so. Do not invent problems, and do not rewrite the code."
```

Fill every placeholder with the coordinates of the target of step 6: for target **A** the pull request coordinates, for target **B** the base and head SHA and the compare URL. **A pull request is never a precondition** — the review of a pushed branch runs exactly the same way.

Use a second independent review — a second adversarial reviewer conversation — for the same checkpoint when the change is risky: two independent adversarial reviews catch more than one twice. There is no cross-provider fan-out any more (the product supports a single chat provider, ChatGPT), so a second opinion within that provider is another reviewer conversation, not a parallel split of one prompt.

**A full context window is not a failed review.** The backend cannot continue a conversation: every ask starts a new chat and 10x-chat does not summarize one chat into the next, so the context of a checkpoint comes from its prompt. When ChatGPT shows the banner "Continue in a new chat", the answer of that attempt is not usable: run the same role again with the context of the checkpoint in its prompt — the same reviewer, a fresh conversation, still bound to the same repository and branch. Treat the answer of the new attempt as the answer of that reviewer; never restart a role because the chat was cut.

## 8. Resolve the findings

Fix every `BLOCKING` finding. Fix or explicitly resolve every `MAJOR` one. `MINOR` and `INFO` are recorded, not silently dropped.

Each finding ends in one of three states:

- **Fixed** — the change is applied, and the check that covers it was re-run.
- **Rejected** — you checked it and it is not a defect; record why.
- **Accepted** — a real issue you are not fixing now, with the reason and the human decision behind it.

Never resolve a finding by editing the report instead of the code.

## 9. Gate and proceed

Proceed to the next checkpoint only when:

- every acceptance criterion of the current checkpoint is met;
- every check relevant to the checkpoint is `PASSED`, or its non-pass state (`SKIPPED` / `UNAVAILABLE` / `FAILED`) is explicitly accepted by the user;
- no `BLOCKING` finding is open.

If a gate fails, stop and report. Do not push the problem into the next checkpoint and do not keep going because "the next step might fix it". If the user explicitly accepts the exception, record it as a human decision — who accepted it, what was not verified, and what risk it carries.

**Project context updates (only when material).** If an accepted change materially changes architecture, contracts, or constraints, the brief may be updated only with an explicit decision by the repository owner or coding agent: revalidate affected claims, record sources/status, and never rewrite ADRs, specifications, README/source files, or the brief automatically. Do not update it for ordinary implementation details.

## 10. Never merge or release autonomously

Committing, pushing the branch and opening the pull request are part of the pipeline when the user asked for them (step 6) — a request to review is not a request to publish; without the user's word the checkpoint stays local and the independent review is `UNAVAILABLE`. **A pull request is never required**: a pushed branch without one is reviewed by its base and head SHA. Merging, tagging a release or deploying never happen without an explicit instruction from the user.

## 11. Integration review and completion report

After the last checkpoint, run one review over the *combined* change — at the pushed head SHA, since the interaction between checkpoints is where integration bugs live — and finish with the completion report in [report-format.md](report-format.md):

- what was built, per checkpoint;
- the acceptance criteria and their status;
- the checks that ran, with their exact commands and results;
- the findings, their resolution and who accepted what;
- the checks and scenarios that were **not** verified, and why;
- the remaining risks and the follow-ups that were deliberately deferred.

## Checklist

- [ ] Repository instructions, architecture and verification conventions read; project context reused or temporarily summarized per [project-context.md](project-context.md) (with freshness/conflict checks as applicable).
- [ ] Approach assessed **before** the checkpoints: existing code, standard library and platform capabilities, project dependencies and external solutions considered; one decision recorded (`REFACTOR FIRST` / `REUSE EXISTING SOLUTION` / `IMPLEMENT DIRECTLY` / `NO CHANGE NEEDED`) with the alternatives and why they were rejected.
- [ ] Ordered checkpoints with goal, scope, acceptance criteria, verification, non-goals, planned against the relevant project context.
- [ ] Only the current checkpoint implemented; no speculative refactoring.
- [ ] Repository's own checks run, each recorded as PASSED / FAILED / SKIPPED / UNAVAILABLE with its command and output.
- [ ] The checkpoint is committed and pushed to `origin` — with the user's word — and the reviewer read that SHA; no file was attached — neither `--file` nor `--attach`.
- [ ] The review target identified: an existing pull request, or a pushed branch without one. A pull request was never required, and its absence was not treated as a blocker.
- [ ] Independent adversarial review of the checkpoint with the same relevant, status-marked project context and isolated first passes; findings fixed, rejected with reason, or explicitly accepted.
- [ ] Every acceptance criterion has recorded evidence.
- [ ] Proceeded only with the gates satisfied or an explicit human exception.
- [ ] Project context updated only for a material architecture/contract/constraint change and only with an explicit decision; no automatic rewrites of docs or the brief.
- [ ] Committed and pushed per checkpoint, with the user's word; nothing merged or released without an explicit instruction.
- [ ] Integration review done; completion report written.
