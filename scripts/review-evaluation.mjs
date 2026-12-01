#!/usr/bin/env node
// Measure the review prompts against the evaluation corpus.
//
// The corpus (evaluation/corpus.json) is a small, versioned set of sanitized
// changes with known defects, expected independent findings and deliberate
// non-defects. The unit tests of the corpus prove that the corpus is readable
// and that the comparison works — they cannot prove that a model follows a
// prompt, and no test of the source ever will. This runner is the other half:
// it runs the real pipeline against the real backend (chatgpt-use) and writes
// a record of what was expected and what was observed.
//
// It is invoked by hand, not by CI: a run of it costs model turns and needs a
// logged-in browser, and its result is a measurement, not a gate.
//
// Usage:
//   node scripts/review-evaluation.mjs [--case <id>] [--out <file>] [--model <model>]
//                                      [--backend <name>]
//
// The package has to be built first — the runner imports the built library:
//   bun run build
//
// The record holds the corpus version, the model, the hashes of the prompt
// definitions the run used and, per case, the expected findings against the
// observed ones. It is a measurement: it never claims that the prompts are
// complete, and a case nobody answered is a miss, not a pass.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORPUS_FILE = path.join(ROOT, 'evaluation', 'corpus.json');

/** The backend that answers — the one that drives the browser. */
const DEFAULT_BACKEND = 'chatgpt-use';

/** The id of the profile the runner builds in memory for a case. */
const EVALUATION_PROFILE = 'evaluation';

/** The arguments of the run. */
function parseArgs(argv) {
  const options = {
    case: undefined,
    out: undefined,
    model: undefined,
    backend: DEFAULT_BACKEND,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      index += 1;
      return next;
    };
    if (arg === '--case') options.case = value();
    else if (arg === '--out') options.out = value();
    else if (arg === '--model') options.model = value();
    else if (arg === '--backend') options.backend = value();
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

const USAGE = `Usage: node scripts/review-evaluation.mjs [options]

  --case <id>     run only the case of that id
  --out <file>    write the record to that file (default: build/diagnostics/…)
  --model <model> the model the reviewers ask for
  --backend <name> the backend that answers (default: ${DEFAULT_BACKEND})
`;

/** The library of the package — the runner measures the built application. */
async function loadLibrary() {
  const entry = path.join(ROOT, 'dist', 'index.js');
  try {
    return await import(entry);
  } catch (error) {
    throw new Error(
      `the package is not built — run 'bun run build' first (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/**
 * The context of a case — the material the reviewers read.
 *
 * The change is local and has no page: the reviewers get its diff, which is
 * exactly what the corpus holds. The repository is the one of the project,
 * but nothing of it is read: the corpus cases are synthetic, and a case that
 * would need the files of the checkout would measure the checkout and not the
 * prompt.
 */
function contextOf(kase) {
  return {
    repoRoot: ROOT,
    repository: 'gazon1/10x-chat',
    baseRef: 'main',
    baseSha: '0'.repeat(40),
    headRef: `evaluation/${kase.id}`,
    headSha: '1'.repeat(40),
    changedFiles: [...kase.changedFiles],
    trackedFiles: [],
    deletedFiles: [],
    secretFiles: [],
    diff: kase.diff,
    diffTruncated: false,
    local: true,
  };
}

/**
 * The catalog of a case — the packaged prompts and a profile of the roles the
 * case expects.
 *
 * The profile runs the roles of the expectations of the case and nothing
 * else: the verification reads the files of the checkout, and the corpus cases
 * are not files of it. The assessment is advisory and is measured by another
 * part of the corpus.
 */
function catalogOf(library, roles) {
  const packaged = library.builtinReviewCatalog();
  const profile = {
    id: EVALUATION_PROFILE,
    version: 1,
    summary: 'the evaluation profile — the roles of the case, and nothing else',
    coverage: {
      roles,
      verification: false,
      assessment: false,
      settleEveryFinding: false,
      requiresIssue: false,
    },
    prompts: Object.fromEntries(roles.map((role) => [role, role])),
    source: 'evaluation/corpus.json',
    layer: 'project',
    builtin: false,
  };
  return {
    profiles: { ...packaged.profiles, [EVALUATION_PROFILE]: profile },
    prompts: packaged.prompts,
  };
}

/**
 * The roles a review of the case runs.
 *
 * They are the roles of the expectations of the case — unless the case names
 * them. A case without an expectation names them: the roles are the ones that
 * could report a defect, and a review that runs nobody measures nothing.
 */
function rolesOf(kase) {
  return kase.roles ?? [...new Set(kase.expectedFindings.map((expectation) => expectation.role))];
}

/**
 * The findings of a run, as the comparison reads them.
 *
 * The finding says where the problem is — a file or a line — and how it is
 * fixed: the two parts the actionability measures. The rule belongs to the
 * library, so the measurement of the runner and the measurement of the tests
 * are the same one.
 */
function observedOf(library, run) {
  return run.findings.map((finding) => library.observedFindingOf(finding));
}

/** The record of one case. */
function recordOf(kase, comparison, observed, run) {
  return {
    caseId: kase.id,
    kind: kase.kind,
    title: kase.title,
    roles: rolesOf(kase),
    expected: kase.expectedFindings.map((expectation) => ({
      id: expectation.id,
      role: expectation.role,
      title: expectation.title,
      rootCause: expectation.rootCause ?? null,
      matched:
        comparison.matched.find((entry) => entry.expectation.id === expectation.id)?.observations ??
        [],
    })),
    metrics: {
      recall: comparison.recall,
      precision: comparison.precision,
      duplicates: comparison.duplicates,
      actionability: comparison.actionability ?? null,
    },
    missed: comparison.missed.map((expectation) => expectation.id),
    falsePositives: comparison.falsePositives.map((entry) => ({
      id: entry.trap.id,
      why: entry.trap.why,
      observations: entry.observations,
    })),
    unexpected: comparison.unexpected.map((finding) => finding.title),
    observed: observed.map((finding) => ({ title: finding.title, roles: finding.roles })),
    steps: run.steps.map((step) => ({ id: step.id, status: step.status, detail: step.detail })),
  };
}

/** Run one case and compare what came back with what was expected. */
async function runCase(library, backend, kase, options) {
  const roles = rolesOf(kase);
  const runId = `evaluation-${Date.now()}-${kase.id}`;
  const runDir = path.join(ROOT, 'build', 'diagnostics', 'review-evaluation', runId);
  await mkdir(runDir, { recursive: true });
  const run = await library.runReviewPipeline({
    backend,
    target: { cwd: ROOT, local: true },
    collect: async () => contextOf(kase),
    catalog: catalogOf(library, roles),
    profile: EVALUATION_PROFILE,
    model: options.model,
    runId,
    runDir,
    backendLabel: backend.name,
    provider: 'chatgpt',
  });
  const observed = observedOf(library, run);
  const comparison = library.compareEvaluationCase(kase, observed);
  return {
    record: recordOf(kase, comparison, observed, run),
    run,
  };
}

/** The one line of a case in the report of the run. */
function lineOf(record) {
  const found = record.expected.filter((expectation) => expectation.matched.length > 0).length;
  return [
    record.caseId.padEnd(28),
    `${found}/${record.expected.length} found`,
    `recall: ${record.metrics.recall}  precision: ${record.metrics.precision}  duplicates: ${record.metrics.duplicates}  actionability: ${record.metrics.actionability ?? 'not measured'}`,
    record.missed.length > 0 ? `missed: ${record.missed.join(', ')}` : '',
    record.falsePositives.length > 0
      ? `false positives: ${record.falsePositives.map((entry) => entry.id).join(', ')}`
      : '',
    record.unexpected.length > 0 ? `unexpected: ${record.unexpected.length}` : '',
  ]
    .filter(Boolean)
    .join('  ');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  const library = await loadLibrary();
  const corpus = library.parseEvaluationCorpus(await readFile(CORPUS_FILE, 'utf8'));
  const cases = options.case
    ? corpus.cases.filter((kase) => kase.id === options.case)
    : corpus.cases;
  if (cases.length === 0) {
    throw new Error(`the corpus holds no case of the id "${options.case}"`);
  }
  const backend = library.getBackend(options.backend);
  if (backend.testDouble) {
    throw new Error(
      `the backend "${backend.name}" is a test double — an answer that is canned cannot measure a prompt`,
    );
  }

  const records = [];
  const definitions = new Map();
  let model = options.model;
  for (const kase of cases) {
    process.stdout.write(`\n── ${kase.id} (${kase.kind})\n`);
    try {
      const { record, run } = await runCase(library, backend, kase, options);
      records.push(record);
      definitions.set(kase.id, run.definition);
      model = run.backend?.model ?? model;
      process.stdout.write(`${lineOf(record)}\n`);
    } catch (error) {
      process.stdout.write(
        `the case failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      records.push({
        caseId: kase.id,
        kind: kase.kind,
        title: kase.title,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const out =
    options.out ??
    path.join(
      ROOT,
      'build',
      'diagnostics',
      `review-evaluation-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
    );
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(
    out,
    `${JSON.stringify(
      {
        recordedAt: new Date().toISOString(),
        corpusVersion: corpus.version,
        backend: { name: backend.name, provider: 'chatgpt' },
        model: model ?? 'the default of the backend',
        schemaHashes: {
          reviewer: library.schemaHashOf('reviewer'),
          verification: library.schemaHashOf('verification'),
          assessment: library.schemaHashOf('assessment'),
        },
        promptDefinitions: Object.fromEntries(definitions),
        cases: records,
      },
      null,
      2,
    )}\n`,
  );
  process.stdout.write(`\nthe record of the run: ${out}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
