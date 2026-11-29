/**
 * The cost/coverage profiles of a review.
 *
 * A profile selects the **stages** of the pipeline and the **gate** of the
 * verdict. It never changes a stage: the prompts, the schema and the
 * verification are the same under every profile, and no profile merges two
 * reviewer roles into one prompt.
 *
 * The definitions themselves live in the catalog — the packaged YAML of the
 * application (`src/pipeline/builtin/profiles`) — and this module publishes
 * them as the frozen values the package promises.
 *
 * The model-backed stages dominate the latency of a review
 * (`docs/review-pipeline.md`), and the context collection is negligible: a
 * cheaper profile omits model work, and says so — it never shortcuts a stage
 * it still runs.
 */

import path from 'node:path';
import {
  builtinReviewCatalog,
  type ReviewCatalog,
  type ReviewCatalogError,
  type ReviewProfileDefinition,
} from './catalog.js';
import {
  BUILTIN_REVIEW_PROFILE_IDS,
  type ReviewProfile,
  type ReviewProfileCoverage,
} from './types.js';

/**
 * The profiles, from the cheapest to the most demanding.
 *
 * Frozen for the same reason the coverage map is: it is exported, and it is
 * what `isReviewProfile` validates against. A consumer that pushed a name into
 * it would make the validation accept a profile the coverage map does not
 * have, and the first review of that name would crash on the missing coverage.
 *
 * The names are the ones the application reserves: a definition of the user
 * adds a name of its own and never shadows one of them.
 */
export const REVIEW_PROFILES: readonly ReviewProfile[] = Object.freeze([
  ...BUILTIN_REVIEW_PROFILE_IDS,
]);

/** The profile of a review that names none — today's full review. */
export const DEFAULT_REVIEW_PROFILE: ReviewProfile = 'standard';

/**
 * The coverage of one of the built-in profiles — read from the catalog.
 *
 * The catalog is read on the first access, not when this module is imported:
 * a command that never runs a review must not pay for reading the packaged
 * definitions.
 */
function coverageOfBuiltin(id: ReviewProfile): Readonly<ReviewProfileCoverage> {
  const profile = builtinReviewCatalog().profiles[id];
  if (!profile) {
    throw new Error(`The built-in review profile "${id}" is missing from the catalog`);
  }
  // The coverage is frozen in the catalog: it enters the catalog frozen, and
  // the catalog hands out frozen definitions.
  return profile.coverage;
}

/**
 * The coverage of every profile.
 *
 * `deep` and `critical` add no stage on purpose: the pipeline has no further
 * reviewer pass that would not repeat a role or turn a retry into a "second
 * review" — they raise the gate instead, so that no hypothesis leaves the
 * review unsettled. `critical` additionally requires the governing Issue: a
 * change nobody wrote the requirements for cannot be judged critically.
 *
 * The map is **frozen**, and it is exported: these are the gates the review
 * promises, and a caller of the package that could rewrite one would be able
 * to weaken the gate of every later run in the process while the report still
 * claims the profile it was told. Read it; do not edit what you are given.
 *
 * Every value is frozen in the same way, and every value is read on its first
 * access — the getter is what reads the catalog, and what it returns is the
 * frozen coverage of the profile.
 */
export const REVIEW_PROFILE_COVERAGE: Readonly<
  Record<ReviewProfile, Readonly<ReviewProfileCoverage>>
> = Object.freeze(
  BUILTIN_REVIEW_PROFILE_IDS.reduce(
    (map, id) => {
      Object.defineProperty(map, id, {
        enumerable: true,
        get: () => coverageOfBuiltin(id),
      });
      return map;
    },
    {} as Record<ReviewProfile, Readonly<ReviewProfileCoverage>>,
  ),
);

/** Whether a value names a profile. */
export function isReviewProfile(value: string): value is ReviewProfile {
  return (REVIEW_PROFILES as readonly string[]).includes(value);
}

/**
 * The profile a record names, when this version knows it.
 *
 * A record arrives from outside the type system: another version wrote it, or
 * a hand edited it. Three cases, and they do not mean the same thing:
 *
 * - **absent** — a record from before the profiles existed, and it ran the
 *   full review: `standard`, and named so.
 * - **known** — its own profile.
 * - **unknown** — a name this version cannot read, which may be a cheaper
 *   profile of a newer version. It stays `undefined`: reading it as `standard`
 *   would present a review of unknown coverage as the full review.
 *
 * The live pipeline refuses an unknown name outright (see `runReviewPipeline`).
 */
export function knownProfile(profile: string | undefined): ReviewProfile | undefined {
  if (profile === undefined) return DEFAULT_REVIEW_PROFILE;
  return isReviewProfile(profile) ? profile : undefined;
}

/** The coverage of one of the four profiles of this version — read-only. */
export function coverageOf(profile: ReviewProfile): Readonly<ReviewProfileCoverage> {
  return REVIEW_PROFILE_COVERAGE[profile];
}

/**
 * The gate of a verdict — the semantics of the application.
 *
 * The coverage of a profile says what runs and how strict the gate is; the
 * gate itself belongs to the application: what a confirmed, a rejected and an
 * unverified finding mean is never a decision of a definition.
 */
export interface ReviewGate {
  /** Whether a run of the profile may approve a change at all. */
  mayApprove: boolean;
  /** Whether a finding nobody settled asks for changes, whatever its severity. */
  settleEveryFinding: boolean;
  /** Whether the change must have the Issue that governs it. */
  requiresIssue: boolean;
}

/**
 * The gate of a coverage — the fields of a profile mapped onto the semantics
 * of the application.
 *
 * A profile that does not verify the findings may not approve a change: the
 * findings it holds are hypotheses, and nothing settled them. The mapping is
 * here, and not in the definition, so that no configuration can widen the
 * gate of a verdict.
 */
export function gateOf(coverage: Readonly<ReviewProfileCoverage>): ReviewGate {
  return {
    mayApprove: coverage.verification,
    settleEveryFinding: coverage.settleEveryFinding,
    requiresIssue: coverage.requiresIssue,
  };
}

/**
 * The profile a run of an unknown name is refused with.
 *
 * A typo must not quietly become the full review any more than it may become
 * a cheap one: the pipeline names the value and the profiles it accepts. The
 * list is the one of the catalog, so a profile of the user is named with the
 * profiles of the application.
 */
export function invalidProfileError(
  value: unknown,
  available: readonly string[] = REVIEW_PROFILES,
): Error {
  return new Error(
    `Unknown review profile: ${JSON.stringify(value)} (expected one of: ${available.join(', ')})`,
  );
}

/**
 * The profile a run names — resolved against the catalog.
 *
 * A profile that is not in the catalog is one of two mistakes, and they are
 * not the same mistake: an id nobody defined, or a definition that could not
 * be read. The first one names the profiles the catalog knows; the second one
 * names the file and the problem of it — a user who fixed that file gets a
 * review, and a user who misspelled an id gets the list of the ids.
 *
 * The problems of the catalog are the ones of the files that could not be
 * read: the id of a definition is the name of its file, and a problem that is
 * about a file of that name is the problem of that profile.
 */
export function resolveCatalogProfile(
  catalog: ReviewCatalog,
  profileId: string,
  errors: readonly ReviewCatalogError[] = [],
): ReviewProfileDefinition {
  const definition = catalog.profiles[profileId];
  if (definition) return definition;
  const broken = errors.find((error) => definitionIdOf(error.source) === profileId);
  if (broken) throw broken;
  throw invalidProfileError(profileId, Object.keys(catalog.profiles));
}

/**
 * The id a definition file carries — the name of the file without its
 * extension.
 *
 * A source that is not a file (`catalog`) carries no id.
 */
function definitionIdOf(source: string): string | undefined {
  const name = path.basename(source);
  if (name === source) return undefined;
  const extension = path.extname(name);
  return extension ? name.slice(0, name.length - extension.length) : name;
}

/**
 * What a profile covers, in one line — the omitted stages are named.
 *
 * A reader of the report has to know what the verdict is worth: a quick run
 * that found nothing has not approved the change, and the line says why.
 */
export function profileCoverage(profile: ReviewProfile): string {
  const catalog = builtinReviewCatalog();
  return (
    catalog.profiles[profile]?.summary ?? catalog.profiles[DEFAULT_REVIEW_PROFILE]?.summary ?? ''
  );
}
