/**
 * The built-in definitions that a previous version of the application shipped.
 *
 * A home that ran `review init` holds an editable copy of every built-in
 * definition, and `init` never overwrites a file it finds. That is right for an
 * edit of the user and wrong for an untouched copy: the format of a prompt
 * moved from version 1 to version 2, and the copy of the previous version is
 * exactly the file the current loader refuses.
 *
 * So the copy of an older built-in is recognised by the bytes it was written
 * with — the SHA-256 of every definition that ever shipped in a released
 * format — and it is not an edit: the loader reads the packaged definition in
 * its place, and `review init` brings the file up to date. A file the user
 * changed is not in this table, and it is never touched: it is their
 * definition, and the refusal names the migration.
 *
 * The table is append-only. A digest is added when a packaged definition is
 * replaced in a way that leaves the old copy unreadable, and it is never
 * removed: a machine that skipped a release is as real as the one that took
 * every one of them.
 */

import { createHash } from 'node:crypto';

/** The definition of a built-in prompt, as a previous release wrote it. */
export interface SupersededPrompt {
  /** The id of the prompt — the one it declared, which is the name of its file. */
  readonly id: string;
  /** The format version the file carried. */
  readonly version: number;
  /** The SHA-256 of the bytes the release wrote. */
  readonly sha256: string;
}

/**
 * The prompt definitions of the released versions that are no longer read.
 *
 * Version 2 replaced version 1 with the structured workflow, and version 1 is
 * no longer read: a copy of it that nobody edited is the one an upgrade has to
 * replace, and a copy that was edited is the one it refuses.
 */
export const SUPERSEDED_PROMPTS: readonly SupersededPrompt[] = Object.freeze([
  // The version 1 definitions that first shipped the format.
  {
    id: 'correctness',
    version: 1,
    sha256: 'a62f579296a84b5aa6fd6c81824cf2ff9214918ce9a5981c1cac1d0a93416974',
  },
  {
    id: 'architecture',
    version: 1,
    sha256: '8b996f7aefddf2d051a08073278ec1e6bb67200a37c1b2bc0209b748ca5271ed',
  },
  {
    id: 'tests',
    version: 1,
    sha256: '6894932282ff2f47dac4c08908306d074c226815d104ba530c68ba2c34179cfb',
  },
  {
    id: 'assessment',
    version: 1,
    sha256: '7165bf31d58318661ed76bdc33da9d6eff43a6b6fdd49ba7bb4dd19c521230a8',
  },
  // The version 1 definitions as the editable copies shipped them — the
  // release that introduced `review init`, and therefore the one a home most
  // often holds.
  {
    id: 'correctness',
    version: 1,
    sha256: '1c9574e1edc8cad2cf5af9471fd860d27a6150f801189ba7d8e8ffc287c41f9a',
  },
  {
    id: 'architecture',
    version: 1,
    sha256: '7f436498dbc6fe33802313caf6c413f992281b797de57becb30c98f28b10e637',
  },
  {
    id: 'tests',
    version: 1,
    sha256: '0a9d395f55cc8e1fad163a660dfee46c38435139855089d7bdfadac5c877f318',
  },
  {
    id: 'assessment',
    version: 1,
    sha256: '5d2d5c5e489f1468f0d52cbd2d8355f484dc9a2539e9748adec75465ddcb490f',
  },
]);

/** The SHA-256 of the bytes of a definition. */
export function digestOf(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/** The id a definition file is named after — the stem of its name. */
function stemOf(filePath: string): string {
  return filePath.replace(/^.*[/\\]/, '').replace(/\.ya?ml$/i, '');
}

/**
 * The built-in prompt a file is an untouched copy of — or nothing.
 *
 * Two conditions, and both are the point: the bytes are the ones a release
 * wrote, and the file is named after the id those bytes declared. A file that
 * carries the content of one definition under the name of another id is not a
 * copy of a built-in definition — it is a file the user moved, and the loader
 * treats it as theirs.
 */
export function supersededPromptOf(
  filePath: string,
  content: string,
): SupersededPrompt | undefined {
  const digest = digestOf(content);
  const name = stemOf(filePath);
  return SUPERSEDED_PROMPTS.find((entry) => entry.sha256 === digest && entry.id === name);
}
