export { revisionsOnlyChangeGrants } from './commands/fact-collection.ts';
export { canonicalizeJson, canonicalJsonString, type CanonicalJsonOptions } from './commands/canonical.ts';
export * from './presentation-contract.ts';
export { answerControlView } from './answer-control-view.ts';
export * from './learner-context-contract.ts';
export type * from './faculty-flywheel-contracts.ts';
export * from './sse-parser.ts';
export * from './external-source-guard.ts';
export {
  captureSpeculativeManifest,
  computeBasisDigest,
  revalidateSpeculativeManifest,
  type SpeculativeManifestRecord,
  type SpeculativeRevalidationFailureReason,
  type SpeculativeRevalidationResult,
  type SpeculativeWitness,
} from './speculative-manifest.ts';
export * from './declarations/index.ts';
export { createHmac, randomInt, stableId, timingSafeEqual } from './declarations/random.ts';
export { FactNotFoundError } from './declarations/read-errors.ts';
export type * from './pipeline-contracts.ts';
export type * from './wire-contracts.ts';
export type { FactChange } from './commands/contracts.ts';
export { createCommandHandler } from './commands/handle.ts';
export type { CommandHandler, CommandHooks, CommandRequest, CommandRuntimeOptions } from './commands/contracts.ts';
export { createCommandReadContext, FactReadDeniedError, SlotReadError } from './commands/reads.ts';
export { createAuthorizedFactReader, snapshotFactReaders, type AuthorizedFactReaderOptions } from './commands/reads.ts';
export { readable } from './commands/fact-collection.ts';
export { LifecycleError } from './lifecycle.ts';
export type { DbTransaction, ReadTransaction } from './db/types.ts';
export { expireGardeningJournal, readRetrievalTierCounts, reclassifyRetrievalTiers, type RetrievalTierSummary } from './retrieval-tiers.ts';
export { lockLearner, withinLearnerTransaction, withLearnerLock } from './db/learner.ts';
export { parseManifest, type Manifest, type ManifestInput } from './derivations/manifest.ts';
export { createPropagationHooks } from './derivations/propagation.ts';
export { invalidateDerivationTree, invalidateFactViewDependents } from './derivations/propagation.ts';
export { manifestFactInputs, revalidateManifest } from './derivations/revalidate.ts';
export { storeSettledValue } from './derivations/settled-value.ts';
export { cancelPendingWork } from './work/index.ts';
export {
  classifyMutationToolError,
  cosineSimilarity,
  createBusScope,
  createToolError,
  guardAccess,
  mergeStickyOverlay,
  rrfFuse,
} from './bus.ts';
export {
  deriveDeclarationSurface,
  type DeclarationSurface,
  type DeclarationSurfaceCatalog,
  type DeclarationToolEntry,
} from './declarations/surface.ts';
export { createLearnerHost, type HostCommandInput, type LearnerHost } from './host.ts';
export {
  classifyKernelError,
  isFactNotFound,
  isFactReadDenied,
  isFactUnavailable,
  isKernelErrorKind,
  ignoreUnavailable,
  mapKernelError,
  matchKernelError,
  readAvailable,
  type KernelError,
  type KernelErrorHandlers,
  type KernelErrorKind,
  type OptionalKernelErrorHandlers,
} from './commands/errors.ts';
export {
  listActiveFactsByTypes,
  listCompletedEffects,
  listCurrentSlotFacts,
  listEffectLabels,
  listEffectReceipts,
  listFactIds,
  listFactRevisions,
  readCurrentFactValues,
  listFactsStatus,
  listRevisionProvenance,
  markSlotFailed,
  readDerivationSlot,
  readEffectReceipt,
  readEffectiveDerivation,
  readFactBirthTick,
  readFactCommandBirth,
  readFactOrigin,
  readLearnerClock,
  readLatestCompletedEffect,
  readRevisionManifestTick,
  readSlotStatus,
  type ActiveFactsQuery,
  type CompletedEffectsQuery,
  type CurrentSlotFactRow,
  type CurrentSlotQuery,
  type EffectiveDerivationQuery,
  type EffectiveDerivationRow,
  type FactCommandBirthQuery,
  type FactCommandBirthRow,
  type FactIdsQuery,
  type FactRevisionProvenance,
  type FactRevisionRow,
  type FactRevisionsQuery,
  type FactStatusRow,
  type SlotFailure,
} from './commands/fact-queries.ts';
export {
  findResearchReviewWork,
  listAiActivityCompletedTodos,
  listAiActivityEffects,
  listAiActivityFeedback,
  listAiActivityExternalSelections,
  listAiActivityProposals,
  listAiActivityWork,
  listAiActivityWorksheets,
  listPendingReviewTodos,
  listResearchDeltas,
  listResearchForeground,
  listResearchReviewAttempts,
  listScopedMemoryIds,
  listPausedMemoryTargets,
  readMemoryChangeCounts,
  listScopedUnderstandingIds,
  readGrantedCorrectionBirth,
  readResearchWatermark,
} from './commands/studio-research-reads.ts';
