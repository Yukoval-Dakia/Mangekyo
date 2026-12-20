import {
  commandId,
  factId,
  listEffectRows,
  newUlid,
  patchEffectResult,
  readAuthChangedTick,
  readObjectCatalog,
  recordCompletedEffect,
  type Db,
  type DbTransaction,
  type ExternalSourceRecipient,
  type FactId,
  type JsonObject,
  type LoadedModule,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { inquiryBacklogEntry, inquiryBacklogEntryType } from '@mangekyo/module-companion/views/inquiry-backlog';
import { recordBlackboardCommand } from '@mangekyo/module-companion/views/research-blackboard';
import {
  campaignArcType,
  resolveCampaignArc,
  type CampaignArcInput,
} from '@mangekyo/module-plan/views/campaign-arc';
import { PREEMPTED_REASON, type LanePreemptionController } from '@mangekyo/temporal';
import type { CodeSandboxRunRequest } from '@mangekyo/executor-code-sandbox';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { stableId, studioHost } from '../core/identity.ts';
import { backgroundBlock } from './faculty-budget.ts';
import {
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_MAX_PER_ROOT_BASIS,
  RESEARCH_PURPOSE,
  openWorkerPrimitivesRuntime,
  verifyWitnessClosure,
  type StructuredWorkerReport,
  type TreeBudgetSnapshot,
  type WorkerCancelReceipt,
  type WorkerContextMode,
  type WorkerDispatchOutcome,
  type WorkerDispatchSpec,
  type WorkerExecutor,
  type WorkerFactRefWitness,
  type WorkerFindingPayload,
  type WorkerInFlightSnapshot,
  type WorkerPool,
  type WorkerPoolFloors,
  type WorkerPrimitivesRuntime,
} from './worker-primitives.ts';

export const MAX_SITUATION_BOARD_BYTES = 5_120;
export const MAX_TICK_DECISION_ROUNDS = 3;
export const NO_PROGRESS_BACKOFF_THRESHOLD = 2;
export const DEFAULT_BASE_BACKOFF_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 24 * 60 * 60_000;

export const THIN_BRAIN_TRACK_LEDGER_LABEL = 'thin-brain-track-ledger-v1';
export const THIN_BRAIN_WORKER_LEDGER_LABEL = 'thin-brain-worker-ledger-v1';
export const THIN_BRAIN_TICK_LEDGER_LABEL = 'thin-brain-tick-v1';
export const THIN_BRAIN_CARD_LEDGER_LABEL = 'thin-brain-consolidated-card-v1';

const TRACK_LEDGER_OWNER = stableId('thin-brain-track-ledger');
const WORKER_LEDGER_OWNER = stableId('thin-brain-worker-ledger');
const TICK_LEDGER_OWNER = stableId('thin-brain-tick-ledger');
const CARD_LEDGER_OWNER = stableId('thin-brain-card-ledger');

export type MlBriefingSignalItem = Readonly<{
  refId: string;
  signal: string;
  score: number;
}>;

export type MlBriefingSummary = Readonly<{
  digest: string;
  items: readonly MlBriefingSignalItem[];
}>;

export type TrackStatus = 'active' | 'WAIT' | 'completed' | 'dismissed';

export type TrackLedgerRecord = Readonly<{
  trackId: string;
  rootBasis: string;
  pool: WorkerPool;
  status: TrackStatus;
  version: number;
  summaryLines: readonly string[];
  noProgressStreak: number;
  waitUntilMs?: number;
  lastAuthTick: Tick;
  updatedAtMs: number;
  scopeFactIds: readonly FactId[];
}>;

export type CompactTrackEntry = Readonly<{
  trackId: string;
  rootBasis: string;
  pool: WorkerPool;
  status: TrackStatus;
  noProgressStreak: number;
  waitUntilMs?: number;
  lines: readonly string[];
}>;

export type CompactInFlightEntry = Readonly<{
  workerId: string;
  trackId: string;
  rootBasis: string;
  pool: WorkerPool;
  context_mode: WorkerContextMode;
  reservedMicros: number;
  elapsedMs: number;
}>;

export type CompactReportEntry = Readonly<{
  workerId: string;
  trackId: string;
  status: StructuredWorkerReport['status'];
  verdict?: StructuredWorkerReport['verdict'];
  progressVerified: boolean;
  witnessCount: number;
  spentMicros: number;
  summary: string;
}>;

export type CampaignDigest = Readonly<{
  phase: string;
  allowNewBlindSpots: boolean;
  calmShield: boolean;
  daysToExam: number | null;
}>;

export type ThinBrainSituationBoard = Readonly<{
  boardVersion: 1;
  tickId: string;
  nowMs: number;
  authChangedTick: Tick;
  campaign?: CampaignDigest;
  mlBriefing?: MlBriefingSummary;
  budget: TreeBudgetSnapshot;
  pools: Readonly<{
    maxConcurrency: number;
    maxPerRootBasis: number;
    exploratoryEnabled: boolean;
    activeByPool: Readonly<Record<WorkerPool, number>>;
  }>;
  activeTracks: readonly CompactTrackEntry[];
  inFlightWorkers: readonly CompactInFlightEntry[];
  completedWorkerReports: readonly CompactReportEntry[];
}>;

export type AssembledSituationBoard = Readonly<{
  board: ThinBrainSituationBoard;
  serialized: string;
  byteLength: number;
  truncated: boolean;
}>;

export type ConsolidatedLearnerCard = Readonly<{
  cardId: FactId;
  groupKey: string;
  title: string;
  summary: string;
  targetRef: Readonly<{ id: FactId; rev: number }>;
  conceptIds: readonly FactId[];
  sourceId?: FactId;
  chapterId?: string;
  witnesses: readonly WorkerFactRefWitness[];
  autonomy: 'green_reversible' | 'yellow_proposal';
  undoToken?: string;
  status: 'ready' | 'withdrawn_mastered';
  updatedAtMs: number;
}>;

export type LearnerVisibleCard = Readonly<{
  cardId: FactId;
  title: string;
  summary: string;
  targetRef: Readonly<{ id: FactId; rev: number }>;
  undoToken?: string;
}>;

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
  tools: ThinBrainDecisionTools;
  signal: AbortSignal;
}>;

export type ThinBrainDecisionResult = Readonly<{
  continueTick?: boolean;
  trackUpdates?: readonly ThinBrainTrackUpdateIntent[];
  publishBlackboardFindings?: readonly ThinBrainBlackboardFindingIntent[];
  wakeAfterMs?: number;
}>;

export type ThinBrainDecider = (ctx: ThinBrainDecisionContext) => Promise<ThinBrainDecisionResult>;

export type ThinBrainTickRequest = Readonly<{
  tickId?: string;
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
  harvestedCount: number;
  inFlightCount: number;
  committedTracks: readonly string[];
  casConflicts: readonly string[];
  rejectedFindings: number;
  consolidatedCards: readonly LearnerVisibleCard[];
  withdrawnCardIds: readonly FactId[];
  wakeAfterMs?: number;
}>;

const cleanSingleLine = (text: string, maxChars: number) =>
  text.replace(/[\r\n\t]+/g, ' ').trim().slice(0, maxChars);

export function clampTrackLines(lines: readonly string[], maxCharsPerLine = 96): readonly string[] {
  const cleaned = lines
    .map(line => cleanSingleLine(line, maxCharsPerLine))
    .filter(line => line.length > 0)
    .slice(0, 2);
  return cleaned.length > 0 ? cleaned : ['(empty)'];
}

export function computeNoProgressBackoffMs(
  streak: number,
  baseBackoffMs = DEFAULT_BASE_BACKOFF_MS,
): number | undefined {
  if (streak < NO_PROGRESS_BACKOFF_THRESHOLD) return undefined;
  const exponent = Math.min(10, streak - NO_PROGRESS_BACKOFF_THRESHOLD);
  return Math.min(MAX_BACKOFF_MS, baseBackoffMs * 2 ** exponent);
}

function byteLen(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function assembleSituationBoard(input: Readonly<{
  tickId: string;
  nowMs: number;
  authChangedTick: Tick;
  campaign?: CampaignDigest;
  mlBriefing?: MlBriefingSummary;
  budget: TreeBudgetSnapshot;
  maxConcurrency: number;
  maxPerRootBasis: number;
  exploratoryEnabled: boolean;
  tracks: readonly TrackLedgerRecord[];
  inFlight: readonly WorkerInFlightSnapshot[];
  reports: readonly StructuredWorkerReport[];
}>): AssembledSituationBoard {
  const activeByPool: Record<WorkerPool, number> = { high_priority: 0, long_horizon_prep: 0, exploratory: 0 };
  for (const w of input.inFlight) activeByPool[w.pool] += 1;

  let mlBriefing: MlBriefingSummary | undefined = input.mlBriefing
    ? {
        digest: cleanSingleLine(input.mlBriefing.digest, 220),
        items: input.mlBriefing.items.slice(0, 8).map(item => ({
          refId: cleanSingleLine(item.refId, 48),
          signal: cleanSingleLine(item.signal, 48),
          score: Number.isFinite(item.score) ? Math.round(item.score * 1000) / 1000 : 0,
        })),
      }
    : undefined;

  let activeTracks: CompactTrackEntry[] = input.tracks.slice(0, 16).map(t => ({
    trackId: t.trackId,
    rootBasis: cleanSingleLine(t.rootBasis, 48),
    pool: t.pool,
    status: t.status,
    noProgressStreak: t.noProgressStreak,
    ...(t.waitUntilMs !== undefined ? { waitUntilMs: t.waitUntilMs } : {}),
    lines: clampTrackLines(t.summaryLines, 96),
  }));

  let inFlightWorkers: CompactInFlightEntry[] = input.inFlight.slice(0, 12).map(w => ({
    workerId: w.workerId,
    trackId: w.trackId,
    rootBasis: cleanSingleLine(w.rootBasis, 48),
    pool: w.pool,
    context_mode: w.context_mode,
    reservedMicros: w.reservedMicros,
    elapsedMs: Math.max(0, input.nowMs - w.startedAtMs),
  }));

  let completedWorkerReports: CompactReportEntry[] = input.reports.slice(0, 12).map(r => ({
    workerId: r.workerId,
    trackId: r.trackId,
    status: r.status,
    ...(r.verdict ? { verdict: r.verdict } : {}),
    progressVerified: r.progressVerified,
    witnessCount: r.witnesses.length,
    spentMicros: r.spentMicros,
    summary: cleanSingleLine(r.summary, 120),
  }));

  const build = (): ThinBrainSituationBoard => ({
    boardVersion: 1,
    tickId: input.tickId,
    nowMs: input.nowMs,
    authChangedTick: input.authChangedTick,
    ...(input.campaign ? { campaign: input.campaign } : {}),
    ...(mlBriefing ? { mlBriefing } : {}),
    budget: input.budget,
    pools: {
      maxConcurrency: input.maxConcurrency,
      maxPerRootBasis: input.maxPerRootBasis,
      exploratoryEnabled: input.exploratoryEnabled,
      activeByPool,
    },
    activeTracks,
    inFlightWorkers,
    completedWorkerReports,
  });

  let board = build();
  let truncated = false;
  if (byteLen(board) > MAX_SITUATION_BOARD_BYTES) {
    truncated = true;
    if (mlBriefing) {
      mlBriefing = { digest: mlBriefing.digest.slice(0, 80), items: mlBriefing.items.slice(0, 3) };
      board = build();
    }
    if (byteLen(board) > MAX_SITUATION_BOARD_BYTES && mlBriefing) {
      mlBriefing = { digest: mlBriefing.digest.slice(0, 48), items: [] };
      board = build();
    }
    while (byteLen(board) > MAX_SITUATION_BOARD_BYTES && completedWorkerReports.length > 1) {
      completedWorkerReports = completedWorkerReports.slice(0, completedWorkerReports.length - 1);
      board = build();
    }
    if (byteLen(board) > MAX_SITUATION_BOARD_BYTES) {
      completedWorkerReports = completedWorkerReports.map(r => ({ ...r, summary: r.summary.slice(0, 48) }));
      activeTracks = activeTracks.map(t => ({ ...t, lines: clampTrackLines(t.lines, 44) }));
      board = build();
    }
    while (byteLen(board) > MAX_SITUATION_BOARD_BYTES && activeTracks.length > 1) {
      activeTracks = activeTracks.slice(0, activeTracks.length - 1);
      board = build();
    }
    while (byteLen(board) > MAX_SITUATION_BOARD_BYTES && inFlightWorkers.length > 1) {
      inFlightWorkers = inFlightWorkers.slice(0, inFlightWorkers.length - 1);
      board = build();
    }
    if (byteLen(board) > MAX_SITUATION_BOARD_BYTES) {
      mlBriefing = undefined;
      completedWorkerReports = [];
      activeTracks = activeTracks.slice(0, 1).map(t => ({ ...t, lines: [t.lines[0]?.slice(0, 24) ?? ''] }));
      board = build();
    }
  }
  const serialized = JSON.stringify(board);
  return {
    board,
    serialized,
    byteLength: Buffer.byteLength(serialized, 'utf8'),
    truncated,
  };
}

export function consolidationGroupKey(
  finding: WorkerFindingPayload,
  fallbackTargetId: FactId,
): string {
  if (finding.sourceId && finding.chapterId) return `source:${finding.sourceId}:chapter:${finding.chapterId}`;
  if (finding.sourceId) return `source:${finding.sourceId}`;
  if (finding.chapterId) return `chapter:${finding.chapterId}`;
  if (finding.misconceptionKey) return `misconception:${finding.misconceptionKey}`;
  if (finding.conceptIds?.length) return `concepts:${[...new Set(finding.conceptIds)].sort().join(',')}`;
  return `target:${finding.targetFactId ?? fallbackTargetId}`;
}

export function consolidateWorkerReports(
  reports: readonly StructuredWorkerReport[],
  nowMs: number,
): readonly ConsolidatedLearnerCard[] {
  const refutedGroups = new Set<string>();
  const refutedTargetIds = new Set<string>();
  for (const report of reports) {
    if (report.status !== 'completed' || report.context_mode !== 'blind') continue;
    const defaultTarget = report.witnesses[0]?.id;
    if (!defaultTarget) continue;
    if (report.verdict === 'refuted' && report.findings.length === 0) {
      for (const w of report.witnesses) refutedTargetIds.add(w.id);
    }
    for (const finding of report.findings) {
      if (report.verdict === 'refuted' || finding.verdict === 'refuted' || finding.sandboxPassed === false) {
        refutedGroups.add(consolidationGroupKey(finding, defaultTarget));
      }
    }
  }

  type GroupBucket = {
    readonly groupKey: string;
    title: string;
    summaries: string[];
    targetRef: Readonly<{ id: FactId; rev: number }>;
    conceptIds: Set<FactId>;
    sourceId?: FactId;
    chapterId?: string;
    witnesses: Map<string, WorkerFactRefWitness>;
    autonomy: 'green_reversible' | 'yellow_proposal';
  };

  const groups = new Map<string, GroupBucket>();
  for (const report of reports) {
    if (report.status !== 'completed' || report.witnesses.length === 0) continue;
    const primaryWitness = report.witnesses[0]!;
    for (const finding of report.findings) {
      if (finding.verdict === 'refuted' || finding.sandboxPassed === false) continue;
      const key = consolidationGroupKey(finding, primaryWitness.id);
      const targetId = finding.targetFactId ?? primaryWitness.id;
      if (refutedGroups.has(key) || refutedTargetIds.has(targetId)) continue;
      const existing = groups.get(key);
      const matchedWitness = report.witnesses.find(w => w.id === targetId) ?? primaryWitness;
      const targetRef = { id: matchedWitness.id, rev: finding.targetRev ?? matchedWitness.rev };
      if (!existing) {
        const witnesses = new Map<string, WorkerFactRefWitness>();
        for (const w of report.witnesses) witnesses.set(`${w.id}:${w.rev}:${w.epoch}`, w);
        groups.set(key, {
          groupKey: key,
          title: cleanSingleLine(finding.title ?? finding.summary, 64),
          summaries: [cleanSingleLine(finding.summary, 160)],
          targetRef,
          conceptIds: new Set(finding.conceptIds ?? []),
          ...(finding.sourceId ? { sourceId: finding.sourceId } : {}),
          ...(finding.chapterId ? { chapterId: finding.chapterId } : {}),
          witnesses,
          autonomy: finding.autonomy ?? 'green_reversible',
        });
      } else {
        const line = cleanSingleLine(finding.summary, 160);
        if (!existing.summaries.includes(line)) existing.summaries.push(line);
        for (const cid of finding.conceptIds ?? []) existing.conceptIds.add(cid);
        for (const w of report.witnesses) existing.witnesses.set(`${w.id}:${w.rev}:${w.epoch}`, w);
        if (finding.autonomy === 'yellow_proposal') existing.autonomy = 'yellow_proposal';
      }
    }
  }

  const cards: ConsolidatedLearnerCard[] = [];
  for (const bucket of groups.values()) {
    const cardId = factId(stableId('thin-brain-card', bucket.groupKey));
    const mergedSummary = bucket.summaries.slice(0, 3).join('；').slice(0, 240);
    cards.push({
      cardId,
      groupKey: bucket.groupKey,
      title: bucket.title,
      summary: mergedSummary,
      targetRef: bucket.targetRef,
      conceptIds: [...bucket.conceptIds].sort(),
      ...(bucket.sourceId ? { sourceId: bucket.sourceId } : {}),
      ...(bucket.chapterId ? { chapterId: bucket.chapterId } : {}),
      witnesses: [...bucket.witnesses.values()],
      autonomy: bucket.autonomy,
      ...(bucket.autonomy === 'green_reversible'
        ? { undoToken: stableId('thin-brain-undo', bucket.groupKey, String(bucket.targetRef.rev)) }
        : {}),
      status: 'ready',
      updatedAtMs: nowMs,
    });
  }
  return cards;
}

export function reconcileMasteredPreparations(
  cards: readonly ConsolidatedLearnerCard[],
  masteredIds: ReadonlySet<string>,
  nowMs: number,
): Readonly<{ updated: readonly ConsolidatedLearnerCard[]; withdrawnIds: readonly FactId[] }> {
  const updated: ConsolidatedLearnerCard[] = [];
  const withdrawnIds: FactId[] = [];
  for (const card of cards) {
    if (card.status === 'withdrawn_mastered') {
      updated.push(card);
      continue;
    }
    const targetSolved = masteredIds.has(card.targetRef.id);
    const conceptsSolved = card.conceptIds.length > 0 && card.conceptIds.every(id => masteredIds.has(id));
    if (targetSolved || conceptsSolved) {
      withdrawnIds.push(card.cardId);
      updated.push({ ...card, status: 'withdrawn_mastered', updatedAtMs: nowMs });
    } else {
      updated.push(card);
    }
  }
  return { updated, withdrawnIds };
}

export function projectLearnerVisibleCards(
  cards: readonly ConsolidatedLearnerCard[],
): readonly LearnerVisibleCard[] {
  return cards
    .filter(card => card.status === 'ready')
    .map(card => ({
      cardId: card.cardId,
      title: card.title,
      summary: card.summary,
      targetRef: card.targetRef,
      ...(card.undoToken ? { undoToken: card.undoToken } : {}),
    }));
}

async function upsertLedgerEffect(
  tx: DbTransaction,
  tick: Tick,
  ownerId: string,
  label: string,
  stepKey: string,
  result: JsonObject,
): Promise<void> {
  const [existing] = await listEffectRows(tx, { ownerId, label, stepKey, limit: 1 });
  if (existing) {
    await patchEffectResult(tx, { ownerId, label, stepKey }, result);
    return;
  }
  await recordCompletedEffect(tx, tick, {
    ownerKind: 'session',
    ownerId,
    label,
    stepKey,
    input: { stepKey },
    result,
  });
}

async function readTrackLedger(tx: ReadTransaction, nowMs: number): Promise<Map<string, TrackLedgerRecord>> {
  const map = new Map<string, TrackLedgerRecord>();
  const rows = await listEffectRows(tx, {
    ownerId: TRACK_LEDGER_OWNER,
    label: THIN_BRAIN_TRACK_LEDGER_LABEL,
    limit: 64,
  });
  for (const row of rows) {
    const data = row.result as TrackLedgerRecord | null;
    if (!data || typeof data.trackId !== 'string') continue;
    map.set(data.trackId, data);
  }
  const inquiries = await readObjectCatalog(tx, {
    types: [inquiryBacklogEntryType, 'companion.researchInquiry'],
    purpose: RESEARCH_PURPOSE,
    excludeHeld: true,
    order: 'changed_desc',
    limit: 32,
  });
  for (const row of inquiries) {
    if (map.has(row.id)) continue;
    if (row.type === 'companion.researchInquiry') {
      const raw = row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : null;
      const status = raw?.status;
      if (!raw || status === 'closed' || status === 'dismissed' || status === 'completed') continue;
      const summary = typeof raw.question === 'string'
        ? raw.question
        : typeof raw.rationale === 'string'
          ? raw.rationale
          : row.id;
      const scopeIds = Array.isArray(raw.scopeFactIds)
        ? raw.scopeFactIds.filter((v): v is FactId => typeof v === 'string')
        : Array.isArray(raw.subjectIds)
          ? raw.subjectIds.filter((v): v is FactId => typeof v === 'string')
          : [];
      const basis = typeof raw.rootBasis === 'string' && raw.rootBasis.trim()
        ? raw.rootBasis.trim()
        : (scopeIds[0] ?? row.id);
      map.set(row.id, {
        trackId: row.id,
        rootBasis: basis,
        pool: 'long_horizon_prep',
        status: status === 'WAIT' ? 'WAIT' : 'active',
        version: 0,
        summaryLines: clampTrackLines([summary]),
        noProgressStreak: 0,
        lastAuthTick: row.accessEpoch,
        updatedAtMs: nowMs,
        scopeFactIds: scopeIds,
      });
      continue;
    }
    try {
      const parsed = inquiryBacklogEntry(row.data);
      if (parsed.status === 'dismissed' || parsed.status === 'verified') continue;
      map.set(row.id, {
        trackId: row.id,
        rootBasis: parsed.subjectIds[0] ?? parsed.dedupKey,
        pool: parsed.kind === 'free_exploration' ? 'exploratory' : 'long_horizon_prep',
        status: 'active',
        version: 0,
        summaryLines: clampTrackLines([parsed.rationale]),
        noProgressStreak: 0,
        lastAuthTick: row.accessEpoch,
        updatedAtMs: nowMs,
        scopeFactIds: parsed.subjectIds as readonly FactId[],
      });
    } catch {
      continue;
    }
  }
  return map;
}

async function readCampaignDigest(tx: ReadTransaction, nowMs: number): Promise<CampaignDigest | undefined> {
  const rows = await readObjectCatalog(tx, {
    types: [campaignArcType],
    purpose: 'storage',
    order: 'changed_desc',
    limit: 1,
  });
  if (!rows.length) return undefined;
  const raw = rows[0]!.data as Record<string, unknown> | null;
  if (!raw) return undefined;
  const arc = resolveCampaignArc({
    now: new Date(nowMs).toISOString(),
    ...(Array.isArray(raw.exams)
      ? { exams: raw.exams as NonNullable<CampaignArcInput['exams']> }
      : {}),
    ...(Array.isArray(raw.dormantScopes)
      ? { dormantScopes: raw.dormantScopes as NonNullable<CampaignArcInput['dormantScopes']> }
      : {}),
    ...(typeof raw.manualOverride === 'string'
      ? { manualOverride: raw.manualOverride as NonNullable<CampaignArcInput['manualOverride']> }
      : {}),
  });
  return {
    phase: arc.phase,
    allowNewBlindSpots: arc.policy.allowNewBlindSpots,
    calmShield: arc.policy.calmShield,
    daysToExam: arc.daysToExam,
  };
}

async function readStoredCards(tx: ReadTransaction): Promise<Map<FactId, ConsolidatedLearnerCard>> {
  const map = new Map<FactId, ConsolidatedLearnerCard>();
  const rows = await listEffectRows(tx, {
    ownerId: CARD_LEDGER_OWNER,
    label: THIN_BRAIN_CARD_LEDGER_LABEL,
    limit: 64,
  });
  for (const row of rows) {
    const card = row.result as ConsolidatedLearnerCard | null;
    if (!card || typeof card.cardId !== 'string') continue;
    map.set(card.cardId, card);
  }
  return map;
}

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
  sandbox?: (request: CodeSandboxRunRequest) => Promise<unknown>;
  now?: () => number;
  barrierPollMs?: number;
  reserveParentSpend?: (maximumMicros: number, local: boolean) => Promise<void>;
  localZeroCost?: boolean;
}>;

export function openThinBrainOrchestrator(deps: ThinBrainOrchestratorDeps) {
  const host = studioHost(deps.db);
  const now = deps.now ?? Date.now;
  const maySend: ExternalSourceRecipient = deps.maySend ?? (() => true);
  const maxRounds = Math.max(1, Math.min(MAX_TICK_DECISION_ROUNDS, deps.maxDecisionRounds ?? MAX_TICK_DECISION_ROUNDS));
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
    now,
    ...(deps.barrierPollMs !== undefined ? { barrierPollMs: deps.barrierPollMs } : {}),
    ...(deps.reserveParentSpend ? { reserveParentSpend: deps.reserveParentSpend } : {}),
    ...(deps.localZeroCost !== undefined ? { localZeroCost: deps.localZeroCost } : {}),
  });

  async function runTick(request: ThinBrainTickRequest = {}): Promise<ThinBrainTickOutcome> {
    const tickId = request.tickId?.trim() || newUlid();
    const tickNow = now();
    if (workers.treeSignal.aborted) {
      return {
        status: 'aborted',
        tickId,
        yielded: true,
        reason: workers.treeAbortReason() ?? 'tree_aborted',
        roundsUsed: 0,
        boardBytes: 0,
        harvestedCount: 0,
        inFlightCount: workers.inFlight().length,
        committedTracks: [],
        casConflicts: [],
        rejectedFindings: 0,
        consolidatedCards: [],
        withdrawnCardIds: [],
      };
    }

    const hydrated = await host.snapshot(async tx => {
      const blocked = await backgroundBlock(tx, tickNow);
      const authChangedTick = await readAuthChangedTick(tx);
      if (blocked) return { blocked, authChangedTick } as const;
      const [tracks, campaign, existingCards] = await Promise.all([
        readTrackLedger(tx, tickNow),
        readCampaignDigest(tx, tickNow),
        readStoredCards(tx),
      ]);
      return { blocked: undefined, authChangedTick, tracks, campaign, existingCards } as const;
    });

    if (hydrated.blocked) {
      await workers.abortTree(hydrated.blocked);
      return {
        status: 'blocked',
        tickId,
        yielded: true,
        reason: hydrated.blocked,
        roundsUsed: 0,
        boardBytes: 0,
        harvestedCount: 0,
        inFlightCount: workers.inFlight().length,
        committedTracks: [],
        casConflicts: [],
        rejectedFindings: 0,
        consolidatedCards: [],
        withdrawnCardIds: [],
      };
    }

    const exploratoryAllowed = (request.exploratoryEnabled ?? deps.exploratoryEnabled ?? true)
      && !(hydrated.campaign?.calmShield ?? false);

    // Non-blocking harvest of already-completed workers only (never waits for slow in-flight workers).
    const harvestedMap = new Map<string, StructuredWorkerReport>();
    for (const report of await workers.inspect_worker_reports(undefined, { drain: true })) {
      harvestedMap.set(report.workerId, report);
    }

    const waitingTrackIds = new Set<string>();
    for (const track of hydrated.tracks.values()) {
      if (track.status === 'WAIT' && track.waitUntilMs !== undefined && tickNow < track.waitUntilMs) {
        waitingTrackIds.add(track.trackId);
      }
    }

    const tools: ThinBrainDecisionTools = {
      dispatch_workers: specs => workers.dispatch_workers(specs, {
        waitingTrackIds,
        exploratoryEnabled: exploratoryAllowed,
      }),
      inspect_worker_reports: async workerIds => {
        const fresh = await workers.inspect_worker_reports(workerIds, { drain: true });
        for (const report of fresh) harvestedMap.set(report.workerId, report);
        return workerIds
          ? workerIds.flatMap(id => (harvestedMap.has(id) ? [harvestedMap.get(id)!] : []))
          : [...harvestedMap.values()];
      },
      cancel_workers: (workerIds, reason) => workers.cancel_workers(workerIds, reason),
    };

    const collectedTrackUpdates: ThinBrainTrackUpdateIntent[] = [];
    const collectedBlackboardFindings: ThinBrainBlackboardFindingIntent[] = [];
    let roundsUsed = 0;
    let lastBoardBytes = 0;
    let wakeAfterMs: number | undefined;

    for (let round = 1; round <= maxRounds; round += 1) {
      if (workers.treeSignal.aborted) break;
      const assembled = assembleSituationBoard({
        tickId,
        nowMs: now(),
        authChangedTick: hydrated.authChangedTick,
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
      roundsUsed = round;
      const decision = await deps.decide({
        tickId,
        round,
        maxRounds,
        board: assembled.board,
        boardBytes: assembled.byteLength,
        tools,
        signal: workers.treeSignal,
      });
      if (decision.trackUpdates?.length) collectedTrackUpdates.push(...decision.trackUpdates);
      if (decision.publishBlackboardFindings?.length) {
        collectedBlackboardFindings.push(...decision.publishBlackboardFindings);
      }
      if (decision.wakeAfterMs !== undefined) wakeAfterMs = decision.wakeAfterMs;
      if (decision.continueTick !== true) break;
    }

    if (workers.treeSignal.aborted) {
      return {
        status: 'aborted',
        tickId,
        yielded: true,
        reason: workers.treeAbortReason() ?? 'tree_aborted',
        roundsUsed,
        boardBytes: lastBoardBytes,
        harvestedCount: harvestedMap.size,
        inFlightCount: workers.inFlight().length,
        committedTracks: [],
        casConflicts: [],
        rejectedFindings: 0,
        consolidatedCards: [],
        withdrawnCardIds: [],
      };
    }

    const harvestedReports = [...harvestedMap.values()];
    const masteredIds = new Set<string>([
      ...(request.masteredFactIds ?? []),
      ...(request.masteredConceptIds ?? []),
    ]);

    // Single lockedTx convergence: re-verify auth + CAS + consolidate + silent mastery withdrawal.
    const commitResult = await host.lockedTx(async tx => {
      const blocked = await backgroundBlock(tx, now());
      if (blocked) return { blocked } as const;
      const commitNow = now();
      const liveAuthTick = await readAuthChangedTick(tx);
      const liveTracks = await readTrackLedger(tx, commitNow);
      const liveCards = await readStoredCards(tx);
      const committedTracks: string[] = [];
      const casConflicts: string[] = [];
      let rejectedFindings = 0;

      // Re-verify harvested report witnesses inside lockedTx before any write.
      const verifiedReports: StructuredWorkerReport[] = [];
      for (const report of harvestedReports) {
        if (report.status === 'completed' && report.witnesses.length > 0) {
          const closure = await verifyWitnessClosure(
            tx,
            report.witnesses.map(w => w.id),
            report.witnesses,
            maySend,
          );
          const progressOk = report.progressVerified
            && (closure.verified.length > 0 || report.findings.some(f => f.sandboxPassed === true));
          verifiedReports.push({
            ...report,
            witnesses: closure.verified,
            rejectedWitnessIds: [...new Set([...report.rejectedWitnessIds, ...closure.rejected])],
            progressVerified: progressOk,
          });
          if (closure.rejected.length > 0) rejectedFindings += closure.rejected.length;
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
          scopeFactIds: current?.scopeFactIds ?? report.witnesses.map(w => w.id),
        };
        trackWrites.set(report.trackId, nextRecord);
      }

      // Apply explicit orchestrator track updates with strict CAS version verification.
      for (const intent of collectedTrackUpdates) {
        const persisted = liveTracks.get(intent.trackId);
        const currentVersion = persisted?.version ?? 0;
        if (currentVersion !== intent.expectedVersion) {
          casConflicts.push(intent.trackId);
          continue;
        }
        const streakAdjusted = trackWrites.get(intent.trackId);
        const nextRecord: TrackLedgerRecord = {
          trackId: intent.trackId,
          rootBasis: intent.rootBasis,
          pool: intent.pool ?? persisted?.pool ?? 'long_horizon_prep',
          status: intent.status ?? streakAdjusted?.status ?? persisted?.status ?? 'active',
          version: currentVersion + 1,
          summaryLines: clampTrackLines(intent.summaryLines),
          noProgressStreak: streakAdjusted?.noProgressStreak ?? persisted?.noProgressStreak ?? 0,
          ...(streakAdjusted?.waitUntilMs !== undefined
            ? { waitUntilMs: streakAdjusted.waitUntilMs }
            : persisted?.waitUntilMs !== undefined
              ? { waitUntilMs: persisted.waitUntilMs }
              : {}),
          lastAuthTick: liveAuthTick,
          updatedAtMs: commitNow,
          scopeFactIds: intent.scopeFactIds ?? persisted?.scopeFactIds ?? [],
        };
        trackWrites.set(intent.trackId, nextRecord);
      }

      const freshCards = consolidateWorkerReports(verifiedReports, commitNow);
      for (const card of freshCards) liveCards.set(card.cardId, card);
      const { updated: reconciledCards, withdrawnIds } = reconcileMasteredPreparations(
        [...liveCards.values()],
        masteredIds,
        commitNow,
      );

      // Verify and dispatch optional blackboard findings via Kagami command path inside same lockedTx.
      const companionMod = deps.modules?.find(m => m.definition.name === 'companion');
      const command = companionMod ? host.boundHandler([companionMod], hooks, tx) : undefined;
      for (const finding of collectedBlackboardFindings) {
        if (!finding.witnesses.length) {
          rejectedFindings += 1;
          continue;
        }
        const closure = await verifyWitnessClosure(
          tx,
          finding.witnesses.map(w => w.id),
          finding.witnesses,
          maySend,
        );
        if (closure.verified.length !== finding.witnesses.length) {
          rejectedFindings += 1;
          continue;
        }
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

      await tx.withLearnerWrite(async tick => {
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
        await upsertLedgerEffect(tx, tick, TICK_LEDGER_OWNER, THIN_BRAIN_TICK_LEDGER_LABEL, tickId, {
          tickId,
          roundsUsed,
          boardBytes: lastBoardBytes,
          harvestedCount: verifiedReports.length,
          inFlightCount: workers.inFlight().length,
          authChangedTick: liveAuthTick,
          committedAtMs: commitNow,
        });
      });

      return {
        blocked: undefined,
        committedTracks,
        casConflicts,
        rejectedFindings,
        consolidatedCards: projectLearnerVisibleCards(reconciledCards),
        withdrawnCardIds: withdrawnIds,
      } as const;
    });

    if (commitResult.blocked) {
      await workers.abortTree(commitResult.blocked);
      return {
        status: 'blocked',
        tickId,
        yielded: true,
        reason: commitResult.blocked,
        roundsUsed,
        boardBytes: lastBoardBytes,
        harvestedCount: harvestedReports.length,
        inFlightCount: workers.inFlight().length,
        committedTracks: [],
        casConflicts: [],
        rejectedFindings: 0,
        consolidatedCards: [],
        withdrawnCardIds: [],
      };
    }

    return {
      status: 'yielded',
      tickId,
      yielded: true,
      roundsUsed,
      boardBytes: lastBoardBytes,
      harvestedCount: harvestedReports.length,
      inFlightCount: workers.inFlight().length,
      committedTracks: commitResult.committedTracks,
      casConflicts: commitResult.casConflicts,
      rejectedFindings: commitResult.rejectedFindings,
      consolidatedCards: commitResult.consolidatedCards,
      withdrawnCardIds: commitResult.withdrawnCardIds,
      ...(wakeAfterMs !== undefined ? { wakeAfterMs } : {}),
    };
  }

  return {
    runTick,
    notifyForegroundStart: (reason = PREEMPTED_REASON) => workers.abortTree(reason),
    readLearnerCards: () => host.snapshot(async tx => {
      const stored = [...(await readStoredCards(tx)).values()];
      const authorized: ConsolidatedLearnerCard[] = [];
      for (const card of stored) {
        if (card.status !== 'ready' || !card.witnesses.length) continue;
        const closure = await verifyWitnessClosure(
          tx,
          card.witnesses.map(w => w.id),
          card.witnesses,
          maySend,
        );
        if (closure.verified.length === card.witnesses.length) authorized.push(card);
      }
      return projectLearnerVisibleCards(authorized);
    }),
    readTrackStates: () => host.snapshot(async tx => [...(await readTrackLedger(tx, now())).values()]),
    workers,
    dispose: () => workers.dispose(),
  };
}

export type ThinBrainOrchestrator = ReturnType<typeof openThinBrainOrchestrator>;
