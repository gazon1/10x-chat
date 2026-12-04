/**
 * The catalog of the review definitions — the packaged ones and the ones of
 * the user.
 *
 * A definition is YAML: a profile says which stages run and how strict the
 * gate of the verdict is, a prompt says what a stage is about. The definitions
 * of the application are packaged with it (`src/pipeline/builtin`), and the
 * definitions of the user live under the home of the application
 * (`~/.10x-chat/review/{profiles,prompts}`).
 *
 * The loader is the boundary of the trust: everything it reads is data. It
 * reads a bounded file, parses it without tags and without aliases that
 * multiply, validates it against a strict schema, and resolves the references
 * between the files. A definition that cannot be read, parsed or understood is
 * an error — a catalog that silently drops a file is a catalog that runs a
 * review the user did not ask for.
 *
 * The instructions of a stage are the only part of a prompt that a
 * definition owns — and only the configurable stages have one: the
 * verification is owned by the application, and a definition that claims it
 * is refused. The schemas, the fencing and the semantics of the verification
 * belong to the application and live in `prompts.ts`.
 */

import { lstatSync, readdirSync, readSync, realpathSync, type Stats } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { z as ZodNamespace, ZodType } from 'zod';
import {
  checkContainedDirectory,
  checkTrustedRoot,
  readTrustedText,
  TrustedFileError,
} from '../core/trusted-files.js';
import {
  findWorktreeRoot,
  getAppDir,
  getProjectAgentsDir,
  getProjectReviewProfilesDir,
  getProjectReviewPromptsDir,
  getReviewProfilesDir,
  getReviewPromptsDir,
} from '../paths.js';
import {
  type ConfigurableReviewStageId,
  isConfigurableStage,
  PROMPT_FORMAT_VERSION,
  PROMPT_ID_PATTERN,
  PROMPT_ID_RULE,
  promptDefinitionSchema,
  REVIEW_STAGE_IDS,
  type ReviewStageId,
  renderPrompt,
  type StructuredPrompt,
} from './prompts.js';
import { supersededPromptOf } from './superseded.js';
import {
  BUILTIN_REVIEW_PROFILE_IDS,
  REVIEW_ROLES,
  type ReviewDefinitionLayer,
  type ReviewProfileCoverage,
} from './types.js';

/**
 * The parser and the schema library are loaded when a catalog is read, not
 * when this module is imported.
 *
 * A command that never touches a review definition — the chat, the config, the
 * secrets — must not pay for a YAML parser and a schema library: the catalog
 * is one command of the application, and its cost belongs to that command.
 */
const load = createRequire(import.meta.url);

let yamlModule: typeof import('yaml') | undefined;
let zodModule: typeof import('zod') | undefined;

function yaml(): typeof import('yaml') {
  if (!yamlModule) {
    const loaded = load('yaml') as typeof import('yaml');
    yamlModule = loaded;
    return loaded;
  }
  return yamlModule;
}

function zod(): typeof import('zod') {
  if (!zodModule) {
    const loaded = load('zod') as typeof import('zod');
    zodModule = loaded;
    return loaded;
  }
  return zodModule;
}

/**
 * The version of the format of a profile definition this version reads.
 *
 * The prompt format does not reach the profile format: a prompt is rendered
 * before it is asked for, and a profile of the version 1 format runs it the
 * same way it ran its own.
 */
export const PROFILE_FORMAT_VERSION = 1;

/** The largest definition the loader reads — a prompt is text, not a payload. */
const MAX_DEFINITION_BYTES = 256 * 1024;

/** The most aliases a document may expand — a billion laughs is not a config. */
const MAX_ALIAS_COUNT = 100;

/** The shape of an id — a name, never a path. */
const ID_PATTERN = PROMPT_ID_PATTERN;

/** A definition that cannot be read, parsed or understood. */

/** A definition that cannot be read, parsed or understood. */
export class ReviewCatalogError extends Error {
  constructor(
    message: string,
    /** The file the error is about. */
    readonly source: string,
  ) {
    super(`${source}: ${message}`);
    this.name = 'ReviewCatalogError';
  }
}

/**
 * Where a definition comes from — the layer it was read in.
 *
 * The layers are ordered by precedence: the definition of the home wins over
 * the packaged default, and it replaces it, id by id — it never merges them
 * and never falls back silently. The layer of a repository is not a layer of
 * precedence: it is read only when the caller asks for it, and it may only
 * **add** definitions — it never replaces one of the trusted layers.
 */
export type ReviewCatalogLayer = 'packaged' | 'home' | 'project';

/** The label of a layer — what the commands show. */
export function layerLabel(layer: ReviewCatalogLayer): ReviewDefinitionLayer {
  return layer === 'packaged' ? 'built-in' : layer === 'home' ? 'user' : 'project';
}

/** A prompt of the catalog — the configured instructions of a stage. */
export interface ReviewPromptDefinition {
  /** The id of the prompt — unique in the catalog. */
  id: string;
  /** The format version of the file the definition was read from. */
  version: number;
  /** The stage the prompt belongs to. */
  stage: ReviewStageId;
  /** The instructions of the stage — the part a definition owns. */
  instructions: string;
  /** The file the definition was read from. */
  source: string;
  /** The layer the definition was read in. */
  layer: ReviewCatalogLayer;
  /** Whether the definition is a packaged one. */
  builtin: boolean;
}

/** A profile of the catalog — the stages of a review and the gate of its verdict. */
export interface ReviewProfileDefinition {
  /** The id of the profile — unique in the catalog. */
  id: string;
  /** The format version of the file the definition was read from. */
  version: number;
  /** The one line that tells the reader what the profile is worth. */
  summary: string;
  /** What the profile runs and what its gate asks. */
  coverage: ReviewProfileCoverage;
  /** The prompt of every stage the profile runs. */
  prompts: Partial<Record<ReviewStageId, string>>;
  /** The file the definition was read from. */
  source: string;
  /** The layer the definition was read in. */
  layer: ReviewCatalogLayer;
  /** Whether the definition is a packaged one. */
  builtin: boolean;
}

/**
 * A read-only record of the definitions of the catalog, by id.
 *
 * A record and not a map: `Object.freeze` on a map freezes the map and not
 * what it holds, so a `.set()` on a frozen map still rewrites the catalog.
 * A frozen record cannot be rewritten at all, and the definitions it holds
 * are frozen with it.
 */
export type ReviewCatalogRecord<T> = Readonly<Record<string, T | undefined>>;

/**
 * A copy of a built-in definition that a format this version no longer reads
 * left in the home of the application.
 *
 * It is not a definition of the user and it is not an error: it is the file an
 * older `review init` wrote, and the packaged definition is what the copy
 * meant. The copy stays in the catalog for the reader to see and for `review
 * init` to replace — the loader reads the packaged definition in its place, so
 * a review never runs a format nobody reads.
 */
export interface SupersededPromptCopy {
  /** The id of the definition. */
  readonly id: string;
  /** The file the copy lives in. */
  readonly source: string;
  /** The format version the copy carries. */
  readonly version: number;
  /** The format version this application reads. */
  readonly format: number;
  /** The name of the packaged file that replaces the copy. */
  readonly replacement: string;
}

/** The definitions of the application and of the user. */
export interface ReviewCatalog {
  /** The profiles of the catalog, by id. */
  readonly profiles: ReviewCatalogRecord<ReviewProfileDefinition>;
  /** The prompts of the catalog, by id. */
  readonly prompts: ReviewCatalogRecord<ReviewPromptDefinition>;
  /**
   * The copies of a built-in definition of a format nobody reads.
   *
   * Empty when the home holds none, which is the normal case: they exist only
   * between the upgrade of the application and the `review init` that brings
   * the copies up to date.
   */
  readonly superseded?: readonly SupersededPromptCopy[];
  /**
   * The layer of the repository — absent when it was not read.
   *
   * It is the provenance of the trust: a reader of the catalog knows that the
   * definitions of a repository were read, where they came from, what they
   * added and what they were not allowed to replace.
   */
  readonly project?: ReviewProjectProvenance;
}

/**
 * A definition of a repository that was not allowed to enter the catalog.
 *
 * Two reasons exist, and they are not the same: the id belongs to a trusted
 * layer, and the definition itself weakens what the application owns. Both are
 * named, so a reader knows that the repository asked for it and what it got.
 */
export interface ReviewProjectRefusal {
  /** The id the repository declared. */
  readonly id: string;
  /** The kind of the definition — a profile or a prompt. */
  readonly kind: ReviewDefinitionKind;
  /** The layer that owns the id — absent when the refusal is not about an id. */
  readonly owner?: ReviewCatalogLayer;
  /** Why the definition was not allowed in. */
  readonly reason: string;
}

/**
 * A definition the layer of a repository added.
 *
 * The kind is carried with the id: a profile and a prompt live in two
 * namespaces, and a repository may add a profile and a prompt of the same id.
 * A list of bare ids cannot say which is which.
 */
export interface ReviewProjectAddition {
  /** The id the repository added. */
  readonly id: string;
  /** The kind of the definition — a profile or a prompt. */
  readonly kind: ReviewDefinitionKind;
}

/**
 * What the layer of a repository did.
 *
 * The layer of a repository is not trusted: it may **add** definitions, and it
 * never replaces one. The ids it wanted to replace are named, so a reader
 * knows that the repository ships a `correctness.yaml` and that it was
 * refused — the built-in prompt is the one that runs.
 */
export interface ReviewProjectProvenance {
  /** The worktree whose `.agents` directory was read. */
  readonly root: string;
  /** The definitions the repository added to the catalog. */
  readonly added: readonly ReviewProjectAddition[];
  /** The definitions the repository was not allowed to add. */
  readonly refused: readonly ReviewProjectRefusal[];
}

/**
 * Freeze a value and everything it holds, so a reader can only read.
 *
 * The catalog is shared: the same definitions are read by the report, by the
 * gate of the verdict and by the caller of the package. A definition that
 * could be rewritten in place would let a consumer weaken the gate of a later
 * run in the process while the report still claims the profile it was told.
 */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const held of Object.values(value)) deepFreeze(held);
    Object.freeze(value);
  }
  return value;
}

/**
 * The definitions of a map as a frozen record.
 *
 * The map stays inside the loader: it is what the loader builds and what it
 * resolves the references with. What it hands out is the record — frozen,
 * and holding frozen definitions.
 */
function recordOf<T>(definitions: Map<string, T>): ReviewCatalogRecord<T> {
  const record = Object.create(null) as Record<string, T>;
  for (const [id, definition] of definitions) record[id] = definition;
  return deepFreeze(record);
}

/* ── the schemas ─────────────────────────────────────────────────────── */

/**
 * The schemas of the definitions — built when the first catalog is read.
 *
 * The schema library is not free, and a definition is read by one command:
 * the schemas are built once, on the first read, and kept afterwards.
 */
function definitionSchemas() {
  const { z } = zod();

  const idSchema = z.string().regex(ID_PATTERN, PROMPT_ID_RULE);

  // The version of a definition file — the only part of a document that a
  // version check reads before the shape of the document is known.
  const versionSchema = z.object({ version: z.number().int() });

  // A text that is only whitespace carries no instruction: it would be read
  // as an empty stage. The text itself is never trimmed — the instructions of
  // the application are byte for byte the ones that were packaged.
  const textSchema = (what: string) =>
    z
      .string()
      .min(1)
      .refine((text) => text.trim().length > 0, `${what} carry nothing but whitespace`);

  // The version is a number here and not a literal: a file of a version this
  // application does not read is refused with a message that names the
  // version, and not with the message of a malformed document.
  //
  // The prompt has one shape and one definition of it: the schema lives beside
  // the model the renderer reads, so the file the catalog validates and the
  // prompt the renderer renders are the same document.
  const promptSchema = promptDefinitionSchema(z);

  const coverageSchema = z.strictObject({
    roles: z
      .array(z.enum(REVIEW_ROLES))
      .min(1)
      .refine((roles) => new Set(roles).size === roles.length, 'a role runs once per profile'),
    verification: z.boolean(),
    assessment: z.boolean(),
    settleEveryFinding: z.boolean(),
    requiresIssue: z.boolean(),
  });

  const profileSchema = z.strictObject({
    version: z.number().int(),
    id: idSchema,
    summary: textSchema('the summary'),
    coverage: coverageSchema,
    prompts: z.strictObject({
      correctness: idSchema.optional(),
      architecture: idSchema.optional(),
      tests: idSchema.optional(),
      verification: idSchema.optional(),
      assessment: idSchema.optional(),
    }),
  });

  return { promptSchema, profileSchema, versionSchema };
}

let schemaCache: ReturnType<typeof definitionSchemas> | undefined;

function schemas(): ReturnType<typeof definitionSchemas> {
  if (!schemaCache) schemaCache = definitionSchemas();
  return schemaCache;
}

/* ── reading the files ───────────────────────────────────────────────── */

/** The directory of the packaged definitions — next to this module. */
function builtinDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), 'builtin');
}

/** The message of an error, whatever it is. */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether an error says that a path does not exist. */
function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * The directory of the definitions of a layer, checked against its root.
 *
 * The root of a layer is the boundary of the trust: the definitions of the
 * user live in the home of the application or nowhere, and the definitions of
 * a repository live under its `.agents` directory or nowhere. The check is
 * done on every directory between the two — the `review` directory and the
 * `profiles` or `prompts` directory — because a link in the middle moves the
 * definitions out of the root while every path of them still looks ordinary.
 * A `review` that points elsewhere is refused the way a `profiles` that points
 * elsewhere is refused.
 *
 * A directory that does not exist is not a mistake: the user has no
 * definition yet.
 */
function containedDirectory(root: string, dir: string, boundary: string): string | undefined {
  const check = checkContainedDirectory(root, dir);
  if (check.ok) return check.path;
  const problem = check.problem;
  switch (problem.kind) {
    case 'missing':
      return undefined;
    case 'link':
      throw new ReviewCatalogError(
        `is a symbolic link — a definition directory may not point outside of ${boundary}`,
        problem.path,
      );
    case 'not-a-directory':
      throw new ReviewCatalogError('is not a directory', problem.path);
    case 'outside-the-root':
      throw new ReviewCatalogError(`is not inside of ${boundary}`, problem.path);
    case 'outside':
      throw new ReviewCatalogError(`points outside of ${boundary}`, problem.path);
    case 'unreadable':
      throw new ReviewCatalogError(
        `cannot be read — ${problem.message ?? 'unknown reason'}`,
        problem.path,
      );
  }
}

/**
 * The directory of the definitions of the user, checked against the home.
 *
 * The home of the application is the boundary of the trust, and the check is
 * the one of every layer.
 */
function userDefinitionDir(home: string, dir: string): string | undefined {
  return containedDirectory(home, dir, 'the home of the application');
}

/**
 * The `.agents` directory of a repository — the root of its project assets.
 *
 * The directory itself may not be a link: a link would move the assets of the
 * repository out of it, and the boundary the loader holds would be a fiction.
 * The directory that holds it may be reached through a link — the checkout of
 * the user is theirs — and the assets are compared with its resolved target.
 */
function projectAgentsDir(worktree: string): string | undefined {
  const agents = getProjectAgentsDir(worktree);
  const check = checkTrustedRoot(worktree, agents);
  if (check.ok) return check.path;
  const problem = check.problem;
  switch (problem.kind) {
    case 'missing':
      return undefined;
    case 'link':
      throw new ReviewCatalogError(
        'is a symbolic link — the assets of a repository may not point outside of it',
        problem.path,
      );
    case 'not-a-directory':
      throw new ReviewCatalogError('is not a directory', problem.path);
    case 'outside':
      throw new ReviewCatalogError('points outside of the repository', problem.path);
    case 'outside-the-root':
      throw new ReviewCatalogError('is not inside of the repository', problem.path);
    case 'unreadable':
      throw new ReviewCatalogError(
        `cannot be read — ${problem.message ?? 'unknown reason'}`,
        problem.path,
      );
  }
}

/**
 * The directory of the definitions of a repository, checked against its
 * `.agents` directory.
 */
function projectDefinitionDir(agents: string, dir: string): string | undefined {
  return containedDirectory(agents, dir, 'the .agents directory of the repository');
}

/** A definition file and the identity it had when the loader found it. */
interface DefinitionFile {
  /** The path of the file. */
  path: string;
  /** The device the file was on. */
  dev: number;
  /** The inode of the file. */
  ino: number;
}

/**
 * How the bytes of an open definition are read — one chunk at a time.
 *
 * The reader fills the buffer it is given and returns how many bytes it
 * wrote; zero means the end of the file. It is a seam: a test can hand the
 * loader a file that grows while it is read.
 */
export type DefinitionChunkReader = (handle: number, buffer: Buffer) => number;

/** The reader of the loader: the bytes of the file, as the file has them now. */
const readFileChunk: DefinitionChunkReader = (handle, buffer) =>
  readSync(handle, buffer, 0, buffer.length, null);

/**
 * The definition files of a directory.
 *
 * A directory that does not exist is an empty catalog — the user has no
 * definition yet, and that is not a mistake. A file that is **not** a
 * definition is not a mistake either: the notes, the backups and the tools of
 * the user live in the same directory, and the loader looks away from them.
 *
 * The names that claim an id are checked, and they are checked strictly: a
 * name that is not an id, a link, a directory and anything that is not a
 * regular file are mistakes of the directory.
 */
function definitionFiles(
  dir: string,
  required: boolean,
  problems?: ReviewCatalogError[],
): DefinitionFile[] {
  // The directory itself may not be a link. A link would make the trusted
  // root a directory outside of the home of the application, and the boundary
  // the loader holds would be a fiction: the files of the user would live
  // wherever the link points. The definitions of the user live in the home of
  // the application or nowhere.
  let linked: boolean;
  let identity: Stats;
  try {
    const stat = lstatSync(dir);
    linked = stat.isSymbolicLink();
    identity = stat;
  } catch (error) {
    if (isMissing(error)) {
      if (required) {
        throw new ReviewCatalogError('the packaged definitions are missing', dir);
      }
      return [];
    }
    throw new ReviewCatalogError(`cannot be read — ${message(error)}`, dir);
  }
  if (linked) {
    throw new ReviewCatalogError(
      'is a symbolic link — a definition directory may not point outside of the home of the application',
      dir,
    );
  }

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    throw new ReviewCatalogError(`cannot be read — ${message(error)}`, dir);
  }

  let root: string;
  try {
    root = realpathSync(dir);
  } catch (error) {
    throw new ReviewCatalogError(`cannot be read — ${message(error)}`, dir);
  }

  // The directory that was checked is not necessarily the directory that was
  // read: a directory that is replaced by a link between the two checks
  // resolves outside of the home, and the entries of the link would pass the
  // containment test below, because the root would be the directory of the
  // link. The identity of the two — the device and the inode — must be the
  // same one, otherwise the boundary the loader holds is a fiction.
  let current: Stats;
  try {
    current = lstatSync(root);
  } catch (error) {
    throw new ReviewCatalogError(`cannot be read — ${message(error)}`, dir);
  }
  if (current.dev !== identity.dev || current.ino !== identity.ino) {
    throw new ReviewCatalogError(
      'was replaced while it was read — the directory of the definitions is not the one that was checked',
      dir,
    );
  }

  const files: DefinitionFile[] = [];
  for (const entry of entries.sort()) {
    // A dotfile is not a definition: the editor of the user and the tools of
    // the repository leave them behind.
    if (entry.startsWith('.')) continue;
    const file = path.join(dir, entry);
    const extension = path.extname(entry).toLowerCase();
    // A file that is not a definition is not a problem of the directory: the
    // user keeps his notes and his backups next to the definitions, and the
    // reset leaves them alone. Only the names that claim an id are read, and
    // they are read strictly.
    if (extension !== '.yaml' && extension !== '.yml') continue;
    const stem = entry.slice(0, entry.length - extension.length);
    if (!ID_PATTERN.test(stem)) {
      fail(
        problems,
        new ReviewCatalogError(`has the name "${stem}", which is not a valid id`, file),
      );
      continue;
    }
    // The entry itself is checked, not its target: a link that points to a
    // file of the same directory looks ordinary to a resolver, and the file
    // that would be read is not the file that was found. Every link is
    // refused — the one that points outside of the directory says where it
    // points, the one that points inside says that it is a link.
    let stat: Stats;
    try {
      stat = lstatSync(file);
    } catch (error) {
      fail(problems, new ReviewCatalogError(`cannot be read — ${message(error)}`, file));
      continue;
    }
    if (stat.isSymbolicLink()) {
      let resolved: string | undefined;
      try {
        resolved = realpathSync(file);
      } catch {
        resolved = undefined;
      }
      if (resolved !== undefined && !resolved.startsWith(root + path.sep)) {
        fail(problems, new ReviewCatalogError('points outside of its directory', file));
      } else {
        fail(
          problems,
          new ReviewCatalogError(
            'is a symbolic link — a definition may not be a link, not even inside of its directory',
            file,
          ),
        );
      }
      continue;
    }
    if (!stat.isFile()) {
      fail(problems, new ReviewCatalogError('is not a regular file', file));
      continue;
    }
    files.push({ path: file, dev: stat.dev, ino: stat.ino });
  }
  return files;
}

/**
 * The text of a definition — bounded, because a definition is text.
 *
 * The file is opened once and read from that handle: a file that is replaced
 * between the check and the read is not the file that was checked, and the
 * identity of the file is compared before its content is read.
 *
 * The read is bounded too, chunk by chunk: a file that grows while it is read
 * is refused as soon as the limit is passed, so the loader never holds more
 * of it than the limit allows. The bytes are UTF-8, and a byte that is not
 * is refused by name instead of being replaced with a mark that nobody wrote.
 */
function readDefinition(file: DefinitionFile, readChunk: DefinitionChunkReader): string {
  try {
    return readTrustedText(file.path, MAX_DEFINITION_BYTES, {
      expected: file,
      readChunk,
      // The file is opened without following a link: a definition that was
      // replaced by a link between the check and the open is refused by name
      // instead of being read.
      noFollow: true,
    });
  } catch (error) {
    if (error instanceof TrustedFileError) {
      throw new ReviewCatalogError(error.reason, file.path);
    }
    throw error;
  }
}

/**
 * Where a problem of the parser is, and what it says.
 *
 * The message of the parser alone is not enough: a file with three mistakes
 * needs the line of each of them, or the user edits the file and finds the
 * next mistake only on the next run.
 */
function yamlProblem(problem: {
  message: string;
  linePos?: { line: number; col: number }[];
}): string {
  const text = problem.message.split('\n')[0];
  const at = problem.linePos?.[0];
  return at ? `${text} (line ${at.line}, column ${at.col})` : text;
}

/**
 * The value of a definition file.
 *
 * One document, no duplicate keys, no tags the application does not know:
 * a definition is a plain mapping, and everything else is either a mistake or
 * an attempt to run something.
 */
/**
 * The id a document declares, when it can be read at all.
 *
 * A file that is refused for its version or for a shape this application does
 * not read still names the definition it meant to declare, and that name
 * belongs to its layer: the layers above may not take it.
 */
function declaredIdOf(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const id = (value as Record<string, unknown>).id;
  return typeof id === 'string' && ID_PATTERN.test(id) ? id : undefined;
}

function parseDefinition(file: DefinitionFile, readChunk: DefinitionChunkReader): unknown {
  const documents = yaml().parseAllDocuments(readDefinition(file, readChunk), { uniqueKeys: true });
  if (documents.length !== 1) {
    throw new ReviewCatalogError(
      `holds ${documents.length} documents — a definition holds exactly one`,
      file.path,
    );
  }
  const document = documents[0];
  const problems = [...document.errors, ...document.warnings];
  if (problems.length > 0) {
    throw new ReviewCatalogError(
      `is not valid YAML — ${problems.map(yamlProblem).join('; ')}`,
      file.path,
    );
  }
  try {
    return document.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
  } catch (error) {
    // The aliases of a document are a resource, not a convenience: a document
    // that expands too many of them is refused, and it is refused by name.
    throw new ReviewCatalogError(`cannot be read — ${message(error)}`, file.path);
  }
}

/** The value of a definition file, checked against its schema. */
function validate<T extends ZodType>(
  schema: T,
  value: unknown,
  file: string,
): ZodNamespace.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map(
    (issue) => `${issue.path.join('.') || '(the document)'}: ${issue.message}`,
  );
  throw new ReviewCatalogError(`does not match the schema — ${issues.join('; ')}`, file);
}

/**
 * The format version of a prompt definition.
 *
 * A file of a version this application does not read is refused by its
 * version: the reader is told which format the file carries and which ones it
 * reads, and not only that the document does not match a schema.
 *
 * There is one format of a prompt — the structured one — and the version of a
 * file is how the reader tells it apart from a format of another version. The
 * version 1 format — a document whose whole is one `instructions` string — is
 * no longer read: the refusal names the version and the shape to write instead,
 * because a file that only says "version 2" leaves the reader to guess the
 * migration. The file is not converted: the instructions of the old format were
 * a text, and a structure cannot be guessed out of it without inventing what
 * the author meant.
 */
function checkPromptFormatVersion(version: number, file: string): void {
  if (version === PROMPT_FORMAT_VERSION) return;
  // The refusal names the version, the one this version reads, and — for the
  // format that was replaced — what the file has to become. A reader has to
  // know three things to migrate a file: that it is not read, what to write
  // instead, and whether the file is theirs to write. The last one is not a
  // property of the message: it is a property of the bytes, and the command
  // that lists the catalog says it (`review prompts validate`).
  const migration =
    version === 1
      ? ' The version 1 format is not read: rewrite the file as version 2 with the role, the workflow and the boundaries of the stage, and copy the old instructions into them — the steps are rendered in the order you write them (see docs/review-custom-pipelines.md, "Migrating a prompt of the version 1 format").'
      : '';
  throw new ReviewCatalogError(
    `carries the format version ${version}, which this version of the application does not read — the prompt format is ${PROMPT_FORMAT_VERSION}.${migration}`,
    file,
  );
}

/**
 * The format version of a profile definition.
 *
 * A file of a version this application does not read is refused by its
 * version: the reader is told which format the file carries and which one is
 * read, and not only that the document does not match a schema.
 */
function checkProfileFormatVersion(version: number, file: string): void {
  if (version === PROFILE_FORMAT_VERSION) return;
  throw new ReviewCatalogError(
    `carries the format version ${version}, which this version of the application does not read — the profile format is ${PROFILE_FORMAT_VERSION}.`,
    file,
  );
}

/** The id a file is named after — the name of the file is the id of the definition. */
function expectedId(file: string): string {
  return path.basename(file, path.extname(file));
}

/* ── the catalog ─────────────────────────────────────────────────────── */

/**
 * The ids a set of files claims — an id and the files that declare it.
 *
 * The claims are counted and not the definitions: a file that is refused
 * after it was read still declares the id it carries, and two files that
 * declare one id make that id ambiguous even when one of them is the one
 * that was kept.
 */
type Claims = Map<string, string[]>;

/** The claims of one namespace — a file declares the id it carries. */
function claimer(claims: Claims): (id: string, source: string) => void {
  return (id, source) => {
    const sources = claims.get(id);
    if (sources) sources.push(source);
    else claims.set(id, [source]);
  };
}

/**
 * The ids that more than one file of a layer declares.
 *
 * An id that two files of the same layer claim is ambiguous: the catalog
 * cannot say which of them the user meant, and a definition that runs one of
 * them runs a configuration nobody wrote. The layer above is not ambiguous:
 * a definition of the home replaces the packaged one of the same id. The
 * layer of a repository is the exception: it may not replace a trusted
 * definition at all, and the ambiguity of two files of the repository never
 * touches the ids the trusted layers own.
 */
function ambiguousIds(claims: Claims): Set<string> {
  const ambiguous = new Set<string>();
  for (const [id, sources] of claims) {
    if (sources.length > 1) ambiguous.add(id);
  }
  return ambiguous;
}

/**
 * Drop the definitions of the ambiguous ids and report them.
 *
 * The definition of an ambiguous id leaves the catalog: a profile that refers
 * to it is refused, and a run that asks for it is refused. The error is about
 * the file that carries the id — the one the catalog kept — so a caller that
 * asks for that id is told why it cannot have it.
 */
function dropAmbiguous<T extends { id: string; source: string }>(
  definitions: Map<string, T>,
  claims: Claims,
  ambiguous: ReadonlySet<string>,
  problems: ReviewCatalogError[] | undefined,
): void {
  for (const id of ambiguous) {
    const sources = claims.get(id) ?? [];
    const definition = definitions.get(id);
    const source = definition?.source ?? sources[0] ?? 'catalog';
    const others = sources.filter((file) => file !== source);
    fail(
      problems,
      new ReviewCatalogError(
        `has the id "${id}", which is declared by more than one file: ${others.join(', ')}`,
        source,
      ),
    );
    definitions.delete(id);
  }
}

/** What a catalog is loaded with. */
export interface LoadReviewCatalogOptions {
  /**
   * The home of the application — where the definitions of the user live.
   *
   * It defaults to the home of the application, which honors
   * `TEN_X_CHAT_HOME`.
   */
  home?: string;
  /**
   * Whether the definitions of the user are read.
   *
   * The packaged catalog reads them not: a command that only needs the
   * definitions of the application does not have to look at the files of the
   * user, and a broken file of the user must not break it.
   */
  includeUser?: boolean;
  /**
   * Whether the definitions of the repository are read.
   *
   * They are the definitions under the `.agents` directory of the worktree
   * the process runs in. They are **not** read by default: a repository is
   * not the user, and the code that is reviewed must not be able to change
   * the instructions of the reviewers or the gate of the verdict. The
   * caller asks for them explicitly — the `--project-config` option of the
   * command line — and the layer adds definitions to the catalog, it never
   * replaces one.
   */
  includeProject?: boolean;
  /**
   * The working directory the repository is looked for in.
   *
   * It defaults to the working directory of the process, and the lookup walks
   * up from it: the root of the worktree is found from a nested directory as
   * well.
   */
  cwd?: string;
  /**
   * The root of the worktree — where the `.agents` directory is.
   *
   * It is the seam of the test: a caller that names the root reads the
   * definitions of that repository and not the one of the machine.
   */
  projectRoot?: string;
  /**
   * How the bytes of a definition are read.
   *
   * It is the seam of the test: a reader that hands out more bytes than the
   * file had simulates a file that grows while it is read, and the loader
   * must refuse it before it holds more than the limit allows.
   */
  readChunk?: DefinitionChunkReader;
  /**
   * Called after the definitions of the user were discovered and before they
   * are read.
   *
   * It is the second seam of the test: a caller that replaces a file in
   * between sees the loader refuse it, because the file it reads is not the
   * file it looked at.
   */
  beforeRead?: () => void;
  /**
   * Where the problems of the catalog are collected instead of thrown.
   *
   * A validation run wants every problem of the catalog and not the first
   * one: a user who fixed one file should not have to run the validator again
   * to find the next mistake. With this array the loader collects the
   * problems and reads the definitions it can read.
   */
  errors?: ReviewCatalogError[];
}

/**
 * The catalog of a validation run and every problem of it.
 *
 * The catalog holds the definitions that could be read; the problems hold the
 * ones that could not, each with the file it is about.
 */
export interface ReviewCatalogInspection {
  /** The definitions that could be read. */
  readonly catalog: ReviewCatalog;
  /** Every problem of the catalog. */
  readonly errors: readonly ReviewCatalogError[];
}

/**
 * Report a problem of the catalog — or refuse the run.
 *
 * Without a list of problems the loader throws: a run of a review refuses a
 * catalog it cannot understand, because a catalog that silently drops a file
 * is a catalog that runs a review the user did not ask for. With the list the
 * problems are collected, and the caller decides what to do with them.
 */
function fail(problems: ReviewCatalogError[] | undefined, error: unknown): void {
  if (!problems) throw error;
  if (error instanceof ReviewCatalogError) {
    problems.push(error);
    return;
  }
  problems.push(new ReviewCatalogError(message(error), 'catalog'));
}

/** The files of a directory — a broken directory is a problem, not a crash. */
function filesOf(
  dir: string,
  required: boolean,
  problems?: ReviewCatalogError[],
): DefinitionFile[] {
  try {
    // The problems of the files of the directory are collected and not thrown:
    // a directory that holds two broken definitions has two mistakes, and the
    // doctor names both of them.
    return definitionFiles(dir, required, problems);
  } catch (error) {
    if (!problems) throw error;
    fail(problems, error);
    return [];
  }
}

/**
 * A definition that carries an id another definition already carries.
 *
 * The packaged layer uses it: two packaged files of one id are a broken
 * installation, and the load refuses it.
 */
function addDefinition<T extends { id: string; source: string }>(
  map: Map<string, T>,
  definition: T,
): void {
  const known = map.get(definition.id);
  if (known) {
    throw new ReviewCatalogError(
      `has the id "${definition.id}", which is already defined by ${known.source}`,
      definition.source,
    );
  }
  // The definition is frozen as it enters the catalog: the catalog is shared,
  // and a definition that could be rewritten in place would let a consumer
  // weaken the coverage of a later run in the process.
  map.set(definition.id, deepFreeze(definition));
}

/**
 * A prompt definition, read from a file.
 *
 * The stage of a prompt is checked against the ownership of the stages: the
 * application owns the verification, and a definition that claims it would be
 * a definition that contradicts the contract of the application.
 */
function readPrompt(
  file: DefinitionFile,
  layer: ReviewCatalogLayer,
  readChunk: DefinitionChunkReader,
  claim?: (id: string, source: string) => void,
): ReviewPromptDefinition {
  const value = parseDefinition(file, readChunk);
  // The version is read before the shape of the document: a file of a version
  // this application does not read is refused by the name of the version it
  // carries, and not by the message of a malformed document.
  //
  // The id is claimed before the version is judged: a file of a version this
  // application does not read still declares the id it carries, and a
  // definition of another layer must not take that id because the file is
  // refused. A file whose id cannot be read at all claims nothing — there is
  // no id to reserve.
  const { promptSchema, versionSchema } = schemas();
  const declared = declaredIdOf(value);
  if (declared !== undefined) claim?.(declared, file.path);
  const versionCheck = versionSchema.safeParse(value);
  if (versionCheck.success) {
    checkPromptFormatVersion(versionCheck.data.version, file.path);
  }
  const parsed = validate(promptSchema, value, file.path);
  if (!isConfigurableStage(parsed.stage)) {
    throw new ReviewCatalogError(
      `names the stage "${parsed.stage}", which the application owns — that stage takes no prompt of its own`,
      file.path,
    );
  }
  // The instructions of a prompt are the rendered text of its structure.
  const instructions = renderPrompt(parsed as StructuredPrompt);
  const prompt: ReviewPromptDefinition = {
    id: parsed.id,
    version: parsed.version,
    stage: parsed.stage,
    instructions,
    source: file.path,
    layer,
    builtin: layer === 'packaged',
  };
  if (prompt.id !== expectedId(file.path)) {
    throw new ReviewCatalogError(
      `has the id "${prompt.id}", but the file is named "${expectedId(file.path)}"`,
      file.path,
    );
  }
  return prompt;
}

/** A profile definition, read from a file. */
function readProfile(
  file: DefinitionFile,
  layer: ReviewCatalogLayer,
  readChunk: DefinitionChunkReader,
  claim?: (id: string, source: string) => void,
): ReviewProfileDefinition {
  const parsed = validate(schemas().profileSchema, parseDefinition(file, readChunk), file.path);
  claim?.(parsed.id, file.path);
  checkProfileFormatVersion(parsed.version, file.path);
  const profile: ReviewProfileDefinition = {
    id: parsed.id,
    version: parsed.version,
    summary: parsed.summary,
    coverage: parsed.coverage as ReviewProfileCoverage,
    prompts: parsed.prompts as Partial<Record<ReviewStageId, string>>,
    source: file.path,
    layer,
    builtin: layer === 'packaged',
  };
  if (profile.id !== expectedId(file.path)) {
    throw new ReviewCatalogError(
      `has the id "${profile.id}", but the file is named "${expectedId(file.path)}"`,
      file.path,
    );
  }
  return profile;
}

/**
 * How a layer enters the catalog.
 *
 * - `replace` — a **trusted** layer: a definition of the layer replaces the one
 *   of the layers below it, id by id, and a file that cannot be read shadows
 *   the id it is named after — the catalog never falls back to the definition
 *   of a lower layer silently.
 * - `add-only` — the layer of a **repository**: a definition may only be
 *   added, never replace one of a trusted layer, and a file that cannot be
 *   read is a problem of the repository and not of the catalog.
 */
type LayerPolicy = 'replace' | 'add-only';

/** What one layer of one namespace is loaded with. */
interface LayerLoad<T> {
  /** The files of the layer. */
  readonly files: readonly DefinitionFile[];
  /** How a file is read — the definition it carries. */
  readonly read: (file: DefinitionFile, claim: (id: string, source: string) => void) => T;
  /** The catalog of the namespace. */
  readonly map: Map<string, T>;
  /** The namespace of the layer — the kind of the definitions it holds. */
  readonly kind: ReviewDefinitionKind;
  /** The policy of the layer. */
  readonly policy: LayerPolicy;
  /**
   * The ids the trusted layers own in this namespace.
   *
   * The policy `add-only` needs it, and it is **per namespace**: a profile and
   * a prompt live in two namespaces, and the id of a profile of the home never
   * makes two prompts of a repository ambiguous.
   *
   * The set holds the ids the trusted layers **claim**, not the ids they
   * define: a file that could not be read still owns the id it is named after,
   * and a repository may not take it over — otherwise a broken override of the
   * user would hand the id to the repository.
   */
  readonly trusted?: ReadonlyMap<string, ReviewCatalogLayer>;
  /** The ids that could not be read — the policy `replace` shadows them. */
  readonly invalid?: Set<string>;
  /** The ids that more than one file of the layer declares. */
  readonly ambiguous: Set<string>;
  /** The layer — the owner of the ids it claims. */
  readonly layer: ReviewCatalogLayer;
  /**
   * The ids the layer claims — per namespace, valid or not.
   *
   * A file claims its id by its name as soon as it is seen, and the id of its
   * document as soon as the document is understood: a file that is refused
   * after that still declares the id it carries.
   */
  readonly claimed?: Map<string, ReviewCatalogLayer>;
  /** Where the problems of the layer are collected — without them it throws. */
  readonly problems: ReviewCatalogError[] | undefined;
  /** The definitions the layer added — the policy `add-only` records them. */
  readonly added?: ReviewProjectAddition[];
  /** The definitions the layer was not allowed to add. */
  readonly refused?: ReviewProjectRefusal[];
}

/**
 * The definitions of one layer of one namespace.
 *
 * One mechanism for both policies: a trusted layer replaces the definitions
 * below it, the layer of a repository only adds them, and the difference is
 * the policy and the ids of the trusted layers — never two loaders that drift
 * apart.
 */
function loadLayer<T extends { id: string; source: string; layer: ReviewCatalogLayer }>(
  options: LayerLoad<T>,
): void {
  const claims: Claims = new Map();
  const record = claimer(claims);
  // The id of a document is claimed as soon as the document is understood, and
  // the id of a file is claimed by its name as soon as the file is seen: a file
  // that cannot be read still owns the id it is named after.
  const claim = (id: string, source: string): void => {
    record(id, source);
    options.claimed?.set(id, options.layer);
  };
  for (const file of options.files) {
    options.claimed?.set(expectedId(file.path), options.layer);
    let definition: T;
    try {
      definition = options.read(file, claim);
    } catch (error) {
      fail(options.problems, error);
      if (options.policy === 'replace') {
        // A broken file of a trusted layer shadows the id it is named after.
        const id = expectedId(file.path);
        options.invalid?.add(id);
        options.map.delete(id);
      }
      // A broken file of the repository is a problem of the repository: the
      // definitions of the trusted layers stay where they are.
      continue;
    }
    if (options.policy === 'add-only') {
      const owner = options.trusted?.get(definition.id);
      const refusal = projectRefusal(
        options.kind,
        definition,
        owner,
        options.map.has(definition.id),
      );
      if (refusal) {
        fail(options.problems, new ReviewCatalogError(refusal.reason, file.path));
        options.refused?.push(refusal);
        continue;
      }
    }
    options.map.set(definition.id, deepFreeze(definition));
    options.added?.push({ id: definition.id, kind: options.kind });
  }
  // Two files of one layer that declare the same id are ambiguous: the layer
  // cannot say which of them was meant, and the id leaves the catalog. The
  // trusted definitions of the namespace are not touched — an id they own was
  // refused above and never entered the map.
  const ids =
    options.policy === 'add-only'
      ? new Set([...ambiguousIds(claims)].filter((id) => !options.trusted?.has(id)))
      : ambiguousIds(claims);
  for (const id of ids) options.ambiguous.add(id);
  dropAmbiguous(options.map, claims, ids, options.problems);
}

/**
 * Why the layer of a repository may not add this definition — or nothing.
 *
 * Two reasons, and they are not the same: the id belongs to a trusted layer,
 * and the definition itself weakens what the application owns.
 *
 * The owner of the id is the layer that **claims** it: a definition of the
 * home that could not be read owns its id all the same, and a repository may
 * not take it over — otherwise a broken override would hand the id of the
 * user to the repository.
 */
function projectRefusal(
  kind: ReviewDefinitionKind,
  definition: { id: string; coverage?: ReviewProfileCoverage },
  owner: ReviewCatalogLayer | undefined,
  defined: boolean,
): ReviewProjectRefusal | undefined {
  if (owner) {
    return {
      id: definition.id,
      kind,
      owner,
      reason: defined
        ? `has the id "${definition.id}", which is already defined by the ${layerLabel(owner)} layer — a repository may not replace a definition`
        : `has the id "${definition.id}", which the ${layerLabel(owner)} layer claims — a repository may not replace a definition`,
    };
  }
  const coverage = definition.coverage;
  if (!coverage) return undefined;
  if (!coverage.verification) {
    return {
      id: definition.id,
      kind,
      reason:
        'disables the verification — the verification of the findings belongs to the application, and a repository may not turn it off',
    };
  }
  if (!coverage.assessment) {
    return {
      id: definition.id,
      kind,
      reason:
        'disables the advisory assessment — the assessment belongs to the application, and a repository may not turn it off',
    };
  }
  return undefined;
}

/**
 * Load the catalog of the review definitions.
 *
 * The catalog has three layers, from the lowest to the highest precedence:
 * the packaged defaults, the definitions of the home of the application and
 * the definitions of the repository the process runs in. A layer replaces the
 * definitions of the layers below it, id by id.
 */
export function loadReviewCatalog(options: LoadReviewCatalogOptions = {}): ReviewCatalog {
  const problems = options.errors;
  const prompts = new Map<string, ReviewPromptDefinition>();
  const profiles = new Map<string, ReviewProfileDefinition>();
  // The ids of the prompts that could not be read: a reference to one of them
  // is a reference to a broken definition, and not to a missing one. A profile
  // that could not be read is found by the name of its file in the problems of
  // the catalog.
  const invalidPrompts = new Set<string>();
  // The ids that more than one file of a layer declares: a profile that names
  // one of them is told that the prompt is ambiguous and not that it is gone.
  const ambiguousPrompts = new Set<string>();
  // The ids the **trusted** layers claim — per namespace, and apart from the
  // definitions they hold: a file that could not be read claims its id all the
  // same, and a repository may not take it over.
  const claimedProfiles = new Map<string, ReviewCatalogLayer>();
  const claimedPrompts = new Map<string, ReviewCatalogLayer>();
  // The layer of the repository — it is absent when it was not read.
  let project: ReviewProjectProvenance | undefined;
  // The editable copies of a built-in definition that were left behind by a
  // format this version no longer reads: they are not part of the catalog, and
  // they are named so that the upgrade can replace them.
  const supersededPrompts: SupersededPromptCopy[] = [];
  const readChunk = options.readChunk ?? readFileChunk;

  // The packaged definitions are the ones every review uses: a broken one is a
  // broken installation, and it is not tolerated like a broken file of the
  // user. The directory of the application is read or the load refuses.
  for (const file of filesOf(path.join(builtinDir(), 'prompts'), true)) {
    const prompt = readPrompt(file, 'packaged', readChunk);
    addDefinition(prompts, prompt);
    claimedPrompts.set(prompt.id, 'packaged');
  }

  for (const file of filesOf(path.join(builtinDir(), 'profiles'), true)) {
    const profile = readProfile(file, 'packaged', readChunk);
    addDefinition(profiles, profile);
    claimedProfiles.set(profile.id, 'packaged');
  }

  // The built-in ids are reserved: the profiles of the application are exactly
  // the ones the type of a profile names, and a missing one is a broken
  // installation rather than a catalog with a hole.
  const builtinIds = [...profiles.values()].filter((profile) => profile.builtin).map((p) => p.id);
  const reserved = BUILTIN_REVIEW_PROFILE_IDS as readonly string[];
  const missing = reserved.filter((id) => !builtinIds.includes(id));
  const extra = builtinIds.filter((id) => !reserved.includes(id));
  if (missing.length > 0 || extra.length > 0) {
    // A broken installation is not a problem of the catalog of the user: it
    // refuses the load, and every command that reads the catalog says so.
    throw new ReviewCatalogError(
      `the packaged profiles are not the built-in ones (missing: ${missing.join(', ') || 'none'}; unknown: ${extra.join(', ') || 'none'})`,
      path.join(builtinDir(), 'profiles'),
    );
  }

  if (options.includeUser !== false) {
    // The definitions of the user live under the home of the application, and
    // every directory between the two is checked: a link in the middle moves
    // them out of the home while every path of them still looks ordinary.
    const home = options.home ?? getAppDir();
    const profilesDir = userDirectory(home, getReviewProfilesDir(home), problems);
    const promptsDir = userDirectory(home, getReviewPromptsDir(home), problems);
    const profileFiles = profilesDir ? filesOf(profilesDir, false, problems) : [];
    const promptFiles = promptsDir ? filesOf(promptsDir, false, problems) : [];
    // The files are found first, and read afterwards: the identity of a file
    // is the identity it had when it was found.
    options.beforeRead?.();
    loadLayer({
      files: profileFiles,
      read: (file, claim) => readProfile(file, 'home', readChunk, claim),
      map: profiles,
      kind: 'profiles',
      policy: 'replace',
      ambiguous: new Set(),
      layer: 'home',
      claimed: claimedProfiles,
      problems,
    });
    // An untouched copy of a built-in definition of a format this version no
    // longer reads is not a definition of the user: it is the file an older
    // `review init` wrote, and the packaged definition is what it meant. The
    // file is left out of the layer — the packaged definition stays in its
    // place — and it is named, so `review init` brings it up to date and the
    // reader knows why the file they see is not the one that runs. A copy the
    // user edited is not in the table, and it stays theirs: the refusal names
    // the migration.
    const superseded = promptFiles.filter((file) => {
      let content: string;
      try {
        content = readDefinition(file, readChunk);
      } catch {
        // A file that cannot be read is no copy of a built-in definition: the
        // layer reads it and reports what is wrong with it.
        return false;
      }
      const copy = supersededPromptOf(file.path, content);
      if (!copy) return false;
      supersededPrompts.push({
        id: copy.id,
        source: file.path,
        version: copy.version,
        format: PROMPT_FORMAT_VERSION,
        replacement: path.basename(file.path),
      });
      return true;
    });
    const currentPromptFiles = promptFiles.filter((file) => !superseded.includes(file));
    loadLayer({
      files: currentPromptFiles,
      read: (file, claim) => readPrompt(file, 'home', readChunk, claim),
      map: prompts,
      kind: 'prompts',
      policy: 'replace',
      invalid: invalidPrompts,
      ambiguous: ambiguousPrompts,
      layer: 'home',
      claimed: claimedPrompts,
      problems,
    });
  }

  if (options.includeProject === true) {
    // The definitions of the repository live under its `.agents` directory.
    // A directory that is not inside a worktree has no project definitions,
    // and that is not a mistake.
    //
    // The layer is read only when the caller asks for it: a repository is not
    // the user, and the code that is reviewed must not be able to change the
    // instructions of the reviewers. The layer adds definitions and never
    // replaces one — the ids the trusted layers own stay theirs.
    const worktree = options.projectRoot ?? findWorktreeRoot(options.cwd ?? process.cwd());
    if (worktree) {
      const agents = projectDirectory(worktree, problems);
      const profilesDir = agents
        ? projectDirectoryOf(agents, getProjectReviewProfilesDir(worktree), problems)
        : undefined;
      const promptsDir = agents
        ? projectDirectoryOf(agents, getProjectReviewPromptsDir(worktree), problems)
        : undefined;
      const profileFiles = profilesDir ? filesOf(profilesDir, false, problems) : [];
      const promptFiles = promptsDir ? filesOf(promptsDir, false, problems) : [];
      options.beforeRead?.();
      // The ids the trusted layers own — **per namespace** and by the claim,
      // not by the definition: a profile and a prompt live in two namespaces,
      // and an id that a broken or an ambiguous file of the home owns stays
      // the id of the home — a repository may not take it over.
      const trustedProfiles = new Map(claimedProfiles);
      const trustedPrompts = new Map(claimedPrompts);
      const added: ReviewProjectAddition[] = [];
      const refused: ReviewProjectRefusal[] = [];
      loadLayer({
        files: profileFiles,
        read: (file, claim) => readProfile(file, 'project', readChunk, claim),
        map: profiles,
        kind: 'profiles',
        policy: 'add-only',
        trusted: trustedProfiles,
        ambiguous: new Set(),
        layer: 'project',
        problems,
        added,
        refused,
      });
      loadLayer({
        files: promptFiles,
        read: (file, claim) => readPrompt(file, 'project', readChunk, claim),
        map: prompts,
        kind: 'prompts',
        policy: 'add-only',
        trusted: trustedPrompts,
        ambiguous: ambiguousPrompts,
        layer: 'project',
        problems,
        added,
        refused,
      });
      project = {
        root: worktree,
        // An id that two files of the repository declared leaves the catalog —
        // the addition of it is dropped with it.
        added: added.filter((addition) =>
          addition.kind === 'profiles' ? profiles.has(addition.id) : prompts.has(addition.id),
        ),
        refused,
      };
    }
  }

  // The references between the definitions are resolved at the end: a profile
  // may name a prompt of any layer, and a prompt of a layer that was replaced
  // is not a prompt any more.
  resolveProfiles(profiles, prompts, problems, invalidPrompts, ambiguousPrompts);
  return {
    profiles: recordOf(orderProfiles(profiles)),
    prompts: recordOf(prompts),
    ...(supersededPrompts.length > 0 ? { superseded: deepFreeze(supersededPrompts) } : {}),
    ...(project ? { project } : {}),
  };
}

/**
 * The directory of the definitions of the user — absent when it is broken.
 *
 * A directory that cannot be read is a problem of the catalog and not a
 * crash of the loader: a validation run reports it, and the definitions it
 * holds are still read.
 */
function userDirectory(
  home: string,
  dir: string,
  problems: ReviewCatalogError[] | undefined,
): string | undefined {
  try {
    return userDefinitionDir(home, dir);
  } catch (error) {
    if (!problems) throw error;
    fail(problems, error);
    return undefined;
  }
}

/**
 * The `.agents` directory of a repository — absent when it is broken.
 */
function projectDirectory(
  worktree: string,
  problems: ReviewCatalogError[] | undefined,
): string | undefined {
  try {
    return projectAgentsDir(worktree);
  } catch (error) {
    if (!problems) throw error;
    fail(problems, error);
    return undefined;
  }
}

/**
 * The directory of the definitions of a repository — absent when it is broken.
 */
function projectDirectoryOf(
  agents: string,
  dir: string,
  problems: ReviewCatalogError[] | undefined,
): string | undefined {
  try {
    return projectDefinitionDir(agents, dir);
  } catch (error) {
    if (!problems) throw error;
    fail(problems, error);
    return undefined;
  }
}

/**
 * Load the catalog and every problem of it.
 *
 * The validation of a catalog is a report, not a run: it names every mistake
 * of every definition it found, and it never asks a model anything.
 */
export function inspectReviewCatalog(
  options: LoadReviewCatalogOptions = {},
): ReviewCatalogInspection {
  const errors: ReviewCatalogError[] = [];
  const catalog = loadReviewCatalog({ ...options, errors });
  return { catalog, errors };
}

/**
 * The profiles in the order the application knows them.
 *
 * The built-in profiles come first, in the order of the reserved ids — the
 * cheapest one first, the way the report and the command line name them —
 * and the profiles of the user come after them.
 */
function orderProfiles(
  profiles: Map<string, ReviewProfileDefinition>,
): Map<string, ReviewProfileDefinition> {
  const ordered = new Map<string, ReviewProfileDefinition>();
  for (const id of BUILTIN_REVIEW_PROFILE_IDS) {
    const profile = profiles.get(id);
    if (profile) ordered.set(id, profile);
  }
  for (const [id, profile] of profiles) {
    if (!ordered.has(id)) ordered.set(id, profile);
  }
  return ordered;
}

/**
 * The references between the definitions.
 *
 * A profile names the prompt of every stage it runs: a stage without a prompt
 * is a stage that cannot run, and a prompt of another stage is a mistake the
 * reader would not see.
 */
function resolveProfiles(
  profiles: Map<string, ReviewProfileDefinition>,
  prompts: Map<string, ReviewPromptDefinition>,
  problems?: ReviewCatalogError[],
  invalidPrompts?: Set<string>,
  ambiguousPrompts?: Set<string>,
): void {
  for (const profile of profiles.values()) {
    // Every problem of the profile is collected: a user who fixed one mistake
    // should not have to run the validator again to find the next one.
    const errors = resolveProfile(profile, prompts, invalidPrompts, ambiguousPrompts);
    if (errors.length === 0) continue;
    if (!problems) throw errors[0];
    for (const error of errors) problems.push(error);
    // A profile whose references do not resolve is not a profile: it leaves
    // the catalog, and the problem of it is reported. A catalog that holds
    // it would hand a caller a definition that cannot run.
    profiles.delete(profile.id);
  }
}

/**
 * The references of one profile — every problem of them.
 *
 * The problems are collected and not thrown one by one: a definition with two
 * broken references has two mistakes, and the doctor names both of them.
 */
function resolveProfile(
  profile: ReviewProfileDefinition,
  prompts: Map<string, ReviewPromptDefinition>,
  invalidPrompts?: Set<string>,
  ambiguousPrompts?: Set<string>,
): ReviewCatalogError[] {
  const errors: ReviewCatalogError[] = [];
  // Every reference the profile declares must be sound — also the ones of a
  // stage the profile does not run. A broken reference is a mistake nobody
  // would see: the stage is not read, the profile passes the loader, and
  // the reference breaks the day the profile runs that stage.
  for (const [stage, promptId] of Object.entries(profile.prompts)) {
    if (!promptId) continue;
    // The application owns some stages: a profile that names a prompt for
    // one of them asks the configuration to decide what the application
    // owns, and that is refused before anything is read.
    if (!isConfigurableStage(stage)) {
      errors.push(
        new ReviewCatalogError(
          `names a prompt for the stage "${stage}", which the application owns — that stage takes no prompt of its own`,
          profile.source,
        ),
      );
      continue;
    }
    const prompt = prompts.get(promptId);
    if (!prompt) {
      errors.push(
        new ReviewCatalogError(
          ambiguousPrompts?.has(promptId)
            ? `refers to the prompt "${promptId}" of the stage "${stage}", and that prompt is declared by more than one file`
            : invalidPrompts?.has(promptId)
              ? `refers to the prompt "${promptId}" of the stage "${stage}", and that prompt could not be read`
              : `refers to the prompt "${promptId}" of the stage "${stage}", and no such prompt is defined`,
          profile.source,
        ),
      );
      continue;
    }
    if (prompt.stage !== stage) {
      errors.push(
        new ReviewCatalogError(
          `refers to the prompt "${promptId}" for the stage "${stage}", and that prompt belongs to the stage "${prompt.stage}"`,
          profile.source,
        ),
      );
    }
  }

  // Every stage the profile runs must have a prompt of its own. The
  // application-owned stages are not among them: they carry no prompt, and
  // the application composes them.
  const stages: ReviewStageId[] = [...profile.coverage.roles];
  if (profile.coverage.assessment) stages.push('assessment');

  for (const stage of stages) {
    if (!profile.prompts[stage]) {
      errors.push(
        new ReviewCatalogError(
          `runs the stage "${stage}" and names no prompt for it`,
          profile.source,
        ),
      );
    }
  }

  // The gate of the verdict is owned by the application: a profile that
  // asks for changes on every unverified finding without running the
  // verification would judge findings that nobody checked.
  if (profile.coverage.settleEveryFinding && !profile.coverage.verification) {
    errors.push(
      new ReviewCatalogError(
        'asks for changes on every unverified finding but does not run the verification',
        profile.source,
      ),
    );
  }
  return errors;
}

/**
 * The instructions of a stage of a profile — the configured part of its prompt.
 *
 * The contract of the stage is not here: it belongs to the application and
 * `composeStagePrompt` adds it to whatever this returns. An application-owned
 * stage has no configured part at all, and this function does not take it.
 */
export function stageInstructions(
  catalog: ReviewCatalog,
  profileId: string,
  stage: ConfigurableReviewStageId,
): string {
  const profile = catalog.profiles[profileId];
  if (!profile) {
    throw new ReviewCatalogError(`the profile "${profileId}" is not defined`, 'catalog');
  }
  const promptId = profile.prompts[stage];
  if (!promptId) {
    throw new ReviewCatalogError(
      `the profile "${profileId}" names no prompt for the stage "${stage}"`,
      profile.source,
    );
  }
  const prompt = catalog.prompts[promptId];
  if (!prompt) {
    throw new ReviewCatalogError(`the prompt "${promptId}" is not defined`, profile.source);
  }
  return prompt.instructions;
}

/* ── the packaged catalog ────────────────────────────────────────────── */

let packaged: ReviewCatalog | undefined;

/**
 * The packaged catalog — the definitions of the application.
 *
 * It is read once: the definitions of a run are the definitions of the
 * invocation, and a file that changes under a running review does not change
 * the review.
 */
export function builtinReviewCatalog(): ReviewCatalog {
  if (!packaged) packaged = loadReviewCatalog({ includeUser: false, includeProject: false });
  return packaged;
}

/** The kinds of definitions the catalog holds. */
export type ReviewDefinitionKind = 'prompts' | 'profiles';

/** A packaged definition — the default of the application, byte for byte. */
export interface PackagedDefinition {
  /** The id of the definition — the name of its file. */
  id: string;
  /** The file it was read from. */
  file: string;
  /** Its content — the bytes the user edits. */
  content: string;
}

/**
 * The packaged definitions of a kind — the reset source of the catalog.
 *
 * They are the defaults of the application and the recovery of a home that
 * lost them: every `init` copies them, and every `reset` restores them.
 */
export function packagedDefinitions(kind: ReviewDefinitionKind): PackagedDefinition[] {
  return definitionFiles(path.join(builtinDir(), kind), true).map((file) => ({
    id: expectedId(file.path),
    file: file.path,
    content: readDefinition(file, readFileChunk),
  }));
}
