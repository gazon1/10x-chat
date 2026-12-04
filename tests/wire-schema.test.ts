import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AssessmentOutputSchema,
  ReviewerOutputSchema,
  StrictFindingSchema,
  toJsonSchema,
  VerificationOutputSchema,
} from '../src/pipeline/contracts/index.js';
import {
  parseAssessmentFromValue,
  parseReviewerFindingsFromValue,
  parseVerdictsFromValue,
} from '../src/pipeline/findings.js';

/**
 * The schema of the request, as the document that is written to
 * `--output-schema`.
 *
 * The pipeline keeps the entries of an answer it can read and drops the ones it
 * cannot — and that is only reachable through the real backend if the request
 * schema lets a partly readable answer through. A parser-level test proves the
 * parser; it proves nothing about the answer ever reaching it.
 *
 * These tests read the emitted JSON Schema and judge a document with it, and
 * then hand the same document to the parser. The reader below is a validator of
 * the keywords these schemas use — `type`, `properties`, `required`,
 * `additionalProperties`, `items`, `enum`, `minLength`, `pattern` and the two
 * bounds — and not the validator of the backend: they establish that the
 * contract this application emits admits a partly readable answer, not that
 * every JSON Schema implementation would read it the same way. A keyword the
 * reader does not know is an error, so it can never pass a schema it did not
 * understand.
 */

/**
 * A validator for the subset of JSON Schema the stage schemas are written in.
 *
 * It is not a general validator, and it should not become one: it reads the
 * keywords the emitted schemas use, and a keyword it does not know is an
 * error rather than a silent pass — a validator that ignored `items` would
 * "accept" every answer and prove nothing.
 */
type Schema = Record<string, unknown>;

const KNOWN = new Set([
  '$schema',
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'minLength',
  'exclusiveMinimum',
  'maximum',
  'pattern',
]);

function validate(schema: Schema, value: unknown, at = '(root)'): string[] {
  for (const keyword of Object.keys(schema)) {
    if (!KNOWN.has(keyword)) throw new Error(`the validator does not know "${keyword}" at ${at}`);
  }
  // The empty schema accepts every value — that is how an open entry is
  // written, and it is the case the whole test rests on.
  if (Object.keys(schema).length === 0) return [];
  const errors: string[] = [];

  if (schema.type !== undefined) {
    const ok =
      (schema.type === 'object' &&
        value !== null &&
        typeof value === 'object' &&
        !Array.isArray(value)) ||
      (schema.type === 'array' && Array.isArray(value)) ||
      (schema.type === 'string' && typeof value === 'string') ||
      (schema.type === 'number' && typeof value === 'number') ||
      (schema.type === 'boolean' && typeof value === 'boolean');
    if (!ok) return [`${at}: must be ${String(schema.type)}`];
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((option) => option === value)) {
    errors.push(`${at}: is not one of ${schema.enum.join('|')}`);
  }
  if (typeof schema.minLength === 'number' && typeof value === 'string') {
    if (value.length < schema.minLength) errors.push(`${at}: is shorter than ${schema.minLength}`);
  }
  if (typeof schema.exclusiveMinimum === 'number' && typeof value === 'number') {
    if (!(value > schema.exclusiveMinimum)) {
      errors.push(`${at}: is not greater than ${schema.exclusiveMinimum}`);
    }
  }
  if (typeof schema.maximum === 'number' && typeof value === 'number') {
    if (!(value <= schema.maximum)) errors.push(`${at}: is greater than ${schema.maximum}`);
  }
  if (typeof schema.pattern === 'string' && typeof value === 'string') {
    if (!new RegExp(schema.pattern, 'u').test(value))
      errors.push(`${at}: does not match the pattern`);
  }

  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((entry, index) => {
      errors.push(...validate(schema.items as Schema, entry, `${at}[${index}]`));
    });
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const key of (schema.required ?? []) as string[]) {
      if (!Object.hasOwn(record, key)) errors.push(`${at}: has no "${key}"`);
    }
    for (const [key, entry] of Object.entries(record)) {
      const property = properties[key];
      if (property !== undefined) {
        errors.push(...validate(property, entry, `${at}.${key}`));
        continue;
      }
      if (schema.additionalProperties === false) {
        errors.push(`${at}: carries a key it does not have: ${key}`);
      }
    }
  }

  return errors;
}

/** A finding the model wrote well. */
const GOOD_FINDING = {
  title: 'The retry drops the guard',
  severity: 'MAJOR',
  category: 'correctness',
  file: 'src/retry.ts',
  line: 41,
  problem: 'The retry runs the body without the guard.',
  impact: 'A failure is retried twice and the second run loses the state.',
  evidence: ['src/retry.ts:41'],
};

describe('the schema the backend validates', () => {
  it('accepts an answer one malformed entry does not destroy', () => {
    // The reviewer produced two findings and broke the third. The request
    // schema has to let that answer through — the backend validates the whole
    // document, and a schema that pins every entry rejects it whole, so the
    // findings the reviewer did produce never reach the parser.
    const answer = {
      findings: [GOOD_FINDING, { ...GOOD_FINDING, title: 'The second one' }, { title: 'broken' }],
      decisions: [],
    };
    const schema = toJsonSchema(ReviewerOutputSchema);
    expect(validate(schema, answer)).toEqual([]);
    // And the parser keeps what it can read, naming the entry it could not.
    const parsed = parseReviewerFindingsFromValue(answer, 'correctness');
    expect(parsed.findings).toHaveLength(2);
    expect(parsed.invalid).toHaveLength(1);
    expect(parsed.invalid[0]).toContain('findings[2]');
  });

  it('is the shape that a schema pinned to the whole entry would refuse', () => {
    // The guard of the test above: the same answer against a request whose
    // entries are bound to the whole strict schema. That is what the schema
    // looked like before, and it is why the partial reading never ran through
    // the real backend — one broken finding costs the whole answer.
    const pinned = z.strictObject({
      findings: z.array(StrictFindingSchema),
      decisions: z.array(z.unknown()),
    });
    const answer = {
      findings: [GOOD_FINDING, { title: 'broken' }],
      decisions: [],
    };
    const refused = validate(toJsonSchema(pinned), answer);
    expect(refused.length).toBeGreaterThan(0);
    expect(refused.join(' ')).toContain('findings[1]');
    // The schema of the request itself admits the same answer.
    expect(validate(toJsonSchema(ReviewerOutputSchema), answer)).toEqual([]);
  });

  it('emits the same schema for an open entry whatever the type of it', () => {
    // The shell says "the entries are open", and open is a JSON Schema with no
    // constraint on the entry. `z.unknown()` is what the contract uses now
    // because it keeps the inferred type honest; the document the backend
    // validates is the same one `z.any()` emitted, and this is the check of
    // that claim rather than a statement of it.
    const withAny = z.strictObject({
      recommendations: z.array(z.any()),
      rejected: z.array(z.any()),
    });
    expect(JSON.stringify(toJsonSchema(withAny))).toBe(
      JSON.stringify(toJsonSchema(AssessmentOutputSchema)),
    );
    const recommendations = toJsonSchema(AssessmentOutputSchema).properties as Record<
      string,
      { items: unknown }
    >;
    expect(recommendations.recommendations?.items).toEqual({});
  });

  it('still refuses an answer of another shape', () => {
    // The shell is closed: opening the entries must not open the answer. A
    // validator that accepts everything would make the test above vacuous, so
    // the shapes the schema forbids are checked against it.
    const schema = toJsonSchema(ReviewerOutputSchema);
    for (const broken of [
      { findings: [] },
      { decisions: [] },
      { findings: [], decisions: [], extra: 1 },
      { findings: {}, decisions: [] },
      [],
      'prose',
      { findings: [], decisions: [], $schema: 'x' },
    ]) {
      expect(validate(schema, broken).length, JSON.stringify(broken)).toBeGreaterThan(0);
    }
  });

  it('reads the entry strictly, and the request does not judge it', () => {
    // The entry schema is what the parser judges an entry with, and it is not
    // the schema of the request: a severity the entry schema refuses still
    // reaches the parser, which names the entry instead of losing the answer.
    const answer = {
      findings: [{ ...GOOD_FINDING, severity: 'blocking' }],
      decisions: [],
    };
    expect(validate(toJsonSchema(ReviewerOutputSchema), answer)).toEqual([]);
    expect(StrictFindingSchema.safeParse(answer.findings[0]).success).toBe(false);
    const parsed = parseReviewerFindingsFromValue(answer, 'correctness');
    expect(parsed.findings).toEqual([]);
    expect(parsed.invalid[0]).toContain('findings[0]');
  });

  it('lets a verifier settle the verdicts it could write', () => {
    // A verdict without evidence costs that verdict and not the confirmation
    // next to it — and only a schema that lets the answer through can show it.
    const answer = {
      verdicts: [
        { id: 'f-1', verdict: 'confirmed', evidence: 'the caller does not check' },
        { id: 'f-2', verdict: 'confirmed' },
      ],
    };
    expect(validate(toJsonSchema(VerificationOutputSchema), answer)).toEqual([]);
    const parsed = parseVerdictsFromValue(answer);
    expect(parsed.verdicts).toHaveLength(1);
    expect(parsed.verdicts[0]?.id).toBe('f-1');
    expect(parsed.invalid).toHaveLength(1);
    expect(parsed.invalid[0]).toContain('verdicts[1]');
    // The state of a verdict is still the words of the contract: the entry
    // schema refuses a word nobody knows, and the entry is named.
    const shouted = { verdicts: [{ id: 'f-1', verdict: 'Confirmed', evidence: 'x' }] };
    expect(validate(toJsonSchema(VerificationOutputSchema), shouted)).toEqual([]);
    expect(parseVerdictsFromValue(shouted).invalid[0]).toContain('verdicts[0]');
  });

  it('keeps the plan it can read out of an answer it cannot read whole', () => {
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
    const answer = {
      recommendations: [item, { id: 'broken' }],
      rejected: [{ title: 'no', reason: 'why' }],
    };
    expect(validate(toJsonSchema(AssessmentOutputSchema), answer)).toEqual([]);
    const parsed = parseAssessmentFromValue(answer);
    expect(parsed.recommendations).toHaveLength(1);
    expect(parsed.rejected).toHaveLength(1);
    expect(parsed.invalid).toHaveLength(1);
    expect(parsed.invalid[0]).toContain('recommendations[1]');
  });
});
