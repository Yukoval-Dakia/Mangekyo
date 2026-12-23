import {
  commandId,
  factId,
  newUlid,
  proveAuthDisjoint,
  readAuthChangedTick,
  type Db,
  type ExternalSourceRecipient,
  type FactId,
  type JsonObject,
  type LoadedModule,
} from '@mangekyo/kernel/host-api';
import type {
  CodeSandboxRunRequest,
  ResolvedCodeSandboxRunner,
} from '@mangekyo/executor-code-sandbox';
import { recordBlackboardCommand } from '@mangekyo/module-companion/views/research-blackboard';
import { PREEMPTED_REASON, type LanePreemptionController } from '@mangekyo/temporal';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError, stableId, studioHost } from '../core/identity.ts';
import {
  advanceOrchestratorSession,
  applySessionUpdates,
  evaluateSessionRotation,
  formatSessionWorkingPrompt,
  isCleanPausedSession,
  parseAuthTickNumber,
  readOrchestratorSession,
  readSessionEnvironmentSnapshot,
  resetOrchestratorSessionForCarePause,
  rotateOrResetSession,
  writeOrchestratorSession,
  type OrchestratorHandoffBrief,
  type OrchestratorSessionUpdates,
  type RotationReason,
  type SessionHandoffDistiller,
} from './orchestrator-session.ts';
import {
  CARD_LEDGER_OWNER,
  DEFAULT_BASE_BACKOFF_MS,
  MASTERY_LEDGER_OWNER,
  MAX_TICK_DECISION_ROUNDS,
  THIN_BRAIN_CARD_LEDGER_LABEL,
  THIN_BRAIN_MASTERY_LEDGER_LABEL,
  THIN_BRAIN_TICK_LEDGER_LABEL,
  THIN_BRAIN_TRACK_LEDGER_LABEL,
  THIN_BRAIN_WORKER_LEDGER_LABEL,
  TICK_LEDGER_OWNER,
  TRACK_LEDGER_OWNER,
  WORKER_LEDGER_OWNER,
  assembleSituationBoard,
  clampTrackLines,
  computeNoProgressBackoffMs,
  consolidateWorkerReports,
  mergeCardsMonotonically,
  projectLearnerVisibleCards,
  readCampaignDigest,
  readStoredCards,
  readStructuredMasteredIds,
  readTrackLedger,
  reconcileMasteredPreparations,
  upsertLedgerEffect,
  type ConsolidatedLearnerCard,
  type LearnerVisibleCard,
  type MlBriefingSummary,
  type ThinBrainSituationBoard,
  type TrackLedgerRecord,
  type TrackStatus,
} from './thin-brain-ledger.ts';
import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_PER_ROOT_BASIS,
  RESEARCH_PURPOSE,
  boundedBackgroundBlock,
  deepFreeze,
  openWorkerPrimitivesRuntime,
  verifyWitnessClosure,
  type StructuredWorkerReport,
  type WorkerCancelReceipt,
  type WorkerDispatchOutcome,
  type WorkerDispatchSpec,
  type WorkerExecutor,
  type WorkerFactRefWitness,
  type WorkerModelRate,
  type WorkerModelRunner,
  type WorkerPool,
  type WorkerPoolFloors,
  type WorkerPrimitivesRuntime,
} from './worker-primitives.ts';

export * from './orchestrator-session.ts';
export * from './thin-brain-ledger.ts';

export type ThinBrainTrackUpdateIntent = Readonly<{
  trackId: string;
  rootBasis: string;
  pool?: WorkerPool;
  expectedVersion: number;
  status?: TrackStatus;
  summaryLines: readonly string[];
  scopeFactIds?: readonly FactId[];
}>;

export type ThinBrainBlackboardFindingIntent = Readonly<{
  workerId?: string;
  summary: string;
  detail?: string;
  witnesses: readonly WorkerFactRefWitness[];
}>;

export type ThinBrainDecisionTools = Readonly<{
  dispatch_workers(specs: readonly WorkerDispatchSpec[]): Promise<WorkerDispatchOutcome>;
  inspect_worker_reports(workerIds?: readonly string[]): Promise<readonly StructuredWorkerReport[]>;
  cancel_workers(workerIds: readonly string[], reason: string): Promise<readonly WorkerCancelReceipt[]>;
}>;

export type ThinBrainDecisionContext = Readonly<{
  tickId: string;
  round: number;
  maxRounds: number;
  board: ThinBrainSituationBoard;
  boardBytes: number;
  truncated: boolean;
  tools: ThinBrainDecisionTools;
  signal: AbortSignal;
  session?: Readonly<{
    generation: number;
    sessionId: string;
    wakeCount: number;
    workingContext: string;
    handoffBrief?: OrchestratorHandoffBrief;
    rotatedReason?: RotationReason;
    hardReset?: boolean;
  }>;
}>;

export type ThinBrainDecisionResult = Readonly<{
  continueTick?: boolean;
  trackUpdates?: readonly ThinBrainTrackUpdateIntent[];
  publishBlackboardFindings?: readonly ThinBrainBlackboardFindingIntent[];
  sessionUpdates?: OrchestratorSessionUpdates;
  wakeAfterMs?: number;
}>;

export type ThinBrainDecider = (ctx: ThinBrainDecisionContext) => Promise<ThinBrainDecisionResult>;

export type ThinBrainTickRequest = Readonly<{
  tickId?: string;
  eventKind?: string;
  eventSummary?: string;
  providerKey?: string;
  contextWindowLimit?: number;
  mlBriefing?: MlBriefingSummary;
  masteredFactIds?: readonly FactId[];
  masteredConceptIds?: readonly FactId[];
  exploratoryEnabled?: boolean;
}>;

export type ThinBrainTickOutcome = Readonly<{
  status: 'yielded' | 'blocked' | 'aborted';
  tickId: string;
  yielded: true;
  reason?: string;
  roundsUsed: number;
  boardBytes: number;
  truncated: boolean;
  harvestedCount: number;
  inFlightCount: number;
  committedTracks: readonly string[];
  casConflicts: readonly string[];
  rejectedFindings: number;
  consolidatedCards: readonly LearnerVisibleCard[];
  withdrawnCardIds: readonly FactId[];
  wakeAfterMs?: number;
  sessionGeneration?: number;
  sessionRotatedReason?: RotationReason;
  sessionHardReset?: boolean;
}>;

export type ThinBrainOrchestratorDeps = Readonly<{
  db: Db;
  parentBudgetMicros: number;
  workerExecutor: WorkerExecutor;
  decide: ThinBrainDecider;
  modules?: readonly LoadedModule[];
  maxDecisionRounds?: number;
  maxConcurrency?: number;
  maxPerRootBasis?: number;
  poolFloors?: Partial<WorkerPoolFloors>;
  exploratoryEnabled?: boolean;
  baseBackoffMs?: number;
  maySend?: ExternalSourceRecipient;
  preemption?: LanePreemptionController;
  sandbox?: ResolvedCodeSandboxRunner | ((request: CodeSandboxRunRequest) => Promise<unknown>);
  sandboxEnv?: NodeJS.ProcessEnv;
  maxWorkerSandboxCalls?: number;
  maxTreeSandboxCalls?: number;
  sandboxCallCostMicros?: number;
  callModel?: WorkerModelRunner;
  modelRate?: WorkerModelRate;
  now?: () => number;
  barrierPollMs?: number;
  cancelForceTimeoutMs?: number;
  barrierSnapshotTimeoutMs?: number;
  workerSnapshotTimeoutMs?: number;
  reserveParentSpend?: (maximumMicros: number, local: boolean) => Promise<void>;
  localZeroCost?: boolean;
  providerKey?: string | (() => string);
  contextWindowLimit?: number;
  distillSessionHandoff?: SessionHandoffDistiller;
}>;

class PreemptedRollbackError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'PreemptedRollbackError';
    this.reason = reason;
  }
}

export function openThinBrainOrchestrator(deps: ThinBrainOrchestratorDeps) {
  const host = studioHost(deps.db);
  const now = deps.now ?? Date.now;
  const maySend: ExternalSourceRecipient = deps.maySend ?? (() => true);
  const maxRounds = Math.max(
    1,
    Math.min(MAX_TICK_DECISION_ROUNDS, deps.maxDecisionRounds ?? MAX_TICK_DECISION_ROUNDS),
  );
  const maxConcurrency = deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY;
  const maxPerRootBasis = deps.maxPerRootBasis ?? DEFAULT_MAX_PER_ROOT_BASIS;
  const baseBackoffMs = deps.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const hooks = createStudioCommandHooks();

  const workers: WorkerPrimitivesRuntime = openWorkerPrimitivesRuntime({
    db: deps.db,
    parentBudgetMicros: deps.parentBudgetMicros,
    executor: deps.workerExecutor,
    maxConcurrency,
    maxPerRootBasis,
    ...(deps.poolFloors ? { poolFloors: deps.poolFloors } : {}),
    ...(deps.exploratoryEnabled !== undefined ? { exploratoryEnabled: deps.exploratoryEnabled } : {}),
    maySend,
    ...(deps.preemption ? { preemption: deps.preemption } : {}),
    ...(deps.sandbox ? { sandbox: deps.sandbox } : {}),
    ...(deps.sandboxEnv ? { sandboxEnv: deps.sandboxEnv } : {}),
    ...(deps.maxWorkerSandboxCalls !== undefined
      ? { maxWorkerSandboxCalls: deps.maxWorkerSandboxCalls }
      : {}),
    ...(deps.maxTreeSandboxCalls !== undefined ? { maxTreeSandboxCalls: deps.maxTreeSandboxCalls } : {}),
    ...(deps.sandboxCallCostMicros !== undefined
      ? { sandboxCallCostMicros: deps.sandboxCallCostMicros }
      : {}),
    ...(deps.callModel ? { callModel: deps.callModel } : {}),
    ...(deps.modelRate ? { modelRate: deps.modelRate } : {}),
    now,
    ...(deps.barrierPollMs !== undefined ? { barrierPollMs: deps.barrierPollMs } : {}),
    ...(deps.cancelForceTimeoutMs !== undefined
      ? { cancelForceTimeoutMs: deps.cancelForceTimeoutMs }
      : {}),
    ...(deps.barrierSnapshotTimeoutMs !== undefined
      ? { barrierSnapshotTimeoutMs: deps.barrierSnapshotTimeoutMs }
      : {}),
    ...(deps.workerSnapshotTimeoutMs !== undefined
      ? { workerSnapshotTimeoutMs: deps.workerSnapshotTimeoutMs }
      : {}),
    ...(deps.reserveParentSpend ? { reserveParentSpend: deps.reserveParentSpend } : {}),
    ...(deps.localZeroCost !== undefined ? { localZeroCost: deps.localZeroCost } : {}),
  });

  const activeAbortReason = (): string | undefined => {
    if (deps.preemption?.isInteractiveActive()) return PREEMPTED_REASON;
    if (workers.treeSignal.aborted) return workers.treeAbortReason() ?? 'tree_aborted';
    return undefined;
  };

  let tickLockTail: Promise<void> = Promise.resolve();

  async function runTickUnlocked(request: ThinBrainTickRequest = {}): Promise<ThinBrainTickOutcome> {
    const tickId = request.tickId?.trim() || newUlid();
    const tickNow = now();
    const makeEarlyOutcome = (
      status: 'aborted' | 'blocked',
      reason: string,
      extra?: Partial<{
        roundsUsed: number;
        boardBytes: number;
        truncated: boolean;
        harvestedCount: number;
      }>,
    ): ThinBrainTickOutcome => ({
      status,
      tickId,
      yielded: true,
      reason,
      roundsUsed: extra?.roundsUsed ?? 0,
      boardBytes: extra?.boardBytes ?? 0,
      truncated: extra?.truncated ?? false,
      harvestedCount: extra?.harvestedCount ?? 0,
      inFlightCount: workers.inFlight().length,
      committedTracks: [],
      casConflicts: [],
      rejectedFindings: 0,
      consolidatedCards: [],
      withdrawnCardIds: [],
    });

    const entryAbort = activeAbortReason();
    if (entryAbort) {
      await workers.abortTree(entryAbort);
      return makeEarlyOutcome('aborted', entryAbort);
    }

    const resolvedProviderKey =
      request.providerKey ??
      (typeof deps.providerKey === 'function' ? deps.providerKey() : deps.providerKey) ??
      'default';
    const resolvedContextLimit = request.contextWindowLimit ?? deps.contextWindowLimit;
    const hydrated = await host.snapshot(async tx => {
      const blocked = await boundedBackgroundBlock(tx, tickNow, true);
      const authChangedTick = await readAuthChangedTick(tx);
      const existingSession = await readOrchestratorSession(tx);
      if (blocked) {
        return { kind: 'blocked' as const, blocked, authChangedTick, existingSession };
      }
      const [trackRead, campaign, cardRead, sessionEnv] = await Promise.all([
        readTrackLedger(tx, tickNow),
        readCampaignDigest(tx, tickNow),
        readStoredCards(tx),
        readSessionEnvironmentSnapshot(tx, tickNow, {
          providerKey: resolvedProviderKey,
          ...(resolvedContextLimit !== undefined ? { contextWindowLimit: resolvedContextLimit } : {}),
        }),
      ]);
      return {
        kind: 'ok' as const,
        authChangedTick,
        tracks: trackRead.tracks,
        campaign,
        existingCards: cardRead.cards,
        truncated: trackRead.truncated || cardRead.truncated,
        existingSession,
        sessionEnv,
      };
    });

    if (hydrated.kind === 'blocked') {
      if (workers.inFlight().length > 0) await workers.abortTree(hydrated.blocked);
      if (
        hydrated.blocked === 'care_paused' &&
        hydrated.existingSession &&
        !isCleanPausedSession(hydrated.existingSession)
      ) {
        await host
          .lockedTx(tx =>
            tx.withLearnerWrite(tick => resetOrchestratorSessionForCarePause(tx, tick, tickNow)),
          )
          .catch(() => undefined);
      }
      return makeEarlyOutcome('blocked', hydrated.blocked);
    }

    const exploratoryAllowed =
      (request.exploratoryEnabled ?? deps.exploratoryEnabled ?? true)
      && !(hydrated.campaign?.calmShield ?? false);

    // Non-blocking peek of already-completed workers; ack only after lockedTx commits.
    const harvestedMap = new Map<string, StructuredWorkerReport>();
    for (const report of await workers.inspect_worker_reports(undefined, { drain: false })) {
      harvestedMap.set(report.workerId, report);
    }

    const deltaSummary =
      request.eventSummary?.trim() ||
      `tick=${tickId} tracks=${hydrated.tracks.size} harvested=${harvestedMap.size}`;
    const advancedSession = await advanceOrchestratorSession({
      existing: hydrated.existingSession,
      env: hydrated.sessionEnv.env,
      baselineSnapshot: hydrated.sessionEnv.baselineSnapshot,
      delta: {
        atMs: tickNow,
        kind: request.eventKind?.trim() || 'thin_brain.tick',
        summary: deltaSummary,
      },
      ...(deps.distillSessionHandoff ? { distill: deps.distillSessionHandoff } : {}),
      signal: workers.treeSignal,
    });
    const workingSession = advancedSession.session;
    const sessionWorkingContext = formatSessionWorkingPrompt(workingSession);

    const waitingTrackIds = new Set<string>();
    for (const track of hydrated.tracks.values()) {
      if (track.status === 'WAIT' && track.waitUntilMs !== undefined && tickNow < track.waitUntilMs) {
        waitingTrackIds.add(track.trackId);
      }
    }

    const tools: ThinBrainDecisionTools = {
      dispatch_workers: specs =>
        workers.dispatch_workers(specs, {
          waitingTrackIds,
          exploratoryEnabled: exploratoryAllowed,
        }),
      inspect_worker_reports: async workerIds => {
        const fresh = await workers.inspect_worker_reports(workerIds, { drain: false });
        for (const report of fresh) harvestedMap.set(report.workerId, report);
        return workerIds
          ? workerIds.flatMap(id => (harvestedMap.has(id) ? [deepFreeze(harvestedMap.get(id)!)] : []))
          : [...harvestedMap.values()].map(r => deepFreeze(r));
      },
      cancel_workers: (workerIds, reason) => workers.cancel_workers(workerIds, reason),
    };

    const collectedTrackUpdates: ThinBrainTrackUpdateIntent[] = [];
    const collectedBlackboardFindings: ThinBrainBlackboardFindingIntent[] = [];
    const collectedSessionUpdates: OrchestratorSessionUpdates[] = [];
    let roundsUsed = 0;
    let lastBoardBytes = 0;
    let anyTruncated = hydrated.truncated;
    let wakeAfterMs: number | undefined;

    for (let round = 1; round <= maxRounds; round += 1) {
      if (activeAbortReason()) break;
      const assembled = assembleSituationBoard({
        tickId,
        nowMs: now(),
        authChangedTick: hydrated.authChangedTick,
        truncated: hydrated.truncated,
        ...(hydrated.campaign ? { campaign: hydrated.campaign } : {}),
        ...(request.mlBriefing ? { mlBriefing: request.mlBriefing } : {}),
        budget: workers.budgetSnapshot(),
        maxConcurrency,
        maxPerRootBasis,
        exploratoryEnabled: exploratoryAllowed,
        tracks: [...hydrated.tracks.values()],
        inFlight: workers.inFlight(),
        reports: [...harvestedMap.values()],
      });
      lastBoardBytes = assembled.byteLength;
      if (assembled.truncated) anyTruncated = true;
      roundsUsed = round;

      let onAbort: (() => void) | undefined;
      const abortRace = new Promise<never>((_, reject) => {
        onAbort = () =>
          reject(
            new RequestError(
              409,
              '后台编排已抢占中止。',
              activeAbortReason() ?? 'tree_aborted',
            ),
          );
        if (workers.treeSignal.aborted || deps.preemption?.isInteractiveActive()) onAbort();
        else workers.treeSignal.addEventListener('abort', onAbort, { once: true });
      });
      abortRace.catch(() => undefined);

      const decidePromise = Promise.resolve().then(() =>
        deps.decide({
          tickId,
          round,
          maxRounds,
          board: assembled.board,
          boardBytes: assembled.byteLength,
          truncated: assembled.truncated,
          tools,
          signal: workers.treeSignal,
          session: {
            generation: workingSession.generation,
            sessionId: workingSession.sessionId,
            wakeCount: workingSession.wakeCount,
            workingContext: sessionWorkingContext,
            ...(workingSession.handoffBrief ? { handoffBrief: workingSession.handoffBrief } : {}),
            ...(advancedSession.rotatedReason ? { rotatedReason: advancedSession.rotatedReason } : {}),
            ...(advancedSession.hardReset !== undefined ? { hardReset: advancedSession.hardReset } : {}),
          },
        }),
      );
      decidePromise.catch(() => undefined);

      let decision;
      try {
        decision = await Promise.race([decidePromise, abortRace]);
      } catch (error) {
        if (activeAbortReason()) break;
        throw error;
      } finally {
        if (onAbort) workers.treeSignal.removeEventListener('abort', onAbort);
      }

      if (activeAbortReason()) break;
      if (decision.trackUpdates?.length) collectedTrackUpdates.push(...decision.trackUpdates);
      if (decision.publishBlackboardFindings?.length) {
        collectedBlackboardFindings.push(...decision.publishBlackboardFindings);
      }
      if (decision.sessionUpdates) collectedSessionUpdates.push(decision.sessionUpdates);
      if (decision.wakeAfterMs !== undefined) wakeAfterMs = decision.wakeAfterMs;
      if (decision.continueTick !== true) break;
    }

    const preCommitAbort = activeAbortReason();
    if (preCommitAbort) {
      await workers.abortTree(preCommitAbort);
      return makeEarlyOutcome('aborted', preCommitAbort, {
        roundsUsed,
        boardBytes: lastBoardBytes,
        truncated: anyTruncated,
        harvestedCount: harvestedMap.size,
      });
    }

    const harvestedReports = [...harvestedMap.values()];
    const harvestedIds = [...harvestedMap.keys()];
    const requestMasteredIds = new Set<string>([
      ...(request.masteredFactIds ?? []),
      ...(request.masteredConceptIds ?? []),
    ]);

    let commitResult;
    try {
      commitResult = await host.lockedTx(async tx => {
        const txEntryAbort = activeAbortReason();
        if (txEntryAbort) throw new PreemptedRollbackError(txEntryAbort);

        const commitNow = now();
        const blocked = await boundedBackgroundBlock(tx, commitNow, true);
        if (blocked) return { kind: 'blocked' as const, blocked };

        const liveAuthTick = await readAuthChangedTick(tx);
        const [trackRead, cardRead, masteryRead] = await Promise.all([
          readTrackLedger(tx, commitNow),
          readStoredCards(tx),
          readStructuredMasteredIds(tx, maySend),
        ]);
        const liveTracks = trackRead.tracks;
        const liveCards = cardRead.cards;
        const txTruncated = trackRead.truncated || cardRead.truncated || masteryRead.truncated;

        const committedTracks: string[] = [];
        const casConflicts: string[] = [];
        const withdrawnIds: FactId[] = [];
        let rejectedFindings = 0;

        // S7: If auth_changed_tick moved since hydrate, run proveAuthDisjoint across all closures.
        const changedAuthFacts = new Set<string>();
        if (liveAuthTick !== hydrated.authChangedTick) {
          const affectedIds = new Set<string>();
          for (const card of liveCards.values()) {
            for (const id of card.scopeFactIds ?? []) affectedIds.add(id);
            for (const id of card.verifiedClosureIds ?? []) affectedIds.add(id);
            for (const w of card.witnesses) affectedIds.add(w.id);
          }
          for (const rep of harvestedReports) {
            for (const id of rep.scopeFactIds) affectedIds.add(id);
            for (const id of rep.verifiedClosureIds) affectedIds.add(id);
            for (const w of rep.witnesses) affectedIds.add(w.id);
          }
          for (const intent of collectedTrackUpdates) {
            for (const id of intent.scopeFactIds ?? []) affectedIds.add(id);
            for (const id of liveTracks.get(intent.trackId)?.scopeFactIds ?? []) affectedIds.add(id);
          }
          for (const f of collectedBlackboardFindings) {
            for (const w of f.witnesses) affectedIds.add(w.id);
          }
          if (affectedIds.size > 0) {
            const proof = await proveAuthDisjoint(tx, hydrated.authChangedTick, [...affectedIds]);
            if (!proof.disjoint) {
              if (proof.facts.length === 0 || proof.selections.length > 0) {
                throw new PreemptedRollbackError('auth_revoked');
              }
              for (const fid of proof.facts) changedAuthFacts.add(fid);
            }
          }
        }

        // S6: Re-verify every existing ready card's full witness closure & silently withdraw revoked/erased/held.
        for (const [cardId, card] of [...liveCards.entries()]) {
          if (card.status !== 'ready') continue;
          if (!card.witnesses.length || !card.scopeFactIds?.length) {
            liveCards.set(cardId, {
              ...card,
              status: 'withdrawn_revoked',
              withdrawnReason: 'closure_invalid',
              updatedAtMs: commitNow,
            });
            withdrawnIds.push(cardId);
            continue;
          }
          const closure = await verifyWitnessClosure(
            tx,
            card.scopeFactIds,
            card.witnesses,
            maySend,
            {
              ...(card.deletionWatermark !== undefined
                ? { expectedDeletionWatermark: card.deletionWatermark }
                : {}),
              nowMs: commitNow,
            },
          );
          if (closure.blockedReason) return { kind: 'blocked' as const, blocked: closure.blockedReason };
          if (closure.verified.length !== card.witnesses.length || closure.rejected.length > 0) {
            liveCards.set(cardId, {
              ...card,
              status: 'withdrawn_revoked',
              withdrawnReason: closure.failureReason ?? 'revoked',
              updatedAtMs: commitNow,
            });
            withdrawnIds.push(cardId);
          }
        }

        // S4 + S5 + S7: Re-verify harvested report witnesses against original scopeFactIds inside lockedTx.
        const verifiedReports: StructuredWorkerReport[] = [];
        const verifiedClosureByWorker = new Map<string, ReadonlySet<string>>();
        const allVerifiedWorkerClosureIds = new Set<FactId>();
        for (const report of harvestedReports) {
          if (report.status === 'completed' && report.witnesses.length > 0) {
            const touchedByDrift =
              changedAuthFacts.size > 0
              && [
                ...report.scopeFactIds,
                ...report.verifiedClosureIds,
                ...report.witnesses.map(w => w.id),
              ].some(id => changedAuthFacts.has(id));
            if (touchedByDrift) {
              const allIds = [...new Set([...report.rejectedWitnessIds, ...report.witnesses.map(w => w.id)])];
              rejectedFindings += report.witnesses.length;
              verifiedReports.push({
                ...report,
                summary: 'witness_revoked',
                findings: [],
                witnesses: [],
                verifiedClosureIds: [],
                rejectedWitnessIds: allIds,
                progressVerified: false,
              });
              continue;
            }
            const closure = await verifyWitnessClosure(
              tx,
              report.scopeFactIds,
              report.witnesses,
              maySend,
              {
                ...(report.deletionWatermark !== undefined
                  ? { expectedDeletionWatermark: report.deletionWatermark }
                  : {}),
                nowMs: commitNow,
              },
            );
            if (closure.blockedReason) return { kind: 'blocked' as const, blocked: closure.blockedReason };
            const mergedRejected = [...new Set([...report.rejectedWitnessIds, ...closure.rejected])];
            const revoked =
              closure.rejected.length > 0
              || (closure.verified.length === 0 && report.witnesses.length > 0);
            const progressOk =
              !revoked
              && report.progressVerified
              && mergedRejected.length === 0
              && (closure.verified.length > 0 || report.findings.some(f => f.sandboxPassed === true));
            verifiedReports.push({
              ...report,
              ...(revoked
                ? { summary: closure.failureReason ?? 'witness_revoked', findings: [] }
                : {}),
              witnesses: closure.verified,
              verifiedClosureIds: closure.closureIds,
              deletionWatermark: closure.deletionWatermark,
              rejectedWitnessIds: mergedRejected,
              progressVerified: progressOk,
            });
            if (closure.rejected.length > 0) rejectedFindings += closure.rejected.length;
            if (!revoked && closure.verified.length > 0 && closure.rejected.length === 0) {
              const wClosure = new Set<string>([...closure.closureIds, ...closure.verified.map(w => w.id)]);
              verifiedClosureByWorker.set(report.workerId, wClosure);
              for (const id of wClosure) allVerifiedWorkerClosureIds.add(id as FactId);
            }
          } else {
            verifiedReports.push(report);
          }
        }

        // Compute track streak & 2-consecutive-no-progress backoff updates.
        const trackWrites = new Map<string, TrackLedgerRecord>();
        for (const report of verifiedReports) {
          if (report.status !== 'completed') continue;
          const current = trackWrites.get(report.trackId) ?? liveTracks.get(report.trackId);
          const streak = report.progressVerified ? 0 : (current?.noProgressStreak ?? 0) + 1;
          const backoffMs = computeNoProgressBackoffMs(streak, baseBackoffMs);
          const nextRecord: TrackLedgerRecord = {
            trackId: report.trackId,
            rootBasis: current?.rootBasis ?? report.rootBasis,
            pool: current?.pool ?? report.pool,
            status: backoffMs !== undefined ? 'WAIT' : 'active',
            version: (current?.version ?? 0) + 1,
            summaryLines: clampTrackLines(
              current ? [current.summaryLines[0] ?? report.summary, report.summary] : [report.summary],
            ),
            noProgressStreak: streak,
            ...(backoffMs !== undefined ? { waitUntilMs: commitNow + backoffMs } : {}),
            lastAuthTick: liveAuthTick,
            updatedAtMs: commitNow,
            scopeFactIds: current?.scopeFactIds ?? report.scopeFactIds,
          };
          trackWrites.set(report.trackId, nextRecord);
        }

        // C5: Apply explicit track updates with CAS against trackWrites ?? liveTracks.
        for (const intent of collectedTrackUpdates) {
          const base = trackWrites.get(intent.trackId) ?? liveTracks.get(intent.trackId);
          const intentScope = intent.scopeFactIds ?? base?.scopeFactIds ?? [];
          if (changedAuthFacts.size > 0 && intentScope.some(id => changedAuthFacts.has(id))) {
            casConflicts.push(intent.trackId);
            continue;
          }
          const currentVersion = base?.version ?? 0;
          if (currentVersion !== intent.expectedVersion) {
            casConflicts.push(intent.trackId);
            continue;
          }
          const nextStatus = intent.status ?? base?.status ?? 'active';
          const keepWait = nextStatus === 'WAIT' && base?.waitUntilMs !== undefined;
          const nextRecord: TrackLedgerRecord = {
            trackId: intent.trackId,
            rootBasis: intent.rootBasis,
            pool: intent.pool ?? base?.pool ?? 'long_horizon_prep',
            status: nextStatus,
            version: currentVersion + 1,
            summaryLines: clampTrackLines(intent.summaryLines),
            noProgressStreak: base?.noProgressStreak ?? 0,
            ...(keepWait ? { waitUntilMs: base.waitUntilMs } : {}),
            lastAuthTick: liveAuthTick,
            updatedAtMs: commitNow,
            scopeFactIds: intentScope,
          };
          trackWrites.set(intent.trackId, nextRecord);
        }

        // S8 + C8: Consolidate verified reports, merge monotonically, and reconcile structured + persisted mastery.
        const freshCards = consolidateWorkerReports(verifiedReports, commitNow);
        const mergedCards = mergeCardsMonotonically(liveCards, freshCards);

        const combinedMastered = new Set<string>([
          ...masteryRead.masteredIds,
          ...requestMasteredIds,
        ]);
        for (const card of mergedCards.values()) {
          if (card.status === 'withdrawn_mastered' && card.masteredWithdrawalBasis) {
            for (const id of card.masteredWithdrawalBasis.masteredIds) combinedMastered.add(id);
          }
        }
        const masterySource = masteryRead.structuredIds.size > 0 && requestMasteredIds.size === 0
          ? 'structured_fact'
          : 'request';
        const { updated: reconciledCards, withdrawnIds: newlyMasteredIds } =
          reconcileMasteredPreparations(
            [...mergedCards.values()],
            combinedMastered,
            commitNow,
            masterySource,
          );
        for (const id of newlyMasteredIds) {
          if (!withdrawnIds.includes(id)) withdrawnIds.push(id);
        }

        // S5: Verify blackboard findings strictly against verified worker closures in this tick.
        const companionMod = deps.modules?.find(m => m.definition.name === 'companion');
        const command = companionMod ? host.boundHandler([companionMod], hooks, tx) : undefined;
        for (const finding of collectedBlackboardFindings) {
          if (!finding.witnesses.length) {
            rejectedFindings += 1;
            continue;
          }
          const allowedSet = finding.workerId
            ? verifiedClosureByWorker.get(finding.workerId)
            : allVerifiedWorkerClosureIds;
          if (!allowedSet || allowedSet.size === 0) {
            rejectedFindings += 1;
            continue;
          }
          if (
            finding.witnesses.some(
              w => !w || typeof w.id !== 'string' || !allowedSet.has(w.id) || changedAuthFacts.has(w.id),
            )
          ) {
            rejectedFindings += 1;
            continue;
          }
          const closure = await verifyWitnessClosure(
            tx,
            [...allowedSet] as FactId[],
            finding.witnesses,
            maySend,
            { nowMs: commitNow },
          );
          if (closure.blockedReason) return { kind: 'blocked' as const, blocked: closure.blockedReason };
          if (closure.verified.length !== finding.witnesses.length || closure.rejected.length > 0) {
            rejectedFindings += 1;
            continue;
          }
          const preCmdAbort = activeAbortReason();
          if (preCmdAbort) throw new PreemptedRollbackError(preCmdAbort);
          if (command) {
            const entryId = factId(stableId('thin-brain-bb', tickId, finding.summary.slice(0, 64)));
            await command({
              actor: 'companion',
              purpose: RESEARCH_PURPOSE,
              type: recordBlackboardCommand,
              id: commandId(stableId('thin-brain-bb-cmd', tickId, entryId)),
              input: {
                action: 'append',
                id: entryId,
                entry: {
                  kind: 'finding',
                  summary: finding.summary.slice(0, 600),
                  ...(finding.detail ? { detail: finding.detail.slice(0, 4_000) } : {}),
                  refs: closure.verified.map(w => ({ id: w.id, rev: w.rev })),
                  ownerRunId: tickId,
                  entryVersion: 1,
                },
              },
            });
          }
        }

        let nextSession = workingSession;
        let nextRotatedReason = advancedSession.rotatedReason;
        let nextHardReset = advancedSession.hardReset;
        const liveAuthNum = parseAuthTickNumber(liveAuthTick);
        if (liveAuthNum !== nextSession.authChangedTick) {
          // Discard pre-drift collectedSessionUpdates and re-read live snapshot inside tx.
          const liveSnap = await readSessionEnvironmentSnapshot(tx, commitNow, {
            providerKey: resolvedProviderKey,
            ...(resolvedContextLimit !== undefined
              ? { contextWindowLimit: resolvedContextLimit }
              : {}),
          });
          const driftEnv = { ...liveSnap.env, authChangedTick: liveAuthNum };
          const driftDecision = evaluateSessionRotation(nextSession, driftEnv);
          if (driftDecision.rotate) {
            nextSession = await rotateOrResetSession(
              nextSession,
              driftDecision,
              driftEnv,
              liveSnap.baselineSnapshot,
            );
            nextRotatedReason = driftDecision.reason;
            nextHardReset = driftDecision.hardReset;
          }
        } else {
          for (const update of collectedSessionUpdates) {
            nextSession = applySessionUpdates(nextSession, update);
          }
        }

        // S7: Final preemption / abort check right before committing writes.
        const preWriteAbort = activeAbortReason();
        if (preWriteAbort) throw new PreemptedRollbackError(preWriteAbort);

        await tx.withLearnerWrite(async tick => {
          await writeOrchestratorSession(tx, tick, nextSession);
          for (const record of trackWrites.values()) {
            await upsertLedgerEffect(
              tx,
              tick,
              TRACK_LEDGER_OWNER,
              THIN_BRAIN_TRACK_LEDGER_LABEL,
              record.trackId,
              record as unknown as JsonObject,
            );
            committedTracks.push(record.trackId);
          }
          for (const report of verifiedReports) {
            await upsertLedgerEffect(
              tx,
              tick,
              WORKER_LEDGER_OWNER,
              THIN_BRAIN_WORKER_LEDGER_LABEL,
              report.workerId,
              {
                workerId: report.workerId,
                trackId: report.trackId,
                status: report.status,
                progressVerified: report.progressVerified,
                spentMicros: report.spentMicros,
                releasedMicros: report.releasedMicros,
                witnessCount: report.witnesses.length,
                writeViolations: report.writeViolations.length,
                finishedAtMs: report.finishedAtMs,
              },
            );
          }
          for (const card of reconciledCards) {
            await upsertLedgerEffect(
              tx,
              tick,
              CARD_LEDGER_OWNER,
              THIN_BRAIN_CARD_LEDGER_LABEL,
              card.cardId,
              card as unknown as JsonObject,
            );
          }
          for (const masteredId of [...requestMasteredIds, ...masteryRead.structuredIds]) {
            await upsertLedgerEffect(
              tx,
              tick,
              MASTERY_LEDGER_OWNER,
              THIN_BRAIN_MASTERY_LEDGER_LABEL,
              masteredId,
              {
                id: masteredId,
                source: masteryRead.structuredIds.has(masteredId) ? 'structured_fact' : 'request',
                recordedAtMs: commitNow,
              },
            );
          }
          await upsertLedgerEffect(tx, tick, TICK_LEDGER_OWNER, THIN_BRAIN_TICK_LEDGER_LABEL, tickId, {
            tickId,
            roundsUsed,
            boardBytes: lastBoardBytes,
            truncated: anyTruncated || txTruncated,
            harvestedCount: verifiedReports.length,
            inFlightCount: workers.inFlight().length,
            authChangedTick: liveAuthTick,
            committedAtMs: commitNow,
          });
          // Last-instant check before PG COMMIT so preemption always triggers atomic ROLLBACK.
          const finalAbort = activeAbortReason();
          if (finalAbort) throw new PreemptedRollbackError(finalAbort);
        });

        return {
          kind: 'ok' as const,
          truncated: txTruncated,
          committedTracks,
          casConflicts,
          rejectedFindings,
          consolidatedCards: projectLearnerVisibleCards(reconciledCards),
          withdrawnCardIds: withdrawnIds,
          sessionGeneration: nextSession.generation,
          ...(nextRotatedReason !== undefined ? { sessionRotatedReason: nextRotatedReason } : {}),
          ...(nextHardReset !== undefined ? { sessionHardReset: nextHardReset } : {}),
        };
      });
    } catch (error) {
      if (error instanceof PreemptedRollbackError) {
        await workers.abortTree(error.reason);
        return makeEarlyOutcome('aborted', error.reason, {
          roundsUsed,
          boardBytes: lastBoardBytes,
          truncated: anyTruncated,
          harvestedCount: harvestedReports.length,
        });
      }
      throw error;
    }

    if (commitResult.kind === 'blocked') {
      if (workers.inFlight().length > 0) await workers.abortTree(commitResult.blocked);
      if (commitResult.blocked === 'care_paused') {
        await host
          .lockedTx(tx =>
            tx.withLearnerWrite(tick => resetOrchestratorSessionForCarePause(tx, tick, now())),
          )
          .catch(() => undefined);
      }
      return makeEarlyOutcome('blocked', commitResult.blocked, {
        roundsUsed,
        boardBytes: lastBoardBytes,
        truncated: anyTruncated,
        harvestedCount: harvestedReports.length,
      });
    }

    // C9: Ack harvested reports ONLY after lockedTx has durably committed!
    if (harvestedIds.length > 0) {
      workers.ack_worker_reports(harvestedIds);
    }

    return {
      status: 'yielded',
      tickId,
      yielded: true,
      roundsUsed,
      boardBytes: lastBoardBytes,
      truncated: anyTruncated || commitResult.truncated,
      harvestedCount: harvestedReports.length,
      inFlightCount: workers.inFlight().length,
      committedTracks: commitResult.committedTracks,
      casConflicts: commitResult.casConflicts,
      rejectedFindings: commitResult.rejectedFindings,
      consolidatedCards: commitResult.consolidatedCards,
      withdrawnCardIds: commitResult.withdrawnCardIds,
      ...(wakeAfterMs !== undefined ? { wakeAfterMs } : {}),
      sessionGeneration: commitResult.sessionGeneration,
      ...(commitResult.sessionRotatedReason
        ? { sessionRotatedReason: commitResult.sessionRotatedReason }
        : {}),
      ...(commitResult.sessionHardReset !== undefined
        ? { sessionHardReset: commitResult.sessionHardReset }
        : {}),
    };
  }

  // C9: Single-flight serial lock around runTick, always released in finally.
  async function runTick(request: ThinBrainTickRequest = {}): Promise<ThinBrainTickOutcome> {
    const prev = tickLockTail;
    let release!: () => void;
    tickLockTail = new Promise<void>(resolve => {
      release = resolve;
    });
    await prev;
    try {
      return await runTickUnlocked(request);
    } finally {
      release();
    }
  }

  return {
    runTick,
    notifyForegroundStart: (reason = PREEMPTED_REASON) => workers.abortTree(reason),
    readLearnerCards: () =>
      host.snapshot(async tx => {
        const readNow = now();
        if ((await readCarePauseStatus(tx, readNow)).active) return [];
        const [{ cards }, { masteredIds }] = await Promise.all([
          readStoredCards(tx),
          readStructuredMasteredIds(tx, maySend),
        ]);
        const authorized: ConsolidatedLearnerCard[] = [];
        for (const card of cards.values()) {
          if (card.status !== 'ready' || !card.witnesses.length || !card.scopeFactIds?.length) {
            continue;
          }
          const mastered =
            masteredIds.has(card.targetRef.id)
            || (card.conceptIds.length > 0 && card.conceptIds.every(id => masteredIds.has(id)));
          if (mastered) continue;
          const closure = await verifyWitnessClosure(
            tx,
            card.scopeFactIds,
            card.witnesses,
            maySend,
            {
              ...(card.deletionWatermark !== undefined
                ? { expectedDeletionWatermark: card.deletionWatermark }
                : {}),
              nowMs: readNow,
            },
          );
          if (
            !closure.blockedReason
            && closure.verified.length === card.witnesses.length
            && closure.rejected.length === 0
          ) {
            authorized.push(card);
          }
        }
        return projectLearnerVisibleCards(authorized);
      }),
    readTrackStates: () => host.snapshot(async tx => [...(await readTrackLedger(tx, now())).tracks.values()]),
    readOrchestratorSession: () => host.snapshot(tx => readOrchestratorSession(tx)),
    workers,
    dispose: () => workers.dispose(),
  };
}

export type ThinBrainOrchestrator = ReturnType<typeof openThinBrainOrchestrator>;
