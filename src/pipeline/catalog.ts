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

import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { z } from 'zod';
import { getReviewProfilesDir, getReviewPromptsDir } from '../paths.js';
import {
  type ConfigurableReviewStageId,
  isConfigurableStage,
  REVIEW_STAGE_IDS,
  type ReviewStageId,
} from './prompts.js';
import { BUILTIN_REVIEW_PROFILE_IDS, type ReviewProfileCoverage } from './types.js';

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

/** The most aliases a document may expand — a billion laughs is not a config. */
const MAX_ALIAS_COUNT = 100;

/** The shape of an id — a name, never a path. */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** The reviewer roles — the stages a profile can run. */
const REVIEW_ROLES = ['correctness', 'architecture', 'tests'] as const;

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

  const promptSchema = z.strictObject({
    version: z.literal(DEFINITION_VERSION),
    id: idSchema,
    stage: z.enum(REVIEW_STAGE_IDS),
    instructions: z.string().min(1),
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
    summary: z.string().min(1),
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
 * The definition files of a directory.
 *
 * A directory that does not exist is an empty catalog — the user has no
 * definition yet, and that is not a mistake. Everything else is a mistake:
 * a file that is not a definition, a name that is not an id, a link that
 * points outside of the directory.
 */
function definitionFiles(dir: string, required: boolean): string[] {
  // The directory itself may not be a link. A link would make the trusted
  // root a directory outside of the home of the application, and the boundary
  // the loader holds would be a fiction: the files of the user would live
  // wherever the link points. The definitions of the user live in the home of
  // the application or nowhere.
  let linked: boolean;
  try {
    linked = lstatSync(dir).isSymbolicLink();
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

  const files: string[] = [];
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
    if (!statSync(resolved).isFile()) {
      throw new ReviewCatalogError('is not a regular file', file);
    }
    files.push(file);
  }
  return files;
}

/** The text of a definition — bounded, because a definition is text. */
function readDefinition(file: string): string {
  if (statSync(file).size > MAX_DEFINITION_BYTES) {
    throw new ReviewCatalogError(`is larger than the limit of ${MAX_DEFINITION_BYTES} bytes`, file);
  }
  return readFileSync(file, 'utf8');
}

/**
 * The value of a definition file.
 *
 * One document, no duplicate keys, no tags the application does not know:
 * a definition is a plain mapping, and everything else is either a mistake or
 * an attempt to run something.
 */
function parseDefinition(file: string): unknown {
  const documents = yaml().parseAllDocuments(readDefinition(file), { uniqueKeys: true });
  if (documents.length !== 1) {
    throw new ReviewCatalogError(
      `holds ${documents.length} documents — a definition holds exactly one`,
      file,
    );
  }
  const document = documents[0];
  const problems = [...document.errors, ...document.warnings];
  if (problems.length > 0) {
    throw new ReviewCatalogError(
      `is not valid YAML — ${problems.map((problem) => problem.message.split('\n')[0]).join('; ')}`,
      file,
    );
  }
  try {
    return document.toJS({ maxAliasCount: MAX_ALIAS_COUNT });
  } catch (error) {
    // The aliases of a document are a resource, not a convenience: a document
    // that expands too many of them is refused, and it is refused by name.
    throw new ReviewCatalogError(`cannot be read — ${message(error)}`, file);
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
   * The pipeline reads the packaged definitions only: a profile of the user
   * cannot be executed yet, and a broken file of the user must not break a
   * review of the built-in profiles.
   */
  includeUser?: boolean;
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
function readPrompt(file: string, builtin: boolean): ReviewPromptDefinition {
  const parsed = validate(schemas().promptSchema, parseDefinition(file), file);
  if (!isConfigurableStage(parsed.stage)) {
    throw new ReviewCatalogError(
      `names the stage "${parsed.stage}", which the application owns — that stage takes no prompt of its own`,
      file,
    );
  }
  const prompt: ReviewPromptDefinition = {
    id: parsed.id,
    stage: parsed.stage,
    instructions: parsed.instructions,
    source: file,
    builtin,
  };
  if (prompt.id !== expectedId(file)) {
    throw new ReviewCatalogError(
      `has the id "${prompt.id}", but the file is named "${expectedId(file)}"`,
      file,
    );
  }
  return prompt;
}

/** A profile definition, read from a file. */
function readProfile(file: string, builtin: boolean): ReviewProfileDefinition {
  const parsed = validate(schemas().profileSchema, parseDefinition(file), file);
  const profile: ReviewProfileDefinition = {
    id: parsed.id,
    summary: parsed.summary,
    coverage: parsed.coverage as ReviewProfileCoverage,
    prompts: parsed.prompts as Partial<Record<ReviewStageId, string>>,
    source: file,
    builtin,
  };
  if (profile.id !== expectedId(file)) {
    throw new ReviewCatalogError(
      `has the id "${profile.id}", but the file is named "${expectedId(file)}"`,
      file,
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
  const prompts = new Map<string, ReviewPromptDefinition>();
  const profiles = new Map<string, ReviewProfileDefinition>();

  for (const file of definitionFiles(path.join(builtinDir(), 'prompts'), true)) {
    addDefinition(prompts, readPrompt(file, true));
  }

  for (const file of definitionFiles(path.join(builtinDir(), 'profiles'), true)) {
    addDefinition(profiles, readProfile(file, true));
  }

  // The built-in ids are reserved: the profiles of the application are exactly
  // the ones the type of a profile names, and a missing one is a broken
  // installation rather than a catalog with a hole.
  const builtinIds = [...profiles.values()].filter((profile) => profile.builtin).map((p) => p.id);
  const reserved = BUILTIN_REVIEW_PROFILE_IDS as readonly string[];
  const missing = reserved.filter((id) => !builtinIds.includes(id));
  const extra = builtinIds.filter((id) => !reserved.includes(id));
  if (missing.length > 0 || extra.length > 0) {
    throw new ReviewCatalogError(
      `the packaged profiles are not the built-in ones (missing: ${missing.join(', ') || 'none'}; unknown: ${extra.join(', ') || 'none'})`,
      path.join(builtinDir(), 'profiles'),
    );
  }

  if (options.includeUser !== false) {
    const home = options.home;
    for (const file of definitionFiles(getReviewProfilesDir(home), false)) {
      addDefinition(profiles, readProfile(file, false));
    }
    for (const file of definitionFiles(getReviewPromptsDir(home), false)) {
      addDefinition(prompts, readPrompt(file, false));
    }
  }

  resolveProfiles(profiles, prompts);
  return { profiles: recordOf(orderProfiles(profiles)), prompts: recordOf(prompts) };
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
): void {
  for (const profile of profiles.values()) {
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
          `refers to the prompt "${promptId}" of the stage "${stage}", and no such prompt is defined`,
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
