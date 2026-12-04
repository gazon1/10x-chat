import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AssessmentOutputSchema,
  PlanItemSchema,
  ReviewerOutputSchema,
  StrictDecisionSchema,
  StrictFindingSchema,
  StrictVerdictSchema,
  toJsonSchema,
  VerificationOutputSchema,
} from '../src/pipeline/contracts/index.js';
import { composeStagePrompt } from '../src/pipeline/prompts.js';
import {
  ASSESSMENT_OUTPUT_SCHEMA,
  isStructuredStage,
  REVIEWER_OUTPUT_SCHEMA,
  resetSchemaPathCache,
  schemaHashOf,
  schemaPathFor,
  VERIFICATION_OUTPUT_SCHEMA,
} from '../src/pipeline/schemas.js';

let home: string;
const originalHome = process.env.TEN_X_CHAT_HOME;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), '10x-chat-schemas-'));
  process.env.TEN_X_CHAT_HOME = home;
  resetSchemaPathCache();
});

afterEach(async () => {
  if (originalHome === undefined) delete process.env.TEN_X_CHAT_HOME;
  else process.env.TEN_X_CHAT_HOME = originalHome;
  resetSchemaPathCache();
  await rm(home, { recursive: true, force: true });
});

describe('the stage schemas of the review', () => {
  it('writes a readable JSON schema of the stage at a stable path', async () => {
    const file = await schemaPathFor('reviewer');
    expect(file).toBe(
      path.join(
        home,
        'review-schemas',
        `reviewer-${schemaHashOf('reviewer').slice(0, 16)}.schema.json`,
      ),
    );
    const written = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    expect(written).toEqual(JSON.parse(JSON.stringify(REVIEWER_OUTPUT_SCHEMA)));
    expect(written.required).toEqual(['findings', 'decisions']);
  });

  it('keeps the same path for a stage and leaves no temporary file behind', async () => {
    const file = await schemaPathFor('verification');
    resetSchemaPathCache();
    expect(await schemaPathFor('verification')).toBe(file);
    const entries = await readdir(path.join(home, 'review-schemas'));
    expect(entries).toEqual([
      `verification-${schemaHashOf('verification').slice(0, 16)}.schema.json`,
    ]);
  });

  it('writes the schema of every stage under the app dir', async () => {
    const reviewer = await schemaPathFor('reviewer');
    const verification = await schemaPathFor('verification');
    const assessment = await schemaPathFor('assessment');
    expect(new Set([reviewer, verification, assessment]).size).toBe(3);
    expect(JSON.parse(await readFile(assessment, 'utf8')) as unknown).toEqual(
      JSON.parse(JSON.stringify(ASSESSMENT_OUTPUT_SCHEMA)),
    );
    expect(JSON.parse(await readFile(verification, 'utf8')) as unknown).toEqual(
      JSON.parse(JSON.stringify(VERIFICATION_OUTPUT_SCHEMA)),
    );
  });

  it('gives every stage its own schema, never the schema of another one', async () => {
    // The file of a stage holds the schema of that stage: a reviewer that
    // answered against the schema of the verification would be judged against
    // a contract it was never asked for.
    const reviewer = await schemaPathFor('reviewer');
    const verification = await schemaPathFor('verification');
    const assessment = await schemaPathFor('assessment');
    expect(JSON.parse(await readFile(reviewer, 'utf8')) as unknown).toEqual(
      JSON.parse(JSON.stringify(REVIEWER_OUTPUT_SCHEMA)),
    );
    expect(JSON.parse(await readFile(verification, 'utf8')) as unknown).toEqual(
      JSON.parse(JSON.stringify(VERIFICATION_OUTPUT_SCHEMA)),
    );
    expect(JSON.parse(await readFile(assessment, 'utf8')) as unknown).toEqual(
      JSON.parse(JSON.stringify(ASSESSMENT_OUTPUT_SCHEMA)),
    );
    expect(new Set([reviewer, verification, assessment]).size).toBe(3);
  });

  it('names the file of a stage after the identity of its schema', async () => {
    // The identity of a schema is the hash of its content: two versions of
    // the application on one machine write their own file and never read the
    // schema of the other one.
    const reviewer = await schemaPathFor('reviewer');
    expect(path.basename(reviewer)).toContain(schemaHashOf('reviewer').slice(0, 16));
    expect(reviewer).not.toBe(await schemaPathFor('verification'));
  });

  it('leaves the schema complete when two processes write it at the same time', async () => {
    const [first, second] = await Promise.all([
      schemaPathFor('reviewer'),
      (async () => {
        resetSchemaPathCache();
        return schemaPathFor('reviewer');
      })(),
    ]);
    expect(first).toBe(second);
    const written = await readFile(first, 'utf8');
    // A truncated file would not parse: the atomic write never leaves one.
    expect(() => JSON.parse(written)).not.toThrow();
    const entries = await readdir(path.join(home, 'review-schemas'));
    expect(entries).toEqual([`reviewer-${schemaHashOf('reviewer').slice(0, 16)}.schema.json`]);
  });

  it('keeps the schema and its directory private to the owner', async () => {
    // The schemas of the run live in the app dir of the owner, like the record
    // of the run: the file is not readable by the others of the machine.
    if (process.platform === 'win32') return;
    const file = await schemaPathFor('reviewer');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  });

  it('narrows the mode of a schema that was written before', async () => {
    // A directory of an older version may be readable by the others: the
    // write of the schema brings it back to the mode of the owner.
    if (process.platform === 'win32') return;
    const dir = path.join(home, 'review-schemas');
    await mkdir(dir, { recursive: true });
    await chmod(dir, 0o755);
    const file = await schemaPathFor('reviewer');
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });
});

describe('the agreement of the contract with the schema', () => {
  it('writes the schema of the parser, and never a second copy of it', async () => {
    // The schema the CLI validates the answer against and the schema the
    // parser validates it against are one definition: the JSON Schema of the
    // request is the one the contract emits, so the two cannot drift apart.
    const pairs = [
      ['reviewer', toJsonSchema(ReviewerOutputSchema), REVIEWER_OUTPUT_SCHEMA],
      ['verification', toJsonSchema(VerificationOutputSchema), VERIFICATION_OUTPUT_SCHEMA],
      ['assessment', toJsonSchema(AssessmentOutputSchema), ASSESSMENT_OUTPUT_SCHEMA],
    ] as const;
    for (const [stage, emitted, written] of pairs) {
      expect(JSON.stringify(written), stage).toBe(JSON.stringify(emitted));
      const file = await schemaPathFor(stage);
      expect(JSON.parse(await readFile(file, 'utf8')), stage).toEqual(emitted);
    }
  });

  it('leaves the entries of the plan open in the request', () => {
    // The parser keeps the plan items it can read and drops only the broken
    // ones. That is only reachable if the request schema lets a partly
    // readable answer through: a request schema that constrained every entry
    // to a whole PlanItemSchema would let the upstream validator reject the
    // answer before the parser ever saw it, and the partial reading would be
    // dead code.
    const request = toJsonSchema(AssessmentOutputSchema);
    const recommendations = request.properties.recommendations as {
      items: Record<string, unknown>;
    };
    const rejected = request.properties.rejected as { items: Record<string, unknown> };
    expect(recommendations.items).toEqual({});
    expect(rejected.items).toEqual({});
    // The shell itself is still closed and still requires both lists.
    expect(request.additionalProperties).toBe(false);
    expect(request.required).toEqual(['recommendations', 'rejected']);
  });

  it('refuses an answer the schema of the request refuses', () => {
    // The parser validates the answer with the schema of the request: a key
    // the request forbids, a list the request requires and a shape the
    // request names are refused on both sides, by one definition.
    const cases: unknown[] = [
      { recommendations: [] },
      { recommendations: [], rejected: 'none' },
      { recommendations: [], rejected: [], plan: 'unknown' },
      { recommendations: {}, rejected: [] },
      [],
      'an answer of prose',
    ];
    for (const value of cases) {
      expect(AssessmentOutputSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
    // And the answer is accepted once its two lists are there, whatever they
    // carry: the shape of the answer is not the shape of its entries.
    expect(AssessmentOutputSchema.safeParse({ recommendations: [], rejected: [] }).success).toBe(
      true,
    );
    expect(AssessmentOutputSchema.safeParse({ recommendations: [{}], rejected: [1] }).success).toBe(
      true,
    );
  });

  it('accepts a plan item the schema promises and refuses the ones it forbids', () => {
    // The conditional field of the contract is structural: the work that
    // adopts an existing solution must name it, and no other kind may.
    const item = {
      id: 'guard-the-empty-input',
      title: 'Guard the empty input',
      rationale: 'why',
      evidence: ['src/app.ts'],
      benefit: 'the benefit',
      scope: 'the scope',
      priority: 'REQUIRED',
      kind: 'fix',
      findingIds: [],
      separateWork: true,
      acceptanceCriteria: ['the guard is in place'],
      nonGoals: [],
    };
    expect(
      AssessmentOutputSchema.safeParse({ recommendations: [item], rejected: [] }).success,
    ).toBe(true);
    for (const broken of [
      { ...item, id: 'Guard the empty input' },
      { ...item, id: 'guard the empty input' },
      { ...item, kind: 'reuse' },
      { ...item, findingIds: undefined },
      { ...item, acceptanceCriteria: [] },
      { ...item, extra: true },
    ]) {
      expect(PlanItemSchema.safeParse(broken).success, JSON.stringify(broken)).toBe(false);
    }
  });
});

describe('the names of the stages', () => {
  it('knows the stages the application owns and refuses the others', () => {
    // The kinds of the stages are closed and owned by the application: a name
    // of another version is refused instead of being resolved into a schema
    // that was never asked for.
    expect(isStructuredStage('reviewer')).toBe(true);
    expect(isStructuredStage('verification')).toBe(true);
    expect(isStructuredStage('assessment')).toBe(true);
    expect(isStructuredStage('normalize')).toBe(false);
    expect(isStructuredStage('')).toBe(false);
    expect(isStructuredStage(undefined)).toBe(false);
    expect(isStructuredStage(42)).toBe(false);
  });
});

describe('the texts of the stage schemas', () => {
  it('asks for a text that is not only whitespace', () => {
    // `minLength: 1` accepts a single space, and the parser of the pipeline
    // refuses it: the schema asked the model for a value that its own parser
    // then rejected. The pattern closes that gap before the answer is sent.
    //
    // The shape of an entry lives in the strict schema of the entry, not in
    // the shell of the request: the request leaves its entries open so that a
    // malformed entry costs that entry and not the whole answer, and the
    // parser judges each one with the strict schema below.
    const finding = toJsonSchema(StrictFindingSchema) as {
      properties: Record<string, { pattern?: string }>;
    };
    expect(finding.properties.title?.pattern).toBe('\\S');
    expect(finding.properties.problem?.pattern).toBe('\\S');
    expect(finding.properties.impact?.pattern).toBe('\\S');

    const decision = toJsonSchema(StrictDecisionSchema) as {
      properties: Record<string, { pattern?: string }>;
    };
    for (const field of ['decision', 'previous', 'rationale', 'consequence', 'risk']) {
      expect(decision.properties[field]?.pattern, field).toBe('\\S');
    }

    const verdict = toJsonSchema(StrictVerdictSchema) as {
      properties: Record<string, { pattern?: string }>;
    };
    expect(verdict.properties.id?.pattern).toBe('\\S');
    // The evidence of a verdict is a text the parser reads: it is required,
    // and a text of spaces is no evidence at all.
    expect(verdict.properties.evidence?.pattern).toBe('\\S');
  });

  it('leaves the entries of every answer open in the request', () => {
    // The entries are judged one by one by the parser, and that is only
    // reachable if the request lets a partly readable answer through: a
    // request that bound its entries to the whole strict schema would let the
    // upstream validator reject the answer for one malformed entry, and the
    // remaining entries would be lost before the parser saw them.
    for (const [stage, schema, key] of [
      ['reviewer', REVIEWER_OUTPUT_SCHEMA, 'findings'],
      ['reviewer', REVIEWER_OUTPUT_SCHEMA, 'decisions'],
      ['verification', VERIFICATION_OUTPUT_SCHEMA, 'verdicts'],
    ] as const) {
      const request = schema.properties[key] as { items: Record<string, unknown> };
      expect(request.items, `${stage}.${key}`).toEqual({});
      expect(schema.additionalProperties, stage).toBe(false);
    }
  });

  it('keeps one entry the parser reads and the prompt asks for', () => {
    // The shape of an entry is stated to the model by the prompt and judged by
    // the parser — one definition of it, emitted from the strict schema. The
    // prompt of a reviewer states it, because the request cannot.
    const prompt = composeStagePrompt('correctness', {
      instructions: 'The configured instructions.',
      context: [],
    });
    expect(prompt).toContain(JSON.stringify(toJsonSchema(StrictFindingSchema)));
    expect(prompt).toContain(JSON.stringify(toJsonSchema(StrictDecisionSchema)));
    const verification = composeStagePrompt('verification', { context: [] });
    expect(verification).toContain(JSON.stringify(toJsonSchema(StrictVerdictSchema)));
  });

  it('writes the schema of every stage to its file', async () => {
    // The file a request names carries the schema the contract emits: the
    // entries of the plan are open there, and the shell is closed.
    const file = await schemaPathFor('assessment');
    const written = JSON.parse(await readFile(file, 'utf8')) as {
      additionalProperties: boolean;
      required: string[];
      properties: Record<string, { items: Record<string, unknown> }>;
    };
    expect(written.additionalProperties).toBe(false);
    expect(written.required).toEqual(['recommendations', 'rejected']);
    expect(written.properties.recommendations.items).toEqual({});
  });
});
