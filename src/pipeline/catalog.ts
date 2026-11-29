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

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import type { z } from 'zod';
import { getAppDir, getReviewProfilesDir, getReviewPromptsDir } from '../paths.js';
import {
  type ConfigurableReviewStageId,
  isConfigurableStage,
  REVIEW_STAGE_IDS,
  type ReviewStageId,
} from './prompts.js';
import { BUILTIN_REVIEW_PROFILE_IDS, REVIEW_ROLES, type ReviewProfileCoverage } from './types.js';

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

/** The version of the definitions this version reads. */
const DEFINITION_VERSION = 1;

/** The largest definition the loader reads — a prompt is text, not a payload. */
const MAX_DEFINITION_BYTES = 256 * 1024;

/** How much of a definition is read at once — the read is bounded, not the memory. */
const READ_CHUNK_BYTES = 64 * 1024;

/** The most aliases a document may expand — a billion laughs is not a config. */
const MAX_ALIAS_COUNT = 100;

/** The shape of an id — a name, never a path. */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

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

/** A prompt of the catalog — the configured instructions of a stage. */
export interface ReviewPromptDefinition {
  /** The id of the prompt — unique in the catalog. */
  id: string;
  /** The stage the prompt belongs to. */
  stage: ReviewStageId;
  /** The instructions of the stage — the part a definition owns. */
  instructions: string;
  /** The file the definition was read from. */
  source: string;
  /** Whether the definition is a packaged one. */
  builtin: boolean;
}

/** A profile of the catalog — the stages of a review and the gate of its verdict. */
export interface ReviewProfileDefinition {
  /** The id of the profile — unique in the catalog. */
  id: string;
  /** The one line that tells the reader what the profile is worth. */
  summary: string;
  /** What the profile runs and what its gate asks. */
  coverage: ReviewProfileCoverage;
  /** The prompt of every stage the profile runs. */
  prompts: Partial<Record<ReviewStageId, string>>;
  /** The file the definition was read from. */
  source: string;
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

/** The definitions of the application and of the user. */
export interface ReviewCatalog {
  /** The profiles of the catalog, by id. */
  readonly profiles: ReviewCatalogRecord<ReviewProfileDefinition>;
  /** The prompts of the catalog, by id. */
  readonly prompts: ReviewCatalogRecord<ReviewPromptDefinition>;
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

  const idSchema = z
    .string()
    .regex(ID_PATTERN, 'an id is a name in lowercase letters, digits and dashes');

  // A text that is only whitespace carries no instruction: it would be read
  // as an empty stage. The text itself is never trimmed — the instructions of
  // the application are byte for byte the ones that were packaged.
  const textSchema = (what: string) =>
    z
      .string()
      .min(1)
      .refine((text) => text.trim().length > 0, `${what} carry nothing but whitespace`);

  const promptSchema = z.strictObject({
    version: z.literal(DEFINITION_VERSION),
    id: idSchema,
    stage: z.enum(REVIEW_STAGE_IDS),
    instructions: textSchema('the instructions'),
  });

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
    version: z.literal(DEFINITION_VERSION),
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

  return { promptSchema, profileSchema };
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
 * The home of the application, resolved — the root of the definitions of the
 * user.
 *
 * The home itself may be reached through a link: a user may keep the data of
 * the application anywhere, and the link is the way they say so. The home is
 * therefore resolved, and the resolved home is the root the definitions are
 * compared with. A home that does not exist has no definitions.
 */
function resolvedHome(home: string): string | undefined {
  try {
    return realpathSync(home);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new ReviewCatalogError(`cannot be read — ${message(error)}`, home);
  }
}

/**
 * The directory of the definitions of the user, checked against the home.
 *
 * The home of the application is the boundary of the trust: the definitions
 * of the user live in it or nowhere. The check is done on every directory
 * between the two — the `review` directory and the `profiles` or `prompts`
 * directory — because a link in the middle moves the definitions out of the
 * home while every path of them still looks ordinary. A `review` that points
 * elsewhere is refused the way a `profiles` that points elsewhere is
 * refused.
 *
 * A directory that does not exist is not a mistake: the user has no
 * definition yet.
 */
function userDefinitionDir(home: string, dir: string): string | undefined {
  const root = resolvedHome(home);
  if (root === undefined) return undefined;

  const relative = path.relative(home, dir);
  if (!relative || relative.startsWith('..')) {
    throw new ReviewCatalogError('is not inside of the home of the application', dir);
  }

  let current = home;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    let stat: Stats;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw new ReviewCatalogError(`cannot be read — ${message(error)}`, current);
    }
    if (stat.isSymbolicLink()) {
      throw new ReviewCatalogError(
        'is a symbolic link — a definition directory may not point outside of the home of the application',
        current,
      );
    }
    if (!stat.isDirectory()) {
      throw new ReviewCatalogError('is not a directory', current);
    }
  }

  // The check above is on the path; this one is on the target of the path.
  // A directory that was replaced by a link between the two checks resolves
  // outside of the home, and it is refused here.
  let resolved: string;
  try {
    resolved = realpathSync(current);
  } catch (error) {
    throw new ReviewCatalogError(`cannot be read — ${message(error)}`, current);
  }
  if (!resolved.startsWith(root + path.sep)) {
    throw new ReviewCatalogError('points outside of the home of the application', current);
  }
  return current;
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
 * definition yet, and that is not a mistake. Everything else is a mistake:
 * a file that is not a definition, a name that is not an id, a link that
 * points outside of the directory.
 */
function definitionFiles(dir: string, required: boolean): DefinitionFile[] {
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
    if (extension !== '.yaml' && extension !== '.yml') {
      throw new ReviewCatalogError('is not a review definition (only .yaml and .yml are)', file);
    }
    const stem = entry.slice(0, entry.length - extension.length);
    if (!ID_PATTERN.test(stem)) {
      throw new ReviewCatalogError(`has the name "${stem}", which is not a valid id`, file);
    }
    let resolved: string;
    try {
      resolved = realpathSync(file);
    } catch (error) {
      throw new ReviewCatalogError(`cannot be read — ${message(error)}`, file);
    }
    if (!resolved.startsWith(root + path.sep)) {
      throw new ReviewCatalogError('points outside of its directory', file);
    }
    let stat: Stats;
    try {
      stat = statSync(resolved);
    } catch (error) {
      throw new ReviewCatalogError(`cannot be read — ${message(error)}`, file);
    }
    if (!stat.isFile()) {
      throw new ReviewCatalogError('is not a regular file', file);
    }
    files.push({ path: file, dev: stat.dev, ino: stat.ino });
  }
  return files;
}

/** The bytes of nothing — the last call of the decoder. */
const EMPTY = Buffer.alloc(0);

/**
 * Decode a chunk of the bytes of a definition.
 *
 * A definition is UTF-8, and a byte that is not is a broken file, not a
 * character: the loader refuses it by name instead of quietly replacing it
 * with a mark that nobody wrote. The decoder is strict, and it keeps the
 * tail of a character that a chunk split in two.
 */
function decode(decoder: TextDecoder, chunk: Buffer, streaming: boolean, file: string): string {
  try {
    return decoder.decode(chunk, { stream: streaming });
  } catch (error) {
    throw new ReviewCatalogError(`is not valid UTF-8 — ${message(error)}`, file);
  }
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
  let handle: number;
  try {
    handle = openSync(file.path, fsConstants.O_RDONLY);
  } catch (error) {
    throw new ReviewCatalogError(`cannot be read — ${message(error)}`, file.path);
  }
  try {
    const stat = fstatSync(handle);
    if (!stat.isFile()) {
      throw new ReviewCatalogError('is not a regular file', file.path);
    }
    if (stat.dev !== file.dev || stat.ino !== file.ino) {
      throw new ReviewCatalogError('was replaced while it was being read', file.path);
    }
    if (stat.size > MAX_DEFINITION_BYTES) {
      throw new ReviewCatalogError(
        `is larger than the limit of ${MAX_DEFINITION_BYTES} bytes`,
        file.path,
      );
    }
    // The bytes are decoded as they come, and never collected: the loader
    // holds one chunk of them at a time. The decoder keeps the bytes of a
    // character that a chunk split in two, so a multibyte character is
    // decoded whole.
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let text = '';
    let total = 0;
    const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    while (true) {
      // Never read past the limit: the file may have grown since it was
      // measured, and the loader must not hold more than it promises.
      const wanted = Math.min(buffer.length, MAX_DEFINITION_BYTES + 1 - total);
      if (wanted <= 0) {
        throw new ReviewCatalogError(
          `is larger than the limit of ${MAX_DEFINITION_BYTES} bytes`,
          file.path,
        );
      }
      const read = readChunk(
        handle,
        wanted === buffer.length ? buffer : buffer.subarray(0, wanted),
      );
      if (read <= 0) break;
      total += read;
      if (total > MAX_DEFINITION_BYTES) {
        throw new ReviewCatalogError(
          `is larger than the limit of ${MAX_DEFINITION_BYTES} bytes`,
          file.path,
        );
      }
      text += decode(decoder, buffer.subarray(0, read), true, file.path);
    }
    return text + decode(decoder, EMPTY, false, file.path);
  } finally {
    closeSync(handle);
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
function validate<T extends z.ZodType>(schema: T, value: unknown, file: string): z.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues = result.error.issues.map(
    (issue) => `${issue.path.join('.') || '(the document)'}: ${issue.message}`,
  );
  throw new ReviewCatalogError(`does not match the schema — ${issues.join('; ')}`, file);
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
 * The ids that more than one file declares.
 *
 * An id that two files claim is ambiguous: the catalog cannot say which of
 * them the user meant, and a definition that runs one of them runs a
 * configuration nobody wrote. The ids of the application are reserved: a file
 * of the user that carries one of them is a collision with a definition that
 * exists and not an ambiguity — the definition of the application keeps the
 * id, and the file of the user is refused.
 */
function ambiguousIds(claims: Claims, builtin: ReadonlySet<string>): Set<string> {
  const ambiguous = new Set<string>();
  for (const [id, sources] of claims) {
    if (sources.length > 1 && !builtin.has(id)) ambiguous.add(id);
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
    return definitionFiles(dir, required);
  } catch (error) {
    if (!problems) throw error;
    fail(problems, error);
    return [];
  }
}

/** A definition that carries an id another definition already carries. */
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
  builtin: boolean,
  readChunk: DefinitionChunkReader,
  claim?: (id: string, source: string) => void,
): ReviewPromptDefinition {
  const parsed = validate(schemas().promptSchema, parseDefinition(file, readChunk), file.path);
  // The id is claimed as soon as the document is understood: a file that is
  // refused after this — a name that does not match the id, a stage the
  // application owns — still declares the id it carries.
  claim?.(parsed.id, file.path);
  if (!isConfigurableStage(parsed.stage)) {
    throw new ReviewCatalogError(
      `names the stage "${parsed.stage}", which the application owns — that stage takes no prompt of its own`,
      file.path,
    );
  }
  const prompt: ReviewPromptDefinition = {
    id: parsed.id,
    stage: parsed.stage,
    instructions: parsed.instructions,
    source: file.path,
    builtin,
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
  builtin: boolean,
  readChunk: DefinitionChunkReader,
  claim?: (id: string, source: string) => void,
): ReviewProfileDefinition {
  const parsed = validate(schemas().profileSchema, parseDefinition(file, readChunk), file.path);
  claim?.(parsed.id, file.path);
  const profile: ReviewProfileDefinition = {
    id: parsed.id,
    summary: parsed.summary,
    coverage: parsed.coverage as ReviewProfileCoverage,
    prompts: parsed.prompts as Partial<Record<ReviewStageId, string>>,
    source: file.path,
    builtin,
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
 * Load the catalog of the review definitions.
 *
 * The packaged definitions are loaded first: their ids are reserved, and a
 * definition of the user that carries one of them is a collision and not an
 * override — the error names both files.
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
  // The ids every file claims: a file that is refused still claims the id it
  // declares, and an id that two files claim is ambiguous.
  const profileClaims: Claims = new Map();
  const promptClaims: Claims = new Map();
  const claimProfile = claimer(profileClaims);
  const claimPrompt = claimer(promptClaims);
  const readChunk = options.readChunk ?? readFileChunk;

  // The packaged definitions are the ones every review uses: a broken one is a
  // broken installation, and it is not tolerated like a broken file of the
  // user. The directory of the application is read or the load refuses.
  for (const file of filesOf(path.join(builtinDir(), 'prompts'), true)) {
    addDefinition(prompts, readPrompt(file, true, readChunk, claimPrompt));
  }
  const builtinPromptIds = new Set(prompts.keys());

  for (const file of filesOf(path.join(builtinDir(), 'profiles'), true)) {
    addDefinition(profiles, readProfile(file, true, readChunk, claimProfile));
  }
  const builtinProfileIds = new Set(profiles.keys());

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
    for (const file of profileFiles) {
      try {
        addDefinition(profiles, readProfile(file, false, readChunk, claimProfile));
      } catch (error) {
        fail(problems, error);
      }
    }
    for (const file of promptFiles) {
      try {
        addDefinition(prompts, readPrompt(file, false, readChunk, claimPrompt));
      } catch (error) {
        fail(problems, error);
        invalidPrompts.add(expectedId(file.path));
      }
    }
  }

  // An id that more than one file declares is ambiguous: the catalog cannot
  // say which of them the user meant. The definition of such an id leaves the
  // catalog — a profile that refers to it is refused, and a run that asks for
  // it is refused — while a definition that is broken and that nobody uses
  // stays tolerated.
  const ambiguousProfiles = ambiguousIds(profileClaims, builtinProfileIds);
  const ambiguousPrompts = ambiguousIds(promptClaims, builtinPromptIds);
  dropAmbiguous(profiles, profileClaims, ambiguousProfiles, problems);
  dropAmbiguous(prompts, promptClaims, ambiguousPrompts, problems);

  resolveProfiles(profiles, prompts, problems, invalidPrompts, ambiguousPrompts);
  return { profiles: recordOf(orderProfiles(profiles)), prompts: recordOf(prompts) };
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
    try {
      resolveProfile(profile, prompts, invalidPrompts, ambiguousPrompts);
    } catch (error) {
      fail(problems, error);
      // A profile whose references do not resolve is not a profile: it leaves
      // the catalog, and the problem of it is reported. A catalog that holds
      // it would hand a caller a definition that cannot run.
      profiles.delete(profile.id);
    }
  }
}

/** The references of one profile — every one of them, or none. */
function resolveProfile(
  profile: ReviewProfileDefinition,
  prompts: Map<string, ReviewPromptDefinition>,
  invalidPrompts?: Set<string>,
  ambiguousPrompts?: Set<string>,
): void {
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
      throw new ReviewCatalogError(
        `names a prompt for the stage "${stage}", which the application owns — that stage takes no prompt of its own`,
        profile.source,
      );
    }
    const prompt = prompts.get(promptId);
    if (!prompt) {
      throw new ReviewCatalogError(
        ambiguousPrompts?.has(promptId)
          ? `refers to the prompt "${promptId}" of the stage "${stage}", and that prompt is declared by more than one file`
          : invalidPrompts?.has(promptId)
            ? `refers to the prompt "${promptId}" of the stage "${stage}", and that prompt could not be read`
            : `refers to the prompt "${promptId}" of the stage "${stage}", and no such prompt is defined`,
        profile.source,
      );
    }
    if (prompt.stage !== stage) {
      throw new ReviewCatalogError(
        `refers to the prompt "${promptId}" for the stage "${stage}", and that prompt belongs to the stage "${prompt.stage}"`,
        profile.source,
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
      throw new ReviewCatalogError(
        `runs the stage "${stage}" and names no prompt for it`,
        profile.source,
      );
    }
  }

  // The gate of the verdict is owned by the application: a profile that
  // asks for changes on every unverified finding without running the
  // verification would judge findings that nobody checked.
  if (profile.coverage.settleEveryFinding && !profile.coverage.verification) {
    throw new ReviewCatalogError(
      'asks for changes on every unverified finding but does not run the verification',
      profile.source,
    );
  }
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
  if (!packaged) packaged = loadReviewCatalog({ includeUser: false });
  return packaged;
}
