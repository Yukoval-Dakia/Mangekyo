export { projectedNeighbors } from './projections/frontier.ts';
export { revisionsOnlyChangeGrants, readable } from './commands/fact-collection.ts';
export { canonicalizeJson, canonicalJsonString, type CanonicalJsonOptions } from './commands/canonical.ts';
export * from './presentation-contract.ts';
export { answerControlView } from './answer-control-view.ts';
export * from './learner-context-contract.ts';
export type * from './faculty-flywheel-contracts.ts';
export * from './sse-parser.ts';
export * from './external-source-guard.ts';
export * from './declarations/index.ts';
export { createHmac, randomInt, stableId, timingSafeEqual } from './declarations/random.ts';
export { FactNotFoundError } from './declarations/read-errors.ts';
export { MissingSlotInputs } from './derivations/gather.ts';
export type * from './pipeline-contracts.ts';
export type * from './wire-contracts.ts';
export type { CommandHandler, CommandHooks, CommandRequest, CommandRuntimeOptions, FactChange } from './commands/contracts.ts';
export { createCommandHandler } from './commands/handle.ts';
export {
  createAuthorizedFactReader, createCommandReadContext, FactReadDeniedError, SlotReadError,
  openAuthorizedRead,
  bindFactDraftState, bindFactGrantHistory, bindFactIndex, bindFactMemoryHolds, commandStorageRead, isFactMemoryHeld,
  isFactUneditedCompanionDraft, listReadableFactRefs, snapshotFactReaders, verifyGrantOnlyRevisions,
  type ReadableFactFilter, type ReadableFactRef,
  type AuthorizedFactReaderOptions,
} from './commands/reads.ts';
export { LifecycleError } from './lifecycle.ts';
export type { DbQuery, DbTransaction, ReadTransaction } from './db/types.ts';
export { expireGardeningJournal, readRetrievalTierCounts, reclassifyRetrievalTiers, type RetrievalTierSummary } from './retrieval-tiers.ts';
export { lockLearner, withinLearnerTransaction, withLearnerLock } from './db/learner.ts';
export { parseManifest, type Manifest, type ManifestInput } from './derivations/manifest.ts';
export { createPropagationHooks, invalidateDerivationTree, invalidateFactViewDependents } from './derivations/propagation.ts';
export { manifestFactInputs, revalidateManifest } from './derivations/revalidate.ts';
export { revalidateManifestBatch, type BatchManifestRequest } from './derivations/batch-revalidate.ts';
export { advanceProjectionAuth, assertManifestAuth, proveAuthDisjoint, readAuthChangedTick, verifyManifestAuth } from './projections/barrier.ts';
export { authCleanupSlot, executeAuthCleanup, runAuthCleanupBatch, type CleanupProgress } from './projections/p3.ts';
export { storeSettledValue } from './derivations/settled-value.ts';
export { cancelPendingWork } from './work/index.ts';
export {
  isBusSpoilerProtected, isSpoilerBlockId, isSpoilerMarkup, isSpoilerText, projectBusSpoilers, stripSpoilerFields, withoutSpoilerBlocks,
} from './spoiler-policy.ts';
export { classifyMutationToolError, cosineSimilarity, createBusScope, createToolError, guardAccess, rrfFuse } from './bus.ts';
export {
  deriveDeclarationSurface, type DeclarationSurface, type DeclarationSurfaceCatalog, type DeclarationToolEntry,
} from './declarations/surface.ts';
export {
  classifyKernelError, classifyTypedKernelError, isFactNotFound, isFactReadDenied, isFactUnavailable,
  isFactWitnessMismatch, isKernelErrorKind, KernelCommandError, mapKernelError, matchKernelError,
  ProtectedDraftError, readAvailable,
  type KernelError, type KernelErrorHandlers, type KernelErrorKind, type OptionalKernelErrorHandlers,
} from './commands/errors.ts';
export * from './commands/fact-queries.ts';
export * from './retrieval-store.ts';
export * from './work/work-queries.ts';
