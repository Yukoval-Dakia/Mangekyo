import {
  deleteSessionEffects,
  factId,
  listEffectRows,
  manifestFactInputs,
  parseManifest,
  readAvailable,
  readCurrentSlotOutcome,
  readObjectCatalog,
  readSlotDerivations,
  recordCompletedEffect,
  revalidateManifest,
  type DbTransaction,
  type ExternalSourceRecipient,
  type FactId,
  type JsonObject,
  type ReadTransaction,
  type Tick,
} from '@mangekyo/kernel/host-api';
import { interactiveCheckType } from '@mangekyo/module-activity/views/interactive-check';
import { inquiryBacklogEntry, inquiryBacklogEntryType } from '@mangekyo/module-companion/views/inquiry-backlog';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { workbookSelfEvaluationType } from '@mangekyo/module-learner/views/workbook-review-values';
import {
  campaignArcType,
  resolveCampaignArc,
  type CampaignArcInput,
} from '@mangekyo/module-plan/views/campaign-arc';
import { stableId, ulidExact } from '../core/identity.ts';
import {
  RESEARCH_PURPOSE,
  isPlainRecord,
  openResearchModelRead,
  type StructuredWorkerReport,
  type TreeBudgetSnapshot,
  type WorkerContextMode,
  type WorkerFactRefWitness,
  type WorkerFindingPayload,
  type WorkerInFlightSnapshot,
  type WorkerPool,
} from './worker-primitives.ts';

export const MAX_SITUATION_BOARD_BYTES = 5_120;
export const MAX_TICK_DECISION_ROUNDS = 3;
export const NO_PROGRESS_BACKOFF_THRESHOLD = 2;
export const DEFAULT_BASE_BACKOFF_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 24 * 60 * 60_000;

export const TRACK_LEDGER_LIMIT = 64;
export const INQUIRY_CATALOG_LIMIT = 32;
export const CARD_LEDGER_LIMIT = 64;
export const MASTERY_SLOT_LIMIT = 64;
export const MASTERY_FACT_LIMIT = 64;
export const MASTERY_LEDGER_LIMIT = 128;

export const THIN_BRAIN_TRACK_LEDGER_LABEL = 'thin-brain-track-ledger-v1';
export const THIN_BRAIN_WORKER_LEDGER_LABEL = 'thin-brain-worker-ledger-v1';
export const THIN_BRAIN_TICK_LEDGER_LABEL = 'thin-brain-tick-v1';
export const THIN_BRAIN_CARD_LEDGER_LABEL = 'thin-brain-consolidated-card-v1';
export const THIN_BRAIN_MASTERY_LEDGER_LABEL = 'thin-brain-mastery-basis-v1';

export const TRACK_LEDGER_OWNER = stableId('thin-brain-track-ledger');
export const WORKER_LEDGER_OWNER = stableId('thin-brain-worker-ledger');
export const TICK_LEDGER_OWNER = stableId('thin-brain-tick-ledger');
export const CARD_LEDGER_OWNER = stableId('thin-brain-card-ledger');
export const MASTERY_LEDGER_OWNER = stableId('thin-brain-mastery-ledger');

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
  truncated: boolean;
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

export type MasteredWithdrawalBasis = Readonly<{
  masteredIds: readonly FactId[];
  source: 'structured_fact' | 'request';
  recordedAtMs: number;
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
  scopeFactIds: readonly FactId[];
  verifiedClosureIds?: readonly FactId[];
  deletionWatermark?: string;
  witnesses: readonly WorkerFactRefWitness[];
  autonomy: 'green_reversible' | 'yellow_proposal';
  undoToken?: string;
  status: 'ready' | 'withdrawn_mastered' | 'withdrawn_revoked';
  withdrawnReason?: 'mastered' | 'revoked' | 'memory_held' | 'erased' | 'closure_invalid';
  masteredWithdrawalBasis?: MasteredWithdrawalBasis;
  updatedAtMs: number;
}>;

export type LearnerVisibleCard = Readonly<{
  cardId: FactId;
  title: string;
  summary: string;
  targetRef: Readonly<{ id: FactId; rev: number }>;
  undoToken?: string;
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
  truncated?: boolean;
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
  let truncated = Boolean(input.truncated);
  const clamp = (raw: string, maxChars: number): string => {
    const normalized = raw.replace(/[\r\n\t]+/g, ' ').trim();
    if (normalized.length > maxChars) {
      truncated = true;
      return normalized.slice(0, maxChars);
    }
    return normalized;
  };
  const clampLinesTracked = (rawLines: readonly string[], maxChars: number): readonly string[] => {
    const nonEmpty = rawLines
      .map(line => line.replace(/[\r\n\t]+/g, ' ').trim())
      .filter(line => line.length > 0);
    if (nonEmpty.length > 2) truncated = true;
    const bounded = nonEmpty.slice(0, 2).map(line => {
      if (line.length > maxChars) {
        truncated = true;
        return line.slice(0, maxChars);
      }
      return line;
    });
    return bounded.length > 0 ? bounded : ['(empty)'];
  };

  const activeByPool: Record<WorkerPool, number> = {
    high_priority: 0,
    long_horizon_prep: 0,
    exploratory: 0,
  };
  for (const w of input.inFlight) activeByPool[w.pool] += 1;

  let tickId = clamp(input.tickId, 64);
  let campaign: CampaignDigest | undefined = input.campaign
    ? { ...input.campaign, phase: clamp(input.campaign.phase, 32) }
    : undefined;

  let mlBriefing: MlBriefingSummary | undefined;
  if (input.mlBriefing) {
    if (input.mlBriefing.items.length > 8) truncated = true;
    mlBriefing = {
      digest: clamp(input.mlBriefing.digest, 220),
      items: input.mlBriefing.items.slice(0, 8).map(item => ({
        refId: clamp(item.refId, 48),
        signal: clamp(item.signal, 48),
        score: Number.isFinite(item.score) ? Math.round(item.score * 1000) / 1000 : 0,
      })),
    };
  }

  if (input.tracks.length > 16) truncated = true;
  let activeTracks: CompactTrackEntry[] = input.tracks.slice(0, 16).map(t => ({
    trackId: clamp(t.trackId, 48),
    rootBasis: clamp(t.rootBasis, 48),
    pool: t.pool,
    status: t.status,
    noProgressStreak: t.noProgressStreak,
    ...(t.waitUntilMs !== undefined ? { waitUntilMs: t.waitUntilMs } : {}),
    lines: clampLinesTracked(t.summaryLines, 96),
  }));

  if (input.inFlight.length > 12) truncated = true;
  let inFlightWorkers: CompactInFlightEntry[] = input.inFlight.slice(0, 12).map(w => ({
    workerId: clamp(w.workerId, 48),
    trackId: clamp(w.trackId, 48),
    rootBasis: clamp(w.rootBasis, 48),
    pool: w.pool,
    context_mode: w.context_mode,
    reservedMicros: w.reservedMicros,
    elapsedMs: Math.max(0, input.nowMs - w.startedAtMs),
  }));

  if (input.reports.length > 12) truncated = true;
  let completedWorkerReports: CompactReportEntry[] = input.reports.slice(0, 12).map(r => ({
    workerId: clamp(r.workerId, 48),
    trackId: clamp(r.trackId, 48),
    status: r.status,
    ...(r.verdict ? { verdict: r.verdict } : {}),
    progressVerified: r.progressVerified,
    witnessCount: r.witnesses.length,
    spentMicros: r.spentMicros,
    summary: clamp(r.summary, 120),
  }));

  const build = (): ThinBrainSituationBoard => ({
    boardVersion: 1,
    tickId,
    nowMs: input.nowMs,
    authChangedTick: input.authChangedTick,
    truncated,
    ...(campaign ? { campaign } : {}),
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
  if (byteLen(board) > MAX_SITUATION_BOARD_BYTES) {
    truncated = true;
    board = build();
    if (mlBriefing && byteLen(board) > MAX_SITUATION_BOARD_BYTES) {
      mlBriefing = { digest: mlBriefing.digest.slice(0, 80), items: mlBriefing.items.slice(0, 3) };
      board = build();
    }
    if (mlBriefing && byteLen(board) > MAX_SITUATION_BOARD_BYTES) {
      mlBriefing = { digest: mlBriefing.digest.slice(0, 48), items: [] };
      board = build();
    }
    if (mlBriefing && byteLen(board) > MAX_SITUATION_BOARD_BYTES) {
      mlBriefing = undefined;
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
    if (byteLen(board) > MAX_SITUATION_BOARD_BYTES && completedWorkerReports.length > 0) {
      completedWorkerReports = [];
      board = build();
    }
    if (byteLen(board) > MAX_SITUATION_BOARD_BYTES && activeTracks.length > 0) {
      activeTracks = activeTracks.slice(0, 1).map(t => ({ ...t, lines: [t.lines[0]?.slice(0, 24) ?? ''] }));
      board = build();
    }
    if (byteLen(board) > MAX_SITUATION_BOARD_BYTES && activeTracks.length > 0) {
      activeTracks = [];
      board = build();
    }
    if (byteLen(board) > MAX_SITUATION_BOARD_BYTES && inFlightWorkers.length > 0) {
      inFlightWorkers = [];
      board = build();
    }
    if (byteLen(board) > MAX_SITUATION_BOARD_BYTES && campaign) {
      campaign = undefined;
      board = build();
    }
    while (byteLen(board) > MAX_SITUATION_BOARD_BYTES && tickId.length > 0) {
      tickId = tickId.slice(0, Math.floor(tickId.length / 2));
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
  if (finding.misconceptionKey) {
    const scopeAnchor = finding.sourceId ?? finding.targetFactId ?? fallbackTargetId;
    return `misconception:${scopeAnchor}:${finding.misconceptionKey}`;
  }
  if (finding.sourceId) return `source:${finding.sourceId}`;
  if (finding.chapterId) return `chapter:${finding.chapterId}`;
  if (finding.conceptIds?.length) return `concepts:${[...new Set(finding.conceptIds)].sort().join(',')}`;
  return `target:${finding.targetFactId ?? fallbackTargetId}`;
}

type VerifiedReportScope = Readonly<{
  witnessById: ReadonlyMap<string, WorkerFactRefWitness>;
  allowedMetaIds: ReadonlySet<string>;
  scopeFactIds: readonly FactId[];
  closureIds: readonly FactId[];
}>;

function resolveVerifiedReportScope(report: StructuredWorkerReport): VerifiedReportScope | null {
  if (report.status !== 'completed') return null;
  if (!Array.isArray(report.scopeFactIds) || report.scopeFactIds.length === 0) return null;
  if (!Array.isArray(report.witnesses) || report.witnesses.length === 0) return null;
  if (report.rejectedWitnessIds.length > 0) return null;
  const scopeSet = new Set<string>(report.scopeFactIds);
  const closureSet = new Set<string>(report.verifiedClosureIds ?? []);
  const witnessById = new Map<string, WorkerFactRefWitness>();
  for (const w of report.witnesses) {
    if (!w || typeof w.id !== 'string' || !Number.isSafeInteger(w.rev) || w.rev <= 0) return null;
    if (!scopeSet.has(w.id) && !closureSet.has(w.id)) return null;
    witnessById.set(w.id, w);
  }
  const allowedMetaIds = new Set<string>([...witnessById.keys(), ...closureSet]);
  const closureIds = [...allowedMetaIds] as FactId[];
  return { witnessById, allowedMetaIds, scopeFactIds: report.scopeFactIds, closureIds };
}

type VerifiedFindingMeta = Readonly<{
  targetRef: Readonly<{ id: FactId; rev: number }>;
  sourceId?: FactId;
  chapterId?: string;
  conceptIds: readonly FactId[];
  groupKey: string;
}>;

function validateFindingAgainstReport(
  finding: WorkerFindingPayload,
  scope: VerifiedReportScope,
  primaryWitness: WorkerFactRefWitness,
): VerifiedFindingMeta | null {
  if (!finding || typeof finding.summary !== 'string' || !finding.summary.trim()) return null;
  let matchedWitness = primaryWitness;
  if (finding.targetFactId !== undefined) {
    if (typeof finding.targetFactId !== 'string') return null;
    const found = scope.witnessById.get(finding.targetFactId);
    if (!found) return null;
    matchedWitness = found;
  }
  if (finding.targetRev !== undefined && finding.targetRev !== matchedWitness.rev) {
    return null;
  }
  const targetRef = { id: matchedWitness.id, rev: matchedWitness.rev } as const;

  let sourceId: FactId | undefined;
  if (finding.sourceId !== undefined) {
    if (typeof finding.sourceId !== 'string' || !scope.allowedMetaIds.has(finding.sourceId)) {
      return null;
    }
    sourceId = finding.sourceId;
  }

  let chapterId: string | undefined;
  if (finding.chapterId !== undefined) {
    if (typeof finding.chapterId !== 'string') return null;
    const trimmed = finding.chapterId.trim();
    if (!trimmed || trimmed.length > 64 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
    if (ulidExact.test(trimmed)) {
      if (!scope.allowedMetaIds.has(trimmed)) return null;
    } else if (!sourceId) {
      // Non-ULID chapter label must be scoped to a verified sourceId to prevent cross-source hijack.
      return null;
    }
    chapterId = trimmed;
  }

  let misconceptionKey: string | undefined;
  if (finding.misconceptionKey !== undefined) {
    if (typeof finding.misconceptionKey !== 'string') return null;
    if (/[\x00-\x1f\x7f]/.test(finding.misconceptionKey)) return null;
    const trimmed = finding.misconceptionKey.trim();
    if (!trimmed || trimmed.length > 64) return null;
    misconceptionKey = trimmed;
  }

  const conceptIds: FactId[] = [];
  if (finding.conceptIds !== undefined) {
    if (!Array.isArray(finding.conceptIds)) return null;
    for (const cid of finding.conceptIds) {
      if (typeof cid !== 'string' || !scope.allowedMetaIds.has(cid)) return null;
      const typedCid = cid as FactId;
      if (!conceptIds.includes(typedCid)) conceptIds.push(typedCid);
    }
  }

  const normalizedFinding: WorkerFindingPayload = {
    ...finding,
    targetFactId: targetRef.id,
    targetRev: targetRef.rev,
    ...(sourceId ? { sourceId } : {}),
    ...(chapterId ? { chapterId } : {}),
    ...(misconceptionKey ? { misconceptionKey } : {}),
    ...(conceptIds.length ? { conceptIds } : {}),
  };
  return {
    targetRef,
    ...(sourceId ? { sourceId } : {}),
    ...(chapterId ? { chapterId } : {}),
    conceptIds,
    groupKey: consolidationGroupKey(normalizedFinding, targetRef.id),
  };
}

export function consolidateWorkerReports(
  reports: readonly StructuredWorkerReport[],
  nowMs: number,
): readonly ConsolidatedLearnerCard[] {
  const refutedGroups = new Set<string>();
  const refutedTargetIds = new Set<string>();
  for (const report of reports) {
    if (report.context_mode !== 'blind') continue;
    const scope = resolveVerifiedReportScope(report);
    if (!scope) continue;
    const primary = report.witnesses[0]!;
    if (report.verdict === 'refuted' && report.findings.length === 0) {
      for (const w of report.witnesses) refutedTargetIds.add(w.id);
    }
    for (const finding of report.findings) {
      if (report.verdict === 'refuted' || finding.verdict === 'refuted' || finding.sandboxPassed === false) {
        const meta = validateFindingAgainstReport(finding, scope, primary);
        if (meta) {
          refutedGroups.add(meta.groupKey);
        }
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
    scopeFactIds: Set<FactId>;
    verifiedClosureIds: Set<FactId>;
    deletionWatermark?: string;
    witnesses: Map<string, WorkerFactRefWitness>;
    autonomy: 'green_reversible' | 'yellow_proposal';
  };

  const groups = new Map<string, GroupBucket>();
  for (const report of reports) {
    if (report.progressVerified !== true) continue;
    const scope = resolveVerifiedReportScope(report);
    if (!scope) continue;
    const primaryWitness = report.witnesses[0]!;
    for (const finding of report.findings) {
      if (finding.verdict === 'refuted' || finding.sandboxPassed === false) continue;
      const meta = validateFindingAgainstReport(finding, scope, primaryWitness);
      if (!meta) continue;
      if (refutedGroups.has(meta.groupKey) || refutedTargetIds.has(meta.targetRef.id)) continue;
      const existing = groups.get(meta.groupKey);
      if (!existing) {
        const witnesses = new Map<string, WorkerFactRefWitness>();
        for (const w of report.witnesses) witnesses.set(`${w.id}:${w.rev}:${w.epoch}`, w);
        groups.set(meta.groupKey, {
          groupKey: meta.groupKey,
          title: cleanSingleLine(finding.title ?? finding.summary, 64),
          summaries: [cleanSingleLine(finding.summary, 160)],
          targetRef: meta.targetRef,
          conceptIds: new Set(meta.conceptIds),
          ...(meta.sourceId ? { sourceId: meta.sourceId } : {}),
          ...(meta.chapterId ? { chapterId: meta.chapterId } : {}),
          scopeFactIds: new Set(scope.scopeFactIds),
          verifiedClosureIds: new Set(scope.closureIds),
          ...(report.deletionWatermark !== undefined ? { deletionWatermark: report.deletionWatermark } : {}),
          witnesses,
          autonomy: finding.autonomy ?? 'green_reversible',
        });
      } else {
        const line = cleanSingleLine(finding.summary, 160);
        if (!existing.summaries.includes(line)) existing.summaries.push(line);
        for (const cid of meta.conceptIds) existing.conceptIds.add(cid);
        for (const sid of scope.scopeFactIds) existing.scopeFactIds.add(sid);
        for (const clid of scope.closureIds) existing.verifiedClosureIds.add(clid);
        for (const w of report.witnesses) existing.witnesses.set(`${w.id}:${w.rev}:${w.epoch}`, w);
        if (
          report.deletionWatermark !== undefined
          && (existing.deletionWatermark === undefined
            || BigInt(report.deletionWatermark) > BigInt(existing.deletionWatermark))
        ) {
          existing.deletionWatermark = report.deletionWatermark;
        }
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
      scopeFactIds: [...bucket.scopeFactIds],
      verifiedClosureIds: [...bucket.verifiedClosureIds],
      ...(bucket.deletionWatermark !== undefined ? { deletionWatermark: bucket.deletionWatermark } : {}),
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

/** Merge new cards without ever resurrecting monotonically withdrawn cards. */
export function mergeCardsMonotonically(
  existingCards: ReadonlyMap<FactId, ConsolidatedLearnerCard>,
  freshCards: readonly ConsolidatedLearnerCard[],
): Map<FactId, ConsolidatedLearnerCard> {
  const merged = new Map<FactId, ConsolidatedLearnerCard>(existingCards);
  for (const fresh of freshCards) {
    const prev = merged.get(fresh.cardId);
    if (prev && prev.status !== 'ready') {
      continue;
    }
    merged.set(fresh.cardId, fresh);
  }
  return merged;
}

export function reconcileMasteredPreparations(
  cards: readonly ConsolidatedLearnerCard[],
  masteredIds: ReadonlySet<string>,
  nowMs: number,
  source: MasteredWithdrawalBasis['source'] = 'request',
): Readonly<{ updated: readonly ConsolidatedLearnerCard[]; withdrawnIds: readonly FactId[] }> {
  const updated: ConsolidatedLearnerCard[] = [];
  const withdrawnIds: FactId[] = [];
  for (const card of cards) {
    if (card.status !== 'ready') {
      updated.push(card);
      continue;
    }
    const matchedIds: FactId[] = [];
    if (masteredIds.has(card.targetRef.id)) matchedIds.push(card.targetRef.id);
    const conceptsSolved =
      card.conceptIds.length > 0 && card.conceptIds.every(id => masteredIds.has(id));
    if (conceptsSolved) {
      for (const cid of card.conceptIds) {
        if (!matchedIds.includes(cid)) matchedIds.push(cid);
      }
    }
    if (matchedIds.length > 0) {
      withdrawnIds.push(card.cardId);
      updated.push({
        ...card,
        status: 'withdrawn_mastered',
        withdrawnReason: 'mastered',
        masteredWithdrawalBasis: {
          masteredIds: matchedIds,
          source,
          recordedAtMs: nowMs,
        },
        updatedAtMs: nowMs,
      });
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

export function unwrapLedgerRecord<T>(raw: unknown): T | null {
  if (!isPlainRecord(raw)) return null;
  if (raw.v === 1 && isPlainRecord(raw.record)) {
    return raw.record as T;
  }
  return raw as T;
}

/** Replace ledger effect row atomically with an envelope so no stale JSONB keys or pre-erasure rows remain. */
export async function upsertLedgerEffect(
  tx: DbTransaction,
  tick: Tick,
  ownerId: string,
  label: string,
  stepKey: string,
  record: JsonObject,
): Promise<void> {
  const envelope: JsonObject = { v: 1, record };
  const [existing] = await listEffectRows(tx, { ownerId, label, stepKey, limit: 1 });
  if (existing) {
    await deleteSessionEffects(tx, { ownerId, label, stepKey });
  }
  await recordCompletedEffect(tx, tick, {
    ownerKind: 'session',
    ownerId,
    label,
    stepKey,
    input: { stepKey },
    result: envelope,
  });
}

export async function readTrackLedger(
  tx: ReadTransaction,
  nowMs: number,
): Promise<Readonly<{ tracks: Map<string, TrackLedgerRecord>; truncated: boolean }>> {
  const map = new Map<string, TrackLedgerRecord>();
  let truncated = false;
  const rows = await listEffectRows(tx, {
    ownerId: TRACK_LEDGER_OWNER,
    label: THIN_BRAIN_TRACK_LEDGER_LABEL,
    limit: TRACK_LEDGER_LIMIT + 1,
  });
  if (rows.length > TRACK_LEDGER_LIMIT) truncated = true;
  for (const row of rows.slice(0, TRACK_LEDGER_LIMIT)) {
    const data = unwrapLedgerRecord<TrackLedgerRecord>(row.result);
    if (!data || typeof data.trackId !== 'string') continue;
    map.set(data.trackId, data);
  }
  const inquiries = await readObjectCatalog(tx, {
    types: [inquiryBacklogEntryType, 'companion.researchInquiry'],
    purpose: RESEARCH_PURPOSE,
    excludeHeld: true,
    order: 'changed_desc',
    limit: INQUIRY_CATALOG_LIMIT + 1,
  });
  if (inquiries.length > INQUIRY_CATALOG_LIMIT) truncated = true;
  for (const row of inquiries.slice(0, INQUIRY_CATALOG_LIMIT)) {
    if (map.has(row.id)) continue;
    if (row.type === 'companion.researchInquiry') {
      const raw = isPlainRecord(row.data) ? row.data : null;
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
  return { tracks: map, truncated };
}

export async function readCampaignDigest(
  tx: ReadTransaction,
  nowMs: number,
): Promise<CampaignDigest | undefined> {
  const rows = await readObjectCatalog(tx, {
    types: [campaignArcType],
    purpose: 'storage',
    order: 'changed_desc',
    limit: 1,
  });
  if (!rows.length) return undefined;
  const raw = isPlainRecord(rows[0]!.data) ? rows[0]!.data : null;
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

export async function readStoredCards(
  tx: ReadTransaction,
): Promise<Readonly<{ cards: Map<FactId, ConsolidatedLearnerCard>; truncated: boolean }>> {
  const map = new Map<FactId, ConsolidatedLearnerCard>();
  const rows = await listEffectRows(tx, {
    ownerId: CARD_LEDGER_OWNER,
    label: THIN_BRAIN_CARD_LEDGER_LABEL,
    limit: CARD_LEDGER_LIMIT + 1,
  });
  const truncated = rows.length > CARD_LEDGER_LIMIT;
  for (const row of rows.slice(0, CARD_LEDGER_LIMIT)) {
    const card = unwrapLedgerRecord<ConsolidatedLearnerCard>(row.result);
    if (!card || typeof card.cardId !== 'string') continue;
    map.set(card.cardId, card);
  }
  return { cards: map, truncated };
}

export async function readStructuredMasteredIds(
  tx: ReadTransaction,
  maySend: ExternalSourceRecipient,
): Promise<Readonly<{
  masteredIds: Set<string>;
  structuredIds: Set<string>;
  truncated: boolean;
}>> {
  const masteredIds = new Set<string>();
  const structuredIds = new Set<string>();
  let truncated = false;
  const { read, held } = await openResearchModelRead(tx, maySend);

  // 1. Persisted mastery withdrawal basis records.
  const basisRows = await listEffectRows(tx, {
    ownerId: MASTERY_LEDGER_OWNER,
    label: THIN_BRAIN_MASTERY_LEDGER_LABEL,
    limit: MASTERY_LEDGER_LIMIT + 1,
  });
  if (basisRows.length > MASTERY_LEDGER_LIMIT) truncated = true;
  for (const row of basisRows.slice(0, MASTERY_LEDGER_LIMIT)) {
    const rec = unwrapLedgerRecord<{ id?: string }>(row.result);
    if (rec && typeof rec.id === 'string' && ulidExact.test(rec.id)) {
      masteredIds.add(rec.id);
    }
  }

  // 2. Verified cognition@6.1 / forecast slot derivations with observed solid mastery.
  const slotRows = await readSlotDerivations(tx, {
    slotTypes: ['learner.cognition', 'predict.forecast'],
    onlyLive: true,
    currentOnly: true,
    order: 'effective_desc',
    limit: MASTERY_SLOT_LIMIT + 1,
  });
  if (slotRows.length > MASTERY_SLOT_LIMIT) truncated = true;
  candidate: for (const row of slotRows.slice(0, MASTERY_SLOT_LIMIT)) {
    if (row.error) continue;
    const ref = { learner: tx.learner, type: row.slotType, key: row.slotKey };
    const current = await readCurrentSlotOutcome(tx, ref, row.deriver, RESEARCH_PURPOSE);
    if (!current || current.id !== row.id || current.outcome.kind !== 'value') continue;
    let manifest;
    try {
      manifest = parseManifest(row.manifest);
    } catch {
      continue;
    }
    const verdict = await revalidateManifest(tx, manifest, RESEARCH_PURPOSE);
    if (verdict.kind !== 'valid' || verdict.freshness !== 'current') continue;
    for (const inputRef of await manifestFactInputs(tx, manifest.inputs)) {
      if (held.has(inputRef.id)) continue candidate;
      const input = await readAvailable(() => read.fact(inputRef.id, { mode: 'following' }));
      if (!input || input.ref.rev !== inputRef.rev || input.accessEpoch !== inputRef.accessEpoch) {
        continue candidate;
      }
    }
    const indexed = indexRecordFlowSnapshot([], [{
      slotType: row.slotType,
      slotKey: row.slotKey,
      id: row.id,
      value: row.value,
    }]);
    for (const [kcId, mastery] of indexed.masteryByConcept ?? []) {
      if (mastery.beliefState === 'observed' && mastery.level === 'solid' && ulidExact.test(kcId)) {
        masteredIds.add(kcId);
        structuredIds.add(kcId);
      }
    }
  }

  // 3. Structured self-evaluation & independent interactive check facts.
  const factRows = await readObjectCatalog(tx, {
    types: [workbookSelfEvaluationType, interactiveCheckType],
    purpose: RESEARCH_PURPOSE,
    excludeHeld: true,
    order: 'changed_desc',
    limit: MASTERY_FACT_LIMIT + 1,
  });
  if (factRows.length > MASTERY_FACT_LIMIT) truncated = true;
  for (const row of factRows.slice(0, MASTERY_FACT_LIMIT)) {
    const opened = await readAvailable(() => read.fact(row.id, { mode: 'following' }));
    if (!opened || !isPlainRecord(opened.value)) continue;
    const data = opened.value;
    if (opened.type === workbookSelfEvaluationType && data.verdict === 'mastered') {
      if (typeof data.paperId === 'string' && ulidExact.test(data.paperId)) {
        masteredIds.add(data.paperId);
        structuredIds.add(data.paperId);
      }
      if (typeof data.targetFactId === 'string' && ulidExact.test(data.targetFactId)) {
        masteredIds.add(data.targetFactId);
        structuredIds.add(data.targetFactId);
      }
      if (Array.isArray(data.conceptIds)) {
        for (const cid of data.conceptIds) {
          if (typeof cid === 'string' && ulidExact.test(cid)) {
            masteredIds.add(cid);
            structuredIds.add(cid);
          }
        }
      }
    } else if (opened.type === interactiveCheckType) {
      const passed = data.outcome === 'correct';
      const indep = data.evidenceTier === 'independent_witnessed';
      if (passed && indep && Array.isArray(data.conceptIds)) {
        for (const cid of data.conceptIds) {
          if (typeof cid === 'string' && ulidExact.test(cid)) {
            masteredIds.add(cid);
            structuredIds.add(cid);
          }
        }
      }
    }
  }

  return { masteredIds, structuredIds, truncated };
}
