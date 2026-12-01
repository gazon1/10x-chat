export {
  type AiBackend,
  type BackendCapabilities,
  BackendError,
  type BackendFailure,
  type BackendFailureKind,
  type BackendOutcome,
  type BackendRequest,
  type BackendResponse,
  type BackendStatus,
  type BackendSubmission,
  backendFailureKind,
  type ChatgptUseBackendOptions,
  createChatgptUseBackend,
  createFakeBackend,
  type FakeBackendRule,
  getBackend,
  listBackends,
  type ProcessRunner,
  registerBackend,
  resetBackends,
} from './backend/index.js';
export { loadConfig, saveConfig } from './config.js';
export {
  type DoctorCheck,
  type DoctorOptions,
  type DoctorReport,
  type DoctorStatus,
  isVersionSupported,
  runDoctor,
  TESTED_VERSIONS,
  type TestedVersion,
} from './core/doctor.js';
export {
  buildBundle,
  type ChatDeps,
  type ChatResult,
  runBackendChat,
  runChat,
} from './core/index.js';
export {
  createNotebookLmProvider,
  getKnowledgeProvider,
  type KnowledgeAnswer,
  KnowledgeError,
  type KnowledgeFailure,
  type KnowledgeFailureKind,
  type KnowledgeNotebook,
  type KnowledgeOutcome,
  type KnowledgeProvider,
  type KnowledgeProviderFactory,
  type KnowledgeProviderOptions,
  type KnowledgeReference,
  type KnowledgeSource,
  type KnowledgeStatus,
  listKnowledgeProviders,
  MAX_TIMEOUT_MS,
  NOTEBOOKLM_PROVIDER_NAME,
  type NotebookLmOptions,
  registerKnowledgeProvider,
} from './knowledge/index.js';
export {
  builtinReviewCatalog,
  type LoadReviewCatalogOptions,
  loadReviewCatalog,
  type ReviewCatalog,
  ReviewCatalogError,
  type ReviewCatalogRecord,
  type ReviewProfileDefinition,
  type ReviewPromptDefinition,
  stageInstructions,
} from './pipeline/catalog.js';
export { collectReviewContext, MAX_DIFF_CHARS } from './pipeline/context.js';
export {
  compareEvaluationCase,
  EVALUATION_CASE_KINDS,
  EVALUATION_CORPUS_VERSION,
  type EvaluationCase,
  type EvaluationCaseKind,
  type EvaluationComparison,
  type EvaluationCorpus,
  EvaluationCorpusError,
  type EvaluationExpectation,
  type EvaluationTrap,
  type ObservedFinding,
  observedFindingOf,
  parseEvaluationCorpus,
} from './pipeline/evaluation.js';
export {
  decisionId,
  dedupeDecisions,
  dedupeFindings,
  findingId,
  parseReviewerDecisions,
  parseReviewerFindings,
  parseVerdicts,
} from './pipeline/findings.js';
export {
  DEFAULT_REVIEW_PROFILE,
  gateOf,
  isReviewProfile,
  REVIEW_PROFILE_COVERAGE,
  REVIEW_PROFILES,
  type ReviewGate,
} from './pipeline/profiles.js';
export {
  APPLICATION_CONTRACT,
  APPLICATION_OWNED_REVIEW_STAGE_IDS,
  CONFIGURABLE_REVIEW_STAGE_IDS,
  type ConfigurableReviewStageId,
  type ConfigurableStagePromptInput,
  composeStagePrompt,
  isConfigurableStage,
  REVIEW_STAGE_IDS,
  type ReviewStageId,
  type StagePromptInput,
} from './pipeline/prompts.js';
export { renderReviewReport } from './pipeline/report.js';
export {
  persistRun,
  REVIEW_STEP_IDS,
  runReviewPipeline,
} from './pipeline/review.js';
export { schemaHashOf } from './pipeline/schemas.js';
export {
  REVIEW_STAGE_KINDS,
  type ResolvedAssessmentStage,
  type ResolvedLaterStage,
  type ResolvedNormalizeStage,
  type ResolvedReviewerStage,
  type ResolvedReviewProfile,
  type ResolvedStage,
  type ResolvedVerificationStage,
  type ReviewStageKind,
  resolveReviewProfile,
} from './pipeline/stages.js';
export type {
  Decision,
  DecisionKind,
  Finding,
  FindingCategory,
  FindingSeverity,
  FindingVerification,
  ImprovementPriority,
  ReviewBackend,
  ReviewContext,
  ReviewImprovement,
  ReviewImprovements,
  ReviewProfile,
  ReviewProfileCoverage,
  ReviewRole,
  ReviewRun,
  ReviewTarget,
  StepOutcome,
  StepStatus,
} from './pipeline/types.js';
export { REVIEW_ROLES } from './pipeline/types.js';
export {
  isLegacyProviderName,
  isValidProvider,
  LEGACY_PROVIDER_NAMES,
  listProviders,
  SUPPORTED_PROVIDER,
} from './provider-name.js';
export {
  getSecretStore,
  getSecretsPath,
  PROXY_PASSWORD_SECRET,
  PROXY_USERNAME_SECRET,
  type SecretStore,
} from './secrets.js';
export {
  createSession,
  getSession,
  listSessions,
} from './session/index.js';
export type {
  AppConfig,
  ChatOptions,
  CredentialStorage,
  ProviderName,
  SessionMeta,
  SessionResult,
} from './types.js';
