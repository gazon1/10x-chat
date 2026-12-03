import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AssessmentAnswerShellSchema,
  AssessmentOutputSchema,
  ReviewerOutputSchema,
  toJsonSchema,
  VerificationOutputSchema,
} from '../src/pipeline/contracts.js';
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

  it('judges the shell of the answer by the contract of the request', () => {
    // The parser must not be more forgiving than the schema the model was
    // asked for: the shell it validates and the top level of the request are
    // the same shape, down to the keys they require and the keys they refuse.
    const request = toJsonSchema(AssessmentOutputSchema);
    const shell = toJsonSchema(AssessmentAnswerShellSchema);
    expect(shell.type).toBe(request.type);
    expect(shell.additionalProperties).toBe(request.additionalProperties);
    expect(shell.required).toEqual(request.required);
    expect(Object.keys(shell.properties)).toEqual(Object.keys(request.properties));
  });

  it('refuses an answer the schema of the request refuses', () => {
    // One rule for the answer and for its shell: a key the request forbids, a
    // list the request requires and a shape the request names.
    const cases: unknown[] = [
      { recommendations: [] },
      { recommendations: [], rejected: 'none' },
      { recommendations: [], rejected: [], plan: 'unknown' },
      { recommendations: {}, rejected: [] },
      [],
      'an answer of prose',
    ];
    for (const value of cases) {
      expect(AssessmentAnswerShellSchema.safeParse(value).success, JSON.stringify(value)).toBe(
        false,
      );
    }
    // And the shell alone accepts the answer once its entries are there: the
    // shape of the answer is not the shape of its entries.
    expect(
      AssessmentAnswerShellSchema.safeParse({ recommendations: [], rejected: [] }).success,
    ).toBe(true);
    expect(
      AssessmentAnswerShellSchema.safeParse({ recommendations: [{}], rejected: [1] }).success,
    ).toBe(true);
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
      expect(
        AssessmentOutputSchema.safeParse({ recommendations: [broken], rejected: [] }).success,
        JSON.stringify(broken),
      ).toBe(false);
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
    const reviewer = REVIEWER_OUTPUT_SCHEMA.properties.findings as {
      items: { properties: Record<string, { pattern?: string }> };
    };
    expect(reviewer.items.properties.title?.pattern).toBe('\\S');
    expect(reviewer.items.properties.problem?.pattern).toBe('\\S');
    expect(reviewer.items.properties.impact?.pattern).toBe('\\S');

    const decisions = REVIEWER_OUTPUT_SCHEMA.properties.decisions as {
      items: { properties: Record<string, { pattern?: string }> };
    };
    for (const field of ['decision', 'previous', 'rationale', 'consequence', 'risk']) {
      expect(decisions.items.properties[field]?.pattern, field).toBe('\\S');
    }

    const verdicts = VERIFICATION_OUTPUT_SCHEMA.properties.verdicts as {
      items: { properties: Record<string, { pattern?: string }> };
    };
    expect(verdicts.items.properties.id?.pattern).toBe('\\S');
    // The evidence of a verdict is a text the parser reads: it is required,
    // and a text of spaces is no evidence at all.
    expect(verdicts.items.properties.evidence?.pattern).toBe('\\S');

    // The kind of the work is the discriminator of the item: the schema is a
    // union of one branch per kind, and every branch carries the fields the
    // contract requires.
    const recommendations = ASSESSMENT_OUTPUT_SCHEMA.properties.recommendations as {
      items: {
        oneOf: Array<{
          required: string[];
          properties: Record<
            string,
            { pattern?: string; minItems?: number; items?: { pattern?: string }; const?: string }
          >;
        }>;
      };
    };
    expect(recommendations.items.oneOf.length).toBeGreaterThan(1);
    for (const branch of recommendations.items.oneOf) {
      expect(branch.required).toEqual(
        expect.arrayContaining(['id', 'kind', 'findingIds', 'acceptanceCriteria', 'nonGoals']),
      );
      for (const field of ['title', 'rationale', 'benefit', 'scope']) {
        expect(branch.properties[field]?.pattern, field).toBe('\\S');
      }
      // The evidence of a recommendation is a list of texts: every one of them
      // is a text the parser reads, and a list of spaces is no evidence at all.
      expect(branch.properties.evidence?.items?.pattern).toBe('\\S');
      expect(branch.properties.acceptanceCriteria?.minItems).toBe(1);
      expect(branch.properties.acceptanceCriteria?.items?.pattern).toBe('\\S');
      expect(branch.properties.nonGoals?.items?.pattern).toBe('\\S');
    }
    // The adoption of an existing solution names it: that branch requires it.
    const reuse = recommendations.items.oneOf.find(
      (branch) => branch.properties.kind?.const === 'reuse',
    );
    expect(reuse?.required).toContain('existingSolution');
  });

  it('writes the pattern of the texts into the file of the schema', async () => {
    const file = await schemaPathFor('assessment');
    const written = JSON.parse(await readFile(file, 'utf8')) as {
      properties: {
        recommendations: {
          items: {
            oneOf: Array<{ properties: { evidence: { items: { pattern?: string } } } }>;
          };
        };
      };
    };
    for (const branch of written.properties.recommendations.items.oneOf) {
      expect(branch.properties.evidence.items.pattern).toBe('\\S');
    }
  });
});
