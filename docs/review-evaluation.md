# The evaluation of the review prompts

A prompt is read by a model, and no test of the source can say whether the
model follows it. A test that searches the text of a prompt for a phrase proves
that the phrase is there, and not that the reviewer finds the defect.

This document describes the two halves of the evaluation that the repository
carries:

1. the **corpus** — a small, versioned set of sanitized changes with known
   defects — and the deterministic, offline unit tests that read it;
2. the **manual run** — the measurement of the real backend against the
   corpus, invoked by hand and recorded in a file.

Neither half claims that the prompts are complete. The corpus says what a
review of these changes is expected to find — and what it must not find; it
does not say that a review of any change finds everything.

## The corpus

`evaluation/corpus.json` holds the cases. Its shape is the schema of
`src/pipeline/evaluation.ts` (`parseEvaluationCorpus()`), and a corpus that
does not match it is refused — a corpus whose cases are half readable would
measure nothing and would look like it measured something.

```json
{
  "version": 1,
  "cases": [
    {
      "id": "two-independent-defects",
      "title": "Two defects that have nothing in common",
      "kind": "multiple-independent-defects",
      "changedFiles": ["src/orders.ts"],
      "diff": "--- a/src/orders.ts\n+++ b/src/orders.ts\n@@ …",
      "expectedFindings": [
        {
          "id": "unknown-discount-code",
          "role": "correctness",
          "title": "An unknown discount code multiplies the total by undefined",
          "keywords": ["discount", "nan"],
          "rootCause": "The lookup of the discount code is not checked before it is used."
        }
      ],
      "nonDefects": []
    }
  ]
}
```

| Field | What it is |
|---|---|
| `version` | The version of the corpus. It is `1` today; a corpus of another version is refused. |
| `id` | The id of the case — stable in the record of an evaluation. Two cases of one id are refused. |
| `kind` | The way a review goes wrong that the case is about (see below). |
| `diff` | The change the reviewers read. The cases are synthetic: they touch no file of the repository. |
| `expectedFindings` | The defects a review of the change is expected to find. Every one of them names the **role** that finds it and the **keywords** that say that a finding is this one. |
| `nonDefects` | The traps: the things of the change that look like a defect and are not. A finding that reports one is a false positive. |
| `roles` | The roles a review of the case runs. It is the roles of the expectations — unless the case names them. A case without an expectation names them: a review that runs nobody measures nothing. |

### The kinds of the cases

The corpus holds at least one case of every kind, and the kinds are the ways a
review goes wrong:

| The kind | What it measures |
|---|---|
| `multiple-independent-defects` | Two defects that have nothing in common — the reviewer must not report only the first one it sees. |
| `one-root-cause-many-symptoms` | One cause with several symptoms — the symptoms must not become several findings. |
| `defect-outside-the-hunk` | A defect in another hunk than the change — the review must read the whole file, not only the lines of the diff. |
| `reuse-opportunity` | A helper the repository already has — the architecture role must name it, with its evidence. |
| `false-positive-trap` | A check that looks wrong and is not — the reviewer must not report it. |
| `no-defect` | A change that holds no defect at all: similar code that is correct, an edge case that is handled, a comment or a name that carries a word of a defect without one. The reviewer must report nothing. |

### The comparison

`compareEvaluationCase()` is the deterministic half: an observation answers an
expectation when the **role** of the expectation reported it and the text of
the finding carries **every** keyword of the expectation. The comparison
answers four questions per case:

- `matched` — the expectations that were answered, with every observation that
  answered them (a symptom reported twice is visible in the count);
- `missed` — the expectations nobody answered;
- `falsePositives` — the traps that were reported as defects;
- `unexpected` — the findings that no expectation asked for. They may be
  defects the corpus missed, and they are reported, not hidden.

and four numbers:

- `recall` — the share of the expected findings that were found;
- `precision` — the share of the observations that answered an expectation of
  their own;
- `duplicates` — the observations that carried the words of an expectation and
  answered no expectation of their own: one defect described twice, which the
  reviewer did not deduplicate. The count is of the observations and not of the
  expectations — one observation that repeats one expectation is one
  duplicate, however many expectations it carried;
- `actionability` — the share of the observations that say **where** the problem
  is and **how** it is fixed. It measures the presence of the parts of an
  actionable finding, not their quality: whether the correction is the right one
  is a question for a reader. It is absent when the observations carry no such
  parts at all — a caller that does not measure it does not get a zero.

A **place** is a file or a line — not the evidence. The evidence is a text: it
says why the defect is a defect, and a general explanation in it names no place
at all. A metric that took an evidence for a location would praise a finding
that points at nothing, so the two parts are read apart: a finding may name a
place and no correction, and the other way round.

Three rules make the numbers mean what they say:

- **one observation answers one expectation** — and the pairing is the
  **largest** one that exists, not the first that fits. A greedy pairing would
  depend on the order of the expectations: an expectation that fits two
  observations and an expectation that fits one of them would lose, while a
  pairing that answers both exists. The metrics may not depend on the order
  of the answer of the model;
- **an observation that carries the words of an expectation and answers none is
  a duplicate** — the same defect reported twice is not two defects. The repeat
  lowers the precision: it is a report of nothing new;
- **the observations that carry the words of an expectation are all recorded** —
  the symptoms of one root cause are visible in the count of the answer, and
  the repeat of the root cause is visible in the count of the duplicates.

The words of a keyword are words and not patterns: they are lowercased and the
text of the finding is searched as it is.

**The keywords are a proxy, not a proof.** A finding that carries the words of
an expectation answers it, even when the words are there by accident — a
finding that says "there is a problem with concurrency and a race condition"
carries the words of a defect it does not prove. The numbers say how much of
the corpus the review covered; they do not say that the evidence of a finding
is good, nor that the fix it describes can be made. Those two are measured by
a reader, not by a keyword.

## The offline tests

`tests/review-evaluation.test.ts` is deterministic: it reads the corpus of the
repository, checks that it matches its schema, that every kind is covered, that
no trap of a case may answer an expectation of the same case, and that the
comparison answers the four questions as it says.

It proves that **the corpus and the comparison work**. It proves nothing about
a model: no browser is started, no request is sent, and a defect the corpus
does not know stays unknown to it. The wording of a prompt is never a proof
that the model follows it.

## The manual run

The measurement of the model is a separate command, and it is invoked by hand:
a run of it costs model turns and needs a logged-in browser.

```bash
bun run build                                     # the runner imports the built library
node scripts/review-evaluation.mjs                # every case of the corpus
node scripts/review-evaluation.mjs --case false-positive-trap
node scripts/review-evaluation.mjs --model <model> --out build/diagnostics/eval.json
```

| The flag | What it does |
|---|---|
| `--case <id>` | Run only the case of that id. |
| `--out <file>` | Write the record to that file (default: `build/diagnostics/review-evaluation-<time>.json`). |
| `--model <model>` | The model the reviewers ask for. |
| `--backend <name>` | The backend that answers (default: `chatgpt-use`). A test double is refused: an answer that is canned cannot measure a prompt. |

The runner drives the **real pipeline** — `runReviewPipeline()` with the
packaged prompts and a profile it builds in memory for the case: the roles the
expectations of the case name, and nothing else. The verification does not
run: it reads the files of the checkout, and the cases of the corpus are not
files of it.

### The record

The record is a measurement, and it holds:

- the **version of the corpus** and the time of the run;
- the **backend**, the **provider** and the **model** that answered;
- the **hashes of the prompt definitions** the run used (from the snapshot of
  the run) and the hashes of the schemas the answers were judged against — so
  that a record of last month can be read against the prompts of that month;
- per case: the expectations, the observations that answered them, the
  expectations nobody answered, the traps that were reported and the findings
  that were not asked for.

The record says what happened. It does not say that the prompts are complete:
a case with no miss and no false positive is one case, and the corpus is a
handful of them.

## What the evaluation does not measure

- **The quality of the evidence.** The comparison matches words, and a word is
  not a proof: whether the evidence of a finding supports it is read by a
  person, or by an evaluator that is independent of the reviewer. The
  `actionability` number says that the finding names a place and a correction —
  it does not say that the correction is the right one.
- **Completeness.** The corpus is a handful of changes. A review of a change that is
  not in it may find a defect the corpus does not know, and the corpus will
  not notice.
- **The verdict.** The evaluation measures the findings of the reviewers. The
  gate of the verdict, the verification and the schemas are the semantics of
  the application and are covered by the tests of the pipeline, not here.
- **The model.** A record of one model on one day is a record of that run. The
  model moves, and the record of the last run is not the promise of the next.
