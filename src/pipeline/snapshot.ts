/**
 * The snapshot of the configuration a review run used.
 *
 * A profile is a name, and a name does not identify the definitions it was
 * built from: the YAML of the user changes, and a run of last week used
 * instructions that no longer exist. The snapshot is the answer to "what did
 * this run actually ask for" — the profile, its stages, the exact text of
 * every prompt — with a hash that changes when any of it changes.
 *
 * The snapshot is resolved **once**, before the first request of the run, and
 * it is frozen: a definition that changes under a running review does not
 * change the review.
 */

import { createHash } from 'node:crypto';
import {
  layerLabel,
  type ReviewCatalog,
  ReviewCatalogError,
  type ReviewPromptDefinition,
} from './catalog.js';
import type { ReviewStageId } from './prompts.js';
import { type ReviewStageKind, resolveReviewProfile } from './stages.js';
import type { ReviewDefinitionLayer, ReviewProfileCoverage, ReviewRole } from './types.js';

/** The version of the schema of the definitions this version reads. */
export const DEFINITION_VERSION = 1;

/**
 * The canonical form of a value — the form two equal definitions share.
 *
 * The keys are sorted and the undefined values are dropped, so a definition
 * that is written in another order, or with a key that holds nothing, hashes
 * like the definition it is equal to.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, held]) => held !== undefined)
      .sort(([first], [second]) => (first < second ? -1 : first > second ? 1 : 0));
    return `{${entries.map(([key, held]) => `${JSON.stringify(key)}:${canonicalJson(held)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The SHA-256 of a text — the identity of a definition. */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex');
}

/** A stage of the resolved pipeline, as a run used it. */
export interface ReviewSnapshotStage {
  /** The id of the stage in the record of the run. */
  readonly id: string;
  /** The kind of the stage — the handler that runs it. */
  readonly kind: ReviewStageKind;
  /** The role of a reviewer pass. */
  readonly role?: ReviewRole;
  /** The prompt of the stage, when it has one. */
  readonly promptId?: string;
}

/** A prompt of the catalog, as a run used it. */
export interface ReviewSnapshotPrompt {
  /** The id of the prompt. */
  readonly id: string;
  /** The stage the prompt belongs to. */
  readonly stage: ReviewStageId;
  /** The exact instructions the stage was asked with. */
  readonly instructions: string;
  /** The SHA-256 of the definition of the prompt. */
  readonly hash: string;
  /** Whether the prompt is a packaged one. */
  readonly builtin: boolean;
  /**
   * The layer the prompt was read in.
   *
   * Additive: a snapshot of an older version carries none, and it is read as
   * the layer its `builtin` flag names.
   */
  readonly layer?: ReviewDefinitionLayer;
  /** The file the prompt was read from. */
  readonly source: string;
}

/**
 * The layer of the repository — what it added and what it was not allowed to replace.
 *
 * Additive: a snapshot of an older version carries none, and it is read as
 * "the layer of the repository was not read".
 */
export interface ReviewSnapshotProject {
  /** The worktree whose `.agents` directory was read. */
  readonly root: string;
  /**
   * The definitions the repository added — the id and the kind of each.
   *
   * The kind is carried with the id: a profile and a prompt live in two
   * namespaces, and a repository may add both of the same id.
   */
  readonly added: readonly { readonly id: string; readonly kind: string }[];
  /** The definitions the repository was not allowed to add. */
  readonly refused: readonly {
    readonly id: string;
    readonly kind: string;
    readonly owner?: string;
    readonly reason: string;
  }[];
}

/** The resolved configuration of a run — its profile, its stages, its prompts. */
export interface ReviewDefinitionSnapshot {
  /** The version of the schema of the definitions. */
  readonly version: number;
  /** The id of the profile. */
  readonly profileId: string;
  /** The one line that tells the reader what the profile is worth. */
  readonly summary: string;
  /** Whether the profile is a packaged one. */
  readonly builtin: boolean;
  /**
   * The layer the profile was read in.
   *
   * Additive: a snapshot of an older version carries none, and it is read as
   * the layer its `builtin` flag names.
   */
  readonly layer?: ReviewDefinitionLayer;
  /** The file the profile was read from. */
  readonly source: string;
  /** The SHA-256 of the definition of the profile. */
  readonly profileHash: string;
  /** What the profile runs and what its gate asks. */
  readonly coverage: ReviewProfileCoverage;
  /** The stages of the run, in the order they run. */
  readonly stages: readonly ReviewSnapshotStage[];
  /** The prompts of the run, in the order of the stages. */
  readonly prompts: readonly ReviewSnapshotPrompt[];
  /**
   * The layer of the repository — absent when it was not read.
   *
   * Additive: a snapshot of an older version carries none, and it is read as
   * "the definitions of the repository were not read".
   */
  readonly project?: ReviewSnapshotProject;
  /** The SHA-256 of the canonical resolved pipeline. */
  readonly hash: string;
}

/** The hash of a prompt definition — the identity of its instructions. */
export function hashOfPrompt(prompt: ReviewPromptDefinition): string {
  return sha256(
    canonicalJson({
      id: prompt.id,
      stage: prompt.stage,
      instructions: prompt.instructions,
    }),
  );
}

/**
 * Resolve a profile of the catalog into the snapshot of a run.
 *
 * The stages are the stages of the plan — the order is the one of the
 * application, never the one of a file — and the prompts are the ones the
 * stages ask with. A profile that names a prompt that is not there is refused
 * here, before the first request of the run.
 */
export function buildDefinitionSnapshot(
  catalog: ReviewCatalog,
  profileId: string,
): ReviewDefinitionSnapshot {
  const profile = catalog.profiles[profileId];
  if (!profile) {
    throw new ReviewCatalogError(`the profile "${profileId}" is not defined`, 'catalog');
  }
  const plan = resolveReviewProfile(catalog, profileId);

  const stages: ReviewSnapshotStage[] = plan.stages.map((stage) =>
    // Every stage is frozen on its own: the snapshot is a value, and a value
    // that a consumer could rewrite in place is not the snapshot of the run.
    Object.freeze({
      id: stage.id,
      kind: stage.kind,
      ...(stage.kind === 'reviewer' ? { role: stage.role } : {}),
      ...(stage.kind === 'reviewer' || stage.kind === 'assessment'
        ? { promptId: profile.prompts[stage.kind === 'reviewer' ? stage.role : 'assessment'] }
        : {}),
    }),
  );

  const prompts: ReviewSnapshotPrompt[] = [];
  const seen = new Set<string>();
  for (const stage of stages) {
    const promptId = stage.promptId;
    if (!promptId || seen.has(promptId)) continue;
    seen.add(promptId);
    const prompt = catalog.prompts[promptId];
    if (!prompt) {
      throw new ReviewCatalogError(
        `the prompt "${promptId}" of the stage "${stage.id}" is not defined`,
        profile.source,
      );
    }
    prompts.push(
      Object.freeze({
        id: prompt.id,
        stage: prompt.stage,
        instructions: prompt.instructions,
        hash: hashOfPrompt(prompt),
        builtin: prompt.builtin,
        layer: layerLabel(prompt.layer),
        source: prompt.source,
      }),
    );
  }

  // The coverage of the snapshot is a value of its own: a copy of the one of
  // the catalog, frozen with its roles. The snapshot does not share a mutable
  // object with the catalog it was resolved from.
  const coverage: ReviewProfileCoverage = Object.freeze({
    ...profile.coverage,
    roles: Object.freeze([...profile.coverage.roles]),
  });

  const profileHash = sha256(
    canonicalJson({
      id: profile.id,
      summary: profile.summary,
      coverage,
      prompts: profile.prompts,
    }),
  );

  // The hash of the pipeline is the hash of what the run asks for: its
  // stages, their order and the prompts they carry. The summary is not part
  // of it — a profile that is described differently runs exactly the same
  // stages.
  const hash = sha256(
    canonicalJson({
      profileId: profile.id,
      coverage,
      stages: stages.map((stage) => ({
        id: stage.id,
        kind: stage.kind,
        ...(stage.role ? { role: stage.role } : {}),
        ...(stage.promptId ? { promptId: stage.promptId } : {}),
      })),
      prompts: prompts.map((prompt) => ({ id: prompt.id, hash: prompt.hash })),
    }),
  );

  return Object.freeze({
    version: DEFINITION_VERSION,
    profileId: profile.id,
    summary: profile.summary,
    builtin: profile.builtin,
    layer: layerLabel(profile.layer),
    source: profile.source,
    profileHash,
    coverage,
    stages: Object.freeze(stages),
    prompts: Object.freeze(prompts),
    ...(catalog.project
      ? {
          project: Object.freeze({
            root: catalog.project.root,
            added: Object.freeze(
              catalog.project.added.map((addition) =>
                Object.freeze({ id: addition.id, kind: addition.kind }),
              ),
            ),
            refused: Object.freeze(
              catalog.project.refused.map((refusal) =>
                Object.freeze({
                  id: refusal.id,
                  kind: refusal.kind,
                  ...(refusal.owner ? { owner: layerLabel(refusal.owner) } : {}),
                  reason: refusal.reason,
                }),
              ),
            ),
          }),
        }
      : {}),
    hash,
  });
}
