/**
 * The stages of a review — the typed, declarative plan of a run.
 *
 * A profile of the catalog says which stages run and how strict the gate of
 * the verdict is; the **plan** says which stages run *here*: their kind, their
 * id in the record and the instructions of their prompt. The plan is resolved
 * once, before the first request of the backend, and it is frozen: it is the
 * snapshot of the run, and a stage that cannot run — a missing prompt, a
 * prompt of another stage — is refused while it is resolved, before anything
 * is asked.
 *
 * The kinds of a stage are **closed**: the application owns the
 * implementations, and a definition of the catalog selects among them. It
 * never supplies one, and it never names a stage of its own: the id of a step
 * is the id of the application, never something derived from a file.
 */

import { type ReviewCatalog, ReviewCatalogError, stageInstructions } from './catalog.js';
import {
  REVIEW_ROLES,
  type ReviewProfileCoverage,
  type ReviewRole,
  type StepOutcome,
} from './types.js';

/**
 * The kinds of stage the application owns.
 *
 * The list is the registry of the pipeline: a plan is made of these stages and
 * of nothing else. `reviewer` is the pass of one role, `verification` the
 * independent check of the findings, `normalize` the merge of the duplicates
 * and the decisions, and `assessment` the advisory pass that follows the
 * review.
 */
export const REVIEW_STAGE_KINDS = Object.freeze([
  'reviewer',
  'verification',
  'normalize',
  'assessment',
] as const);

/** The kind of a stage — the handler that runs it. */
export type ReviewStageKind = (typeof REVIEW_STAGE_KINDS)[number];

/** A reviewer pass — one perspective of the review, on its own. */
export interface ResolvedReviewerStage {
  /** The id of the step in the record. */
  readonly id: string;
  readonly kind: 'reviewer';
  /** The role of the pass — the perspective it takes. */
  readonly role: ReviewRole;
  /** The configured instructions of the pass. */
  readonly instructions: string;
}

/** The verification of the candidate findings — owned by the application. */
export interface ResolvedVerificationStage {
  /** The id of the step in the record. */
  readonly id: string;
  readonly kind: 'verification';
}

/** The merge of the findings and of the decisions — owned by the application. */
export interface ResolvedNormalizeStage {
  /** The id of the step in the record. */
  readonly id: string;
  readonly kind: 'normalize';
}

/** The advisory assessment of the follow-up improvements. */
export interface ResolvedAssessmentStage {
  /** The id of the stage — it is not a step of the run. */
  readonly id: string;
  readonly kind: 'assessment';
  /** The configured instructions of the assessment. */
  readonly instructions: string;
}

/** One stage of a resolved plan — its kind decides what it carries. */
export type ResolvedStage =
  | ResolvedReviewerStage
  | ResolvedVerificationStage
  | ResolvedNormalizeStage
  | ResolvedAssessmentStage;

/**
 * The stages of a plan that are not a reviewer pass.
 *
 * The reviewer passes are independent of each other and run as one group; the
 * other stages run one after the other.
 */
export type ResolvedLaterStage = Exclude<ResolvedStage, { kind: 'reviewer' }>;

/**
 * The profile of a run, resolved — the snapshot the executor consumes.
 *
 * It is frozen: the coverage of the run and the stages it runs are the ones
 * the run was given, and a consumer of the package cannot rewrite them while
 * the report still claims the profile it was told.
 */
export interface ResolvedReviewProfile {
  /** The id of the profile. */
  readonly id: string;
  /** The one line that tells the reader what the profile is worth. */
  readonly summary: string;
  /** What the profile runs and what its gate asks. */
  readonly coverage: Readonly<ReviewProfileCoverage>;
  /** The stages of the run, in the order they run. */
  readonly stages: readonly ResolvedStage[];
}

/**
 * Resolve a profile of the catalog into the plan of a run.
 *
 * The order of the plan is fixed: the reviewer passes of the coverage — in
 * the order the coverage declares, which is the order of the independent
 * calls — then the verification, then the merge of the findings, and last the
 * advisory assessment. A definition of the catalog selects among the stages;
 * it never changes their order and never adds one.
 */
export function resolveReviewProfile(
  catalog: ReviewCatalog,
  profileId: string,
): ResolvedReviewProfile {
  const profile = catalog.profiles[profileId];
  if (!profile) {
    throw new ReviewCatalogError(`the profile "${profileId}" is not defined`, 'catalog');
  }

  const stages: ResolvedStage[] = [];

  // The reviewer passes: one per role of the coverage, in the order of the
  // coverage. The instructions of every one of them are resolved here, so a
  // broken reference fails the run before the first request.
  for (const role of profile.coverage.roles) {
    stages.push({
      id: `review-${role}`,
      kind: 'reviewer',
      role,
      instructions: stageInstructions(catalog, profileId, role),
    });
  }

  if (profile.coverage.verification) {
    // The verification is owned by the application: it carries no configured
    // part, and no definition of the catalog may give it one.
    stages.push({ id: 'verify-findings', kind: 'verification' });
  }

  // The merge of the duplicates and of the decisions is application-owned
  // work: it runs after the verification and before the assessment, which
  // reads the merged findings.
  stages.push({ id: 'normalize-findings', kind: 'normalize' });

  if (profile.coverage.assessment) {
    stages.push({
      id: 'assessment',
      kind: 'assessment',
      instructions: stageInstructions(catalog, profileId, 'assessment'),
    });
  }

  // Every stage is frozen on its own: freezing the array alone leaves its
  // elements writable, and a stage whose instructions a consumer rewrote
  // would no longer be the stage the run was planned with.
  return Object.freeze({
    id: profile.id,
    summary: profile.summary,
    coverage: profile.coverage,
    stages: Object.freeze(stages.map((stage) => Object.freeze(stage))),
  });
}

/**
 * The steps of a record that did not do their work.
 *
 * A step that the profile of the run omitted on purpose is not unfinished
 * work: it is the coverage the caller asked for. Every other step that did
 * not pass — a failure, a stage that could not run, a backend that was not
 * there — is unfinished, and a run with one of them is incomplete.
 *
 * The gate of the verdict is a rule of its own and stays where it is: a
 * profile that does not verify the findings cannot approve a change, whatever
 * its stages did.
 */
export function unfinishedSteps(steps: readonly StepOutcome[]): StepOutcome[] {
  return steps.filter((step) => step.status !== 'passed' && step.omittedByProfile !== true);
}

/**
 * The steps of the record a profile omits.
 *
 * The stages of the plan are the ones that run; the record keeps the id of
 * every stage that does not, so a reader never mistakes a cheap run for the
 * full review. The advisory assessment is not a step of the record — it is
 * the improvement section of the report.
 */
export function omittedStepIds(plan: ResolvedReviewProfile): string[] {
  const omitted: string[] = [];
  for (const role of REVIEW_ROLES) {
    if (!plan.stages.some((stage) => stage.kind === 'reviewer' && stage.role === role)) {
      omitted.push(`review-${role}`);
    }
  }
  if (!plan.stages.some((stage) => stage.kind === 'verification')) {
    omitted.push('verify-findings');
  }
  return omitted;
}
