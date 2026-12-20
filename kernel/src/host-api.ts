export { admitBackgroundTask } from './projections/admission.ts';
export {
  countCatalogSubkinds, iterateObjectCatalog, listObjectCatalogHeads, readActiveMemoryHoldTargets,
  readInteractiveCheckEvidence, readObjectCatalog, readSupersedingFacts,
  type CatalogCursor, type CatalogHeadRow, type CatalogOrder, type ObjectCatalogQuery,
} from './projections/directory.ts';
export {
  readEdgeDirectory, readFlowDirectory, type EdgeDirectoryQuery, type FlowDirectory,
} from './projections/frontier.ts';
export { readCognitionCheckpoint, publishCognitionCheckpoint } from './projections/cognition.ts';
export { conceptIdentities, publishConceptCheckpoints, readConceptCheckpoints } from './projections/checkpoint.ts';
export { backfillCatalog } from './projections/catalog.ts';
export { compactSupersededDerivations } from './derivations/compact.ts';
export { createAgentCheckpointStore, ensureAgentCheckpoints, readAgentSuspension, queueAgentResponse } from './agent-checkpoints.ts';
// Host-only kernel runtime barrel (ADR-0018, ADR-0027): explicit named exports only.
// Every name below is imported by runtime/host; never reintroduce `export *` here.
export {
  isBusSpoilerProtected, isSpoilerBlockId, isSpoilerText, projectBusSpoilers, stripSpoilerFields, withoutSpoilerBlocks,
} from './spoiler-policy.ts';
export { listSessionEffectSteps, readDurableJobRequest } from './work/work-queries.ts';
export { type CrossModuleWrites } from './commands/contracts.ts';
export { advanceProjectionAuth, assertManifestAuth, proveAuthDisjoint, readAuthChangedTick, verifyManifestAuth } from './projections/barrier.ts';
export { authCleanupSlot, executeAuthCleanup, runAuthCleanupBatch, type CleanupProgress } from './projections/p3.ts';
export { revalidateManifestBatch, type BatchManifestRequest } from './derivations/batch-revalidate.ts';
export { readFactCollection, readFactType, readValueRevisions } from './commands/fact-collection.ts';
export { countStorageOnlyFacts } from './commands/fact-queries.ts';
export { readCommandProposals, readProposalById, readRecordedCommand, undoCommand } from './commands/handle.ts';
export { isUneditedCompanionDraft } from './commands/draft-state.ts';
export {
  attachPgNotificationListener, getDbNotificationBus, hasPgNotificationListener, TURN_STREAM_CHANNEL, WORK_OUTBOX_CHANNEL
} from './db/notifications.ts';
export { createPgDb } from './db/pg.ts';
export { type Db, type SnapshotOptions } from './db/types.ts';
export { sealCandidate, submitCandidate, type CandidateHooks, type CandidatePolicy } from './derivations/candidate.ts';
export { gatherSnapshot, MissingSlotInputs } from './derivations/gather.ts';
export { type SlotPropagationPolicy } from './derivations/propagation.ts';
export { readCurrentSlotOutcome, readCurrentValueDerivations, readEffectiveSlotVersion } from './derivations/revalidate.ts';
export { revalidateSnapshotManifest } from './derivations/revalidate.ts';
export { createSettledDerivation } from './derivations/settled-value.ts';
export {
  DurableJobFailure, type DurableJobHandler, type DurableJobManager, mountDurableJobRoutes, openDurableJobs
} from './durable-jobs.ts';
export { exportLearnerArchive } from './export-archive.ts';
export {
  type AuthorizedReadContext, type AuthorizedFactOptions, type ReadPurpose, openAuthorizedRead,
  type AssembledLearnerContext, type AssembleLearnerContextInput, type BusWitness, cancelPendingWork, type CanonicalEvidenceSliceV1,
  canonicalizeJson, type CanonicalJsonOptions, canonicalJsonString, classifyKernelError,
  classifyTypedKernelError, type CommandHooks, commandId, type CommandId,
  type CommandReceipt, type CommandRequest, type ConclusionTier, type ContextBlockId, type ContextSurface, createAuthorizedFactReader,
  bindFactDraftState, bindFactGrantHistory, bindFactIndex, bindFactMemoryHolds, isFactMemoryHeld,
  isFactUneditedCompanionDraft, listReadableFactRefs, type ReadableFactFilter, type ReadableFactRef,
  createBusScope, createCommandHandler, createCommandReadContext, createExternalSourceReadFence, createExternalSourceReadPlan, createHmac,
  createPropagationHooks, createToolError, type CriterionObservationV2, type DbQuery, type DbTransaction, type DeclarationSurface,
  defineModule, deleteTurnStreamByTurns, deleteWorkOutboxForWork, derivationId, type DerivationId, type DerivationSnapshot,
  type EffectReceipt, ensureDatabaseSchema, ensureLearnerRow, ensureTurnStreamTable, type EvidenceEventV1, expireGardeningJournal,
  EXTERNAL_SOURCE_DENIAL_LABEL, type ExternalSourceAuthority, type ExternalSourceBasis, type ExternalSourceCheck,
  externalSourceDenialOwner, type ExternalSourceGuard, type ExternalSourcePlannedResource, type ExternalSourceReadScope,
  type ExternalSourceRecipient, type ExternalSourceResourceAuthority, externalSourceResourceKey, ExternalSourceTemporaryError,
  ExternalSourceUncheckedError, ExternalSourceUnconfirmedError, type ExternalSourceVerifyOptions, type FactChange, factId, type FactId,
  type FactIdsQuery, FactNotFoundError, FactReadDeniedError, type FactReadOptions, type FactRef, type FactSnapshot,
  formatSseFrame, type GatherContext, guardAccess, hasTurnStreamTable, invalidateDerivationTree, invalidateFactViewDependents,
  isExternalSourceTransientError, isExternalSourceUnconfirmed, isFactNotFound, isFactReadDenied,
  isFactUnavailable, isFactWitnessMismatch, isJson,
  isKernelErrorKind, isRecord, iterateEffectRows, iteratePendingProposals,
  type EffectRowCursor, type Json, type JsonObject, KernelCommandError,
  type LearnerContextAssemblerPort, learnerId, type LearnerId, LifecycleError,
  listActiveFactsByTypes, listCompletedEffects, listCurrentSlotFacts, listEffectLabels, listEffectReceipts, listEffectRows,
  listErasureRequestsRows, listExternalSourceDenials, listFactIds, listFactsStatus, listLiveFactRows, listPendingProposals,
  listRevisionProvenance, listSlotStates, listTombstonedIds, listWorkByFamily, listWorkRows, type LiveFactRow, lockLearner, type Manifest,
  manifestFactInputs, type ManifestInput, mapKernelError, markSlotFailed, type ModelCompetitionOutputV1, type OmissionLedgerEntry,
  parseManifest, type PrivacyProfile, readable, readAvailable, readCommandsLog, type ReadContext, readCoRetrievalNeighbors,
  readCurrentFactValues, readDerivationSlot, readEffectiveDerivation, readEffectReceipt, readFactCommandBirth, readFactOrigin,
  readFactRevHistory, readFactsWithRevs, readFactWatermarkState, readLatestSchemaMigration, readLearnerClock, readRevisionManifestTick,
  readSlotDerivations, readSlotStatus, type ReadTransaction, readTurnStreamEvents, recipientId, reclassifyRetrievalTiers,
  revalidateManifest, type Revision, revisionsOnlyChangeGrants, sendPgNotify, type SlotRef, snapshotFactReaders,
  stableId, type StalenessWatermarkCheck, storeSettledValue, type StudyMethodTemplateWire, SURFACE_BLOCK_MASKS, type Tick, timingSafeEqual,
  turnOnlyPurpose, upsertTurnStreamState, withLearnerLock
} from './index.ts';
export {
  assertDeletionWatermark, assertUnburned, deletionState, deletionWatermark, ensureErasureFence, eraseOriginal,
} from './lifecycle.ts';
export { type LoadedModule, loadModuleDirectory } from './loader.ts';
export { createSseWriter } from './realtime-stream.ts';
export { ensureLearningRetrieval } from './retrieval-learning.ts';
export { applyKernelSchema, workerStorage } from './schema.ts';
export {
  effectBudgetUsage, EffectIdentityMismatch, expireResearchAnalysis, hasUnsettledSessionEffect, readActiveEffectStatus, recordLocalRead
} from './work/effects.ts';
export { newUlid } from './work/identity.ts';
export {
  acknowledgeStartedWork, blockRoutedWork, blockWorkForSlot, cancelWork, deleteSessionEffects, ensureRoutedTodoTrigger, failWork,
  finishWork, patchEffectResult, readReadyWork, readWork, recordCompletedEffect, relayPending, requestCatalogedWork, requestWork,
  runEffect, type WorkRef, type WorkRequest
} from './work/index.ts';
export { readLocalReceiptBases } from './work/local-read-basis.ts';
export { bindSessionPayloadSources, bindWorkPayload, resolveWorkPublication } from './work/payload.ts';
export { resumeBlockedWork } from './work/demand.ts';
export { reconcileRoutedWork } from './work/route-recovery.ts';
export { type SessionErasure } from './work/session-erasure.ts';
export { readActiveTodos } from './work/todo-reads.ts';
export {
  cancelResearchTodos, checkTodoTriggers, completeTodo, deferDispatchedTodo, emitTodo, endDispatchedTodo, enqueueWork,
  readLatestTodoUnavailable, readTodo, recordTodoEvent, rememberTodoUnavailable, saveFactWatermark, type TodoDeferral, todoSlot,
  type TodoSpec
} from './work/todos.ts';
export { indexLearningCheck } from './retrieval-store.ts';
export { evaluateEventHook, type EventHook, type LearningEvent } from './event-hooks.ts';
export {
  attachPracticeOutcome, bindExposureSources, clearHeldUtilization, pendingPracticeCitations,
  practiceSourceKey, readExposureBindings, readUtilizationSummary,
} from './retrieval-feedback.ts';
