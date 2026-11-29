import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ASSESSMENT_OUTPUT_SCHEMA,
  REVIEWER_OUTPUT_SCHEMA,
  resetSchemaPathCache,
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
    expect(file).toBe(path.join(home, 'review-schemas', 'reviewer.schema.json'));
    const written = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    expect(written).toEqual(JSON.parse(JSON.stringify(REVIEWER_OUTPUT_SCHEMA)));
    expect(written.required).toEqual(['findings', 'decisions']);
  });

  it('keeps the same path for a stage and leaves no temporary file behind', async () => {
    const file = await schemaPathFor('verification');
    resetSchemaPathCache();
    expect(await schemaPathFor('verification')).toBe(file);
    const entries = await readdir(path.join(home, 'review-schemas'));
    expect(entries).toEqual(['verification.schema.json']);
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
    expect(entries).toEqual(['reviewer.schema.json']);
  });
});
