/**
 * JSON Schemas for structured review stage outputs.
 *
 * These schemas are passed to `chatgpt-use --output-schema` so the upstream
 * CLI validates the model output before 10x-chat sees it. 10x-chat still
 * validates the decoded envelope and critical invariants at its trust
 * boundary; it does not scrape JSON from free-form text for these stages.
 */

import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type StructuredStage = 'reviewer' | 'verification' | 'assessment';

/** Finding schema shared by reviewer roles. */
const FINDING_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'severity', 'category', 'problem', 'impact'],
  properties: {
    title: { type: 'string', minLength: 1 },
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
    problem: { type: 'string', minLength: 1 },
    impact: { type: 'string', minLength: 1 },
    evidence: { type: 'array', items: { type: 'string' } },
    fix: { type: 'string' },
  },
} as const;

const DECISION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decision', 'kind', 'previous', 'rationale', 'consequence', 'risk', 'needsHuman'],
  properties: {
    decision: { type: 'string', minLength: 1 },
    kind: { type: 'string', enum: ['behavior_change', 'intended', 'implicit', 'assumption'] },
    previous: { type: 'string', minLength: 1 },
    rationale: { type: 'string', minLength: 1 },
    consequence: { type: 'string', minLength: 1 },
    risk: { type: 'string', minLength: 1 },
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
          id: { type: 'string', minLength: 1 },
          verdict: { type: 'string', enum: ['confirmed', 'rejected', 'unverified'] },
          evidence: { type: 'string' },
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
        required: ['title', 'rationale', 'evidence', 'benefit', 'scope', 'priority', 'separateWork'],
        properties: {
          title: { type: 'string', minLength: 1 },
          rationale: { type: 'string', minLength: 1 },
          evidence: { type: 'array', items: { type: 'string' }, minItems: 1 },
          benefit: { type: 'string', minLength: 1 },
          scope: { type: 'string', minLength: 1 },
          priority: { type: 'string', enum: ['RECOMMENDED', 'OPTIONAL'] },
          existingSolution: { type: 'string' },
          separateWork: { type: 'boolean' },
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

/**
 * Write a stage schema to a temp file and return its absolute path.
 *
 * Paths are cached per process+stage so repeated requests do not spam temp
 * files. The file contains the canonical schema JSON; chatgpt-use reads it.
 */
export async function schemaPathFor(stage: StructuredStage): Promise<string> {
  const cached = schemaPaths.get(stage);
  if (cached) return cached;
  const dir = await mkdtemp(path.join(os.tmpdir(), '10x-chat-schemas-'));
  const file = path.join(dir, `${stage}.schema.json`);
  await writeFile(file, JSON.stringify(SCHEMAS[stage]), 'utf8');
  schemaPaths.set(stage, file);
  return file;
}

/** @internal test helper */
export function resetSchemaPathCache(): void {
  schemaPaths.clear();
}
