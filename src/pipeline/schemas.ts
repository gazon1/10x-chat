/**
 * JSON Schemas for structured review stage outputs.
 *
 * These schemas are passed to `chatgpt-use --output-schema` so the upstream
 * CLI validates the model output before 10x-chat sees it. 10x-chat still
 * validates the decoded envelope and critical invariants at its trust
 * boundary; it does not scrape JSON from free-form text for these stages.
 */

import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getAppDir } from '../paths.js';

export type StructuredStage = 'reviewer' | 'verification' | 'assessment';

/**
 * Whether a name is one of the stages the application owns.
 *
 * A record that was written by another version of the application — or that was
 * edited — may name a stage that does not exist. The kinds of the stages are
 * closed and owned by the application, so such a name is refused instead of
 * being resolved into a schema that was never asked for.
 */
export function isStructuredStage(stage: unknown): stage is StructuredStage {
  return stage === 'reviewer' || stage === 'verification' || stage === 'assessment';
}

/**
 * The pattern of a text that is not only whitespace.
 *
 * The parsers of the pipeline read a text with its ends trimmed: a value of
 * spaces is no text at all. `minLength: 1` does not say that — a single space
 * is a string of one character — so the schema asked the model for a value
 * that its own parser then refused. The pattern closes that gap upstream: the
 * CLI rejects the answer before it reaches the parser.
 */
const NON_EMPTY = '\\S';

/** Finding schema shared by reviewer roles. */
const FINDING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'severity', 'category', 'problem', 'impact'],
  properties: {
    title: { type: 'string', minLength: 1, pattern: NON_EMPTY },
    severity: { type: 'string', enum: ['BLOCKING', 'MAJOR', 'MINOR', 'INFO'] },
    category: {
      type: 'string',
      enum: [
        'correctness',
        'security',
        'architecture',
        'maintainability',
        'tests',
        'compatibility',
        'scope',
        'other',
      ],
    },
    file: { type: 'string' },
    line: { type: 'integer', minimum: 1 },
    endLine: { type: 'integer', minimum: 1 },
    problem: { type: 'string', minLength: 1, pattern: NON_EMPTY },
    impact: { type: 'string', minLength: 1, pattern: NON_EMPTY },
    evidence: { type: 'array', items: { type: 'string' } },
    fix: { type: 'string' },
  },
} as const;

const DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decision', 'kind', 'previous', 'rationale', 'consequence', 'risk', 'needsHuman'],
  properties: {
    decision: { type: 'string', minLength: 1, pattern: NON_EMPTY },
    kind: { type: 'string', enum: ['behavior_change', 'intended', 'implicit', 'assumption'] },
    previous: { type: 'string', minLength: 1, pattern: NON_EMPTY },
    rationale: { type: 'string', minLength: 1, pattern: NON_EMPTY },
    consequence: { type: 'string', minLength: 1, pattern: NON_EMPTY },
    risk: { type: 'string', minLength: 1, pattern: NON_EMPTY },
    needsHuman: { type: 'boolean' },
  },
} as const;

export const REVIEWER_OUTPUT_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['findings', 'decisions'],
  properties: {
    findings: { type: 'array', items: FINDING_SCHEMA },
    decisions: { type: 'array', items: DECISION_SCHEMA },
  },
} as const;

export const VERIFICATION_OUTPUT_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'verdict', 'evidence'],
        properties: {
          id: { type: 'string', minLength: 1, pattern: NON_EMPTY },
          verdict: { type: 'string', enum: ['confirmed', 'rejected', 'unverified'] },
          // The evidence is required, and the parser of the pipeline reads a
          // text with its ends trimmed: an evidence of spaces is no evidence
          // at all. The pattern says that upstream.
          evidence: { type: 'string', minLength: 1, pattern: NON_EMPTY },
          note: { type: 'string' },
        },
      },
    },
  },
} as const;

export const ASSESSMENT_OUTPUT_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['recommendations'],
  properties: {
    recommendations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'title',
          'rationale',
          'evidence',
          'benefit',
          'scope',
          'priority',
          'separateWork',
        ],
        properties: {
          // The stable machine id of the item — the key the dependencies name.
          // It is not required by the schema: an answer that leaves it out is
          // read, and the items without an id are named and dropped.
          id: { type: 'string', minLength: 1, pattern: NON_EMPTY },
          title: { type: 'string', minLength: 1, pattern: NON_EMPTY },
          rationale: { type: 'string', minLength: 1, pattern: NON_EMPTY },
          evidence: { type: 'array', items: { type: 'string', pattern: NON_EMPTY }, minItems: 1 },
          benefit: { type: 'string', minLength: 1, pattern: NON_EMPTY },
          scope: { type: 'string', minLength: 1, pattern: NON_EMPTY },
          // `REQUIRED` is the fix of a confirmed finding — the work the
          // change cannot ship without. `RECOMMENDED` and `OPTIONAL` are
          // improvements nobody is blocked by.
          priority: { type: 'string', enum: ['REQUIRED', 'RECOMMENDED', 'OPTIONAL'] },
          existingSolution: { type: 'string' },
          separateWork: { type: 'boolean' },
          // The kind of the work: a fix, a refactoring, the adoption of an
          // existing solution, a test or a documentation. The field is
          // optional — an answer that carries the older shape is still read.
          kind: { type: 'string', enum: ['fix', 'refactor', 'reuse', 'test', 'docs'] },
          // The ids of the findings the item fixes — the explicit link that
          // grounds the required work. A required item names at least one
          // confirmed finding here.
          findingIds: { type: 'array', items: { type: 'string', pattern: NON_EMPTY } },
          order: { type: 'integer', minimum: 1 },
          // The ids of the plan items that come before this one — the ids,
          // not the titles: the title is a text and two items may carry the
          // same one.
          dependsOn: { type: 'array', items: { type: 'string', pattern: NON_EMPTY } },
          acceptanceCriteria: { type: 'array', items: { type: 'string', pattern: NON_EMPTY } },
          nonGoals: { type: 'array', items: { type: 'string', pattern: NON_EMPTY } },
        },
      },
    },
    // The ideas that were considered and left out, with the reason.
    rejected: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'reason'],
        properties: {
          title: { type: 'string', minLength: 1, pattern: NON_EMPTY },
          reason: { type: 'string', minLength: 1, pattern: NON_EMPTY },
        },
      },
    },
  },
} as const;

const SCHEMAS: Record<StructuredStage, unknown> = {
  reviewer: REVIEWER_OUTPUT_SCHEMA,
  verification: VERIFICATION_OUTPUT_SCHEMA,
  assessment: ASSESSMENT_OUTPUT_SCHEMA,
};

const schemaPaths = new Map<string, string>();

/** Directory that holds generated stage schemas. Stable across processes so
 *  resume/cancel can re-supply the same --output-schema path after restart. */
function schemaDir(): string {
  return path.join(getAppDir(), 'review-schemas');
}

/**
 * Write a stage schema to a stable file and return its absolute path.
 *
 * The path is deterministic (per stage, under the app dir) so a resumed
 * process can re-supply the same --output-schema. Cached per process to avoid
 * redundant writes; the file is always (re)written on cache miss so a stale
 * file from an older version is replaced.
 *
 * The write is atomic: the schema is written to a unique temporary name in
 * the same directory and renamed over the target. Two processes that write the
 * same schema — two reviews of one machine — never leave a half-written file
 * behind, and the CLI that reads the file always reads a complete schema.
 */
export async function schemaPathFor(stage: StructuredStage): Promise<string> {
  const cached = schemaPaths.get(stage);
  if (cached) return cached;
  const dir = schemaDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // The mode of a directory is set at its creation and masked by the umask of
  // the shell, and it is not changed at all when the directory already exists:
  // the schemas of the run live in a directory of the owner alone, like the
  // record of the run and the store of the requirements.
  if (process.platform !== 'win32') await chmod(dir, 0o700);
  // The name of the file carries the identity of the schema: two versions of
  // the application on one machine write their own file and never read the
  // schema of the other one, while the record of a run keeps the identity of
  // the schema its request was made with.
  const file = path.join(dir, `${stage}-${schemaHashOf(stage).slice(0, 16)}.schema.json`);
  const temp = path.join(dir, `.${stage}.schema.json.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(SCHEMAS[stage]), { encoding: 'utf-8', mode: 0o600 });
    // The mode of the file can be narrowed by the umask of the shell.
    if (process.platform !== 'win32') await chmod(temp, 0o600);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  schemaPaths.set(stage, file);
  return file;
}

/** @internal test helper */
export function resetSchemaPathCache(): void {
  schemaPaths.clear();
}

/**
 * The identity of a schema — the hash of its content.
 *
 * A run records the identity of the schema of every request it made: a
 * recovery after an upgrade of the application must not continue a request
 * with a schema that is not the one the request was made with.
 */
export function schemaHashOf(stage: StructuredStage): string {
  return createHash('sha256').update(JSON.stringify(SCHEMAS[stage])).digest('hex');
}
