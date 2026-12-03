/**
 * The JSON Schemas of the structured stages of a review.
 *
 * The schemas are passed to `chatgpt-use --output-schema`, so the CLI
 * validates the answer of the model before 10x-chat sees it. They are not
 * written here: they are the same contract the parser of the pipeline validates
 * against (`contracts.ts`), emitted as JSON Schema. One definition of the
 * answer serves the request, the parser and the types, so the three cannot
 * disagree about what an answer is.
 */

import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getAppDir } from '../paths.js';
import {
  AssessmentOutputSchema,
  ReviewerOutputSchema,
  toJsonSchema,
  VerificationOutputSchema,
} from './contracts/index.js';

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

/** The schema of a reviewer answer — the findings and the decisions. */
export const REVIEWER_OUTPUT_SCHEMA = toJsonSchema(ReviewerOutputSchema);

/** The schema of a verification answer — the verdict of every finding. */
export const VERIFICATION_OUTPUT_SCHEMA = toJsonSchema(VerificationOutputSchema);

/** The schema of the advisory assessment — the remediation plan. */
export const ASSESSMENT_OUTPUT_SCHEMA = toJsonSchema(AssessmentOutputSchema);

const SCHEMAS: Record<StructuredStage, Record<string, unknown>> = {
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
