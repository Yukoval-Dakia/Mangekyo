import {
  commandId, createCommandReadContext, factId, listEffectRows, listLiveFactRows, readAvailable,
  readCurrentValueDerivations, readFactRevHistory, readLearnerClock, readObjectCatalog, recordCompletedEffect,
  type CommandHooks, type Db, type DbTransaction, type DerivationId, type ExternalSourceRecipient,
  type FactId, type Json, type LoadedModule, type ReadContext, type ReadTransaction, type Tick,
} from '@mangekyo/kernel/host-api';
import { classroomFact, classroomType } from '@mangekyo/module-activity/views/classroom-values';
import { openMountedWorkbookItems } from '@mangekyo/module-activity/views/evidence-read';
import {
  insideFrozenPosttestWindow, posttestSubmissionType,
} from '@mangekyo/module-activity/views/retention-posttest';
import { studyRecordType } from '@mangekyo/module-activity/views/turn-values';
import { workbookCorrection, workbookCorrectionType } from '@mangekyo/module-activity/views/workbook-correction-values';
import { workbookAttempt, workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import {
  manageOffering, offeringSources, offeringType, parseOfferingRecord, readOffering,
  type Offering, type OfferingRecord,
} from '@mangekyo/module-companion/views/offering';
import {
  recentSurfaceActivities, type SurfaceActivity,
} from '@mangekyo/module-companion/views/surface-activity';
import { parseStudioProject, studioProjectType } from '@mangekyo/module-content/views/critique-project';
import {
  cognitionProbability, inLiftPosttestWindow, isTransferNovelty, isUnitScore, liftAttemptWindow,
  type LiftAttemptObservation,
} from '@mangekyo/module-learner/views/intervention-lift';
import { DAY_MS } from '@mangekyo/module-learner/views/mastery';
import {
  independentRetentionEvidence, retentionNovelty, type RetentionForecast,
} from '@mangekyo/module-learner/views/retention';
import { againstFrozenTarget } from '@mangekyo/module-learner/views/retention-view';
import rule from '@mangekyo/module-plan/facts/rule';
import type { TomorrowWarmup } from '@mangekyo/module-plan/views/today-extras';
import { asRecord, localDay } from '@mangekyo/module-plan/views/validation';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId, studioHost, ulidExact } from '../core/identity.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import {
  openRetentionTarget, readItemDimensions, readPosttestIssuance,
  readPreSubmitIndependence, readWorkbookObservation,
} from '../knowledge/posttest-reads.ts';
import { backgroundBlock } from './faculty-budget.ts';
import {
  defaultAudioProbe, isRestrictedOfferingFact, type AudioReadinessProbe, type OfferingArtifactMode,
} from './offering-artifact-checks.ts';
import { composeOfferingDraft } from './offering-artifacts.ts';
import { selectCognitionPrior, type LiftForecastRow } from './playbook-lift-runner.ts';
import { isRecord, trySync } from './research-shared.ts';
import {
  currentAttention, observedSlot, permitsOffering, surfaceBoundary, surfaceRhythm, todayFocusLockActive,
} from './surface-policy.ts';

export const OFFERING_ACCOUNTING_EFFECT_LABEL = 'offering-accounting-v1';
const BLIND_REVIEW_EFFECT_LABEL = 'faculty-blind-review-v1';
const DAILY_BUDGET_EFFECT_LABEL = 'faculty-daily-budget-v1';
const ACCOUNTING_OWNER = stableId('offering-accounting');
const MIN_COHORT = 8;
const COOLDOWN_MS = 4 * 3600_000;
const HOST_ZONE = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const rateOf = (num: number, den: number) => (den > 0 ? Number((num / den).toFixed(4)) : null);
const safeMs = (iso: unknown): number | null => {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
};

export type OfferingAccountingOutcome = 'missing_basis' | 'budget_blocked' | 'quality_failed' | 'prepared';
export type OfferingAccountingEntry = Readonly<{
  readonly outcome: OfferingAccountingOutcome;
  readonly at: number;
  readonly reason: string;
  readonly source: 'faculty' | 'overnight' | 'warmup' | 'surface';
  readonly goal?: FactId;
  readonly intentKey?: string;
  readonly offeringId?: FactId;
  readonly revision?: number;
  readonly targetId?: FactId;
}>;

export async function recordOfferingAccounting(
  tx: DbTransaction,
  tick: Tick,
  entry: OfferingAccountingEntry,
  stepKey?: string,
) {
  const key = stepKey ?? stableId(
    OFFERING_ACCOUNTING_EFFECT_LABEL, entry.source, entry.outcome, entry.offeringId ?? entry.targetId ?? '',
    String(entry.revision ?? 0), String(entry.at),
  );
  const existing = await listEffectRows(tx, {
    ownerKind: 'session', ownerId: ACCOUNTING_OWNER, stepKey: key, label: OFFERING_ACCOUNTING_EFFECT_LABEL, limit: 1,
  });
  if (existing.length) return;
  await recordCompletedEffect(tx, tick, {
    ownerKind: 'session', ownerId: ACCOUNTING_OWNER, stepKey: key, label: OFFERING_ACCOUNTING_EFFECT_LABEL,
    input: { source: entry.source, outcome: entry.outcome },
    result: entry as unknown as Json,
  });
}

export type RegisterPreparedOfferingRequest = Readonly<{
  readonly target: FactId;
  readonly compareWith?: readonly FactId[];
  readonly intent?: Offering['intent'];
  readonly preferredMode?: OfferingArtifactMode;
  readonly anchor: Offering['placement']['anchor'];
  readonly hours?: number;
  readonly prominence?: Offering['placement']['prominence'];
  readonly source: OfferingAccountingEntry['source'];
  readonly background?: boolean;
  readonly now?: number;
  readonly timeZone?: string;
  readonly maySend?: ExternalSourceRecipient;
  readonly probeAudio?: AudioReadinessProbe;
  readonly requestKey: string;
}>;

export type RegisterPreparedOfferingResult =
  | { readonly status: 'registered'; readonly id: FactId; readonly revision: number; readonly intentKey: string }
  | { readonly status: 'skipped'; readonly bucket: Exclude<OfferingAccountingOutcome, 'prepared'>; readonly reason: string };

async function classifySkipBucket(
  tx: ReadTransaction,
  req: RegisterPreparedOfferingRequest,
  now: number,
  timeZone: string,
): Promise<{ readonly bucket: Exclude<OfferingAccountingOutcome, 'prepared'>; readonly reason: string }> {
  const rhythm = await surfaceRhythm(tx, now, timeZone);
  if (rhythm.carePaused || rhythm.researchDisabled) return { bucket: 'budget_blocked', reason: 'paused_or_disabled' };
  if (req.background && await backgroundBlock(tx, now)) return { bucket: 'budget_blocked', reason: 'background_blocked' };
  if (rhythm.taper && (rhythm.taper.stage === 'exam_day' || rhythm.taper.stage === 'quiet')) {
    return { bucket: 'budget_blocked', reason: 'exam_taper' };
  }
  const boundary = await surfaceBoundary(tx, now, timeZone);
  if (!boundary) return { bucket: 'missing_basis', reason: 'no_active_goal' };
  const read = createCommandReadContext(tx, 'teaching');
  const target = await readAvailable(() => read.fact(req.target, { mode: 'following' }));
  if (!target || boundary.excluded(target.ref.id, target.value)) {
    return { bucket: 'missing_basis', reason: 'target_unavailable' };
  }
  if (isRestrictedOfferingFact(target, now)) return { bucket: 'quality_failed', reason: 'restricted_fact' };
  if (asRecord(target.value).kind === 'concept' && !await observedSlot(tx, req.target, 'teaching')) {
    return { bucket: 'missing_basis', reason: 'concept_unobserved' };
  }
  return { bucket: 'quality_failed', reason: 'artifact_not_ready' };
}

export async function registerPreparedOffering(
  db: Db,
  tx: DbTransaction,
  modules: readonly LoadedModule[],
  hooks: CommandHooks,
  req: RegisterPreparedOfferingRequest,
): Promise<RegisterPreparedOfferingResult> {
  const now = req.now ?? Date.now();
  const timeZone = req.timeZone ?? HOST_ZONE();
  const rhythm = await surfaceRhythm(tx, now, timeZone);
  const anchor = req.anchor === 'focus' && rhythm.todayFocusLocked ? 'note' : req.anchor;
  const composed = await composeOfferingDraft(tx, {
    target: req.target,
    ...(req.compareWith ? { compareWith: req.compareWith } : {}),
    ...(req.intent ? { intent: req.intent } : {}),
    ...(req.preferredMode ? { preferredMode: req.preferredMode } : {}),
    anchor,
    ...(req.hours ? { hours: req.hours } : {}),
    ...(req.prominence ? { prominence: req.prominence } : {}),
    ...(req.background ? { background: true } : {}),
    ...(req.maySend ? { maySend: req.maySend } : {}),
    probeAudio: req.probeAudio ?? defaultAudioProbe,
    now, timeZone,
  });
  if (!composed) {
    const skip = await classifySkipBucket(tx, req, now, timeZone);
    await tx.withLearnerWrite(tick => recordOfferingAccounting(tx, tick, {
      outcome: skip.bucket, at: now, reason: skip.reason, source: req.source, targetId: req.target,
    }, stableId('offer-acct-skip', req.requestKey)));
    return { status: 'skipped', ...skip };
  }
  const handle = studioHost(db, { actor: 'companion' }).boundHandler(modules, hooks, tx);
  const receipt = await handle({
    actor: 'companion', purpose: 'teaching', type: manageOffering,
    id: commandId(stableId(manageOffering, req.requestKey, composed.id, String(composed.expectedRev))),
    deletionWatermark: composed.watermark,
    input: composed.preparedInput as unknown as Json,
  });
  const rev = receipt.wrote[0]?.rev ?? composed.expectedRev + 1;
  await tx.withLearnerWrite(tick => recordOfferingAccounting(tx, tick, {
    outcome: 'prepared', at: now, reason: 'registered', source: req.source,
    goal: composed.goal, intentKey: composed.intentKey, offeringId: composed.id, revision: rev, targetId: req.target,
  }, stableId('offer-acct-ok', req.requestKey, composed.id, String(rev))));
  return { status: 'registered', id: composed.id, revision: rev, intentKey: composed.intentKey };
}

/** Consume TomorrowWarmup without touching locked first items or scanning full history. */
export async function registerTomorrowWarmupOffering(
  db: Db,
  modules: readonly LoadedModule[],
  hooks: CommandHooks,
  warmup: TomorrowWarmup,
  options: { readonly now?: number; readonly probeAudio?: AudioReadinessProbe } = {},
): Promise<
  | { readonly status: 'locked_untouched' | 'empty_shelf'; readonly reason?: string }
  | RegisterPreparedOfferingResult
> {
  if (warmup.state === 'locked') return { status: 'locked_untouched' };
  if (warmup.state !== 'suggested') return { status: 'empty_shelf', reason: warmup.state };
  if (warmup.open.kind !== 'activity' || !ulidExact.test(warmup.open.id)) {
    return { status: 'empty_shelf', reason: 'non_fact_target' };
  }
  const target = factId(warmup.open.id);
  const now = options.now ?? Date.now();
  return studioHost(db).lockedTx(tx => registerPreparedOffering(db, tx, modules, hooks, {
    target, anchor: 'note', hours: 24, prominence: 'quiet', source: 'warmup', now,
    timeZone: warmup.timeZone, ...(options.probeAudio ? { probeAudio: options.probeAudio } : {}),
    requestKey: `warmup:${warmup.day}:${warmup.timeZone}:${warmup.activityId}:${warmup.open.rev}`,
  }));
}

export type OpportunitySample = Readonly<{
  readonly goal: FactId;
  readonly intentKey: string;
  readonly suitable: boolean;
}>;
export type OpportunityEvaluation = Readonly<{
  readonly status: 'measured' | 'unknown';
  readonly labeledCount: number;
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly trueNegatives: number;
  readonly precision: number | null;
  readonly recall: number | null;
}>;

export function evaluateOpportunitySamples(
  samples: readonly OpportunitySample[],
  visibleKeys: ReadonlySet<string>,
): OpportunityEvaluation {
  if (!samples.length) {
    return {
      status: 'unknown', labeledCount: 0, truePositives: 0, falsePositives: 0,
      falseNegatives: 0, trueNegatives: 0, precision: null, recall: null,
    };
  }
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const sample of samples) {
    const shown = visibleKeys.has(`${sample.goal}:${sample.intentKey}`);
    if (shown && sample.suitable) tp += 1;
    else if (shown && !sample.suitable) fp += 1;
    else if (!shown && sample.suitable) fn += 1;
    else tn += 1;
  }
  return {
    status: 'measured', labeledCount: samples.length, truePositives: tp, falsePositives: fp,
    falseNegatives: fn, trueNegatives: tn, precision: rateOf(tp, tp + fp), recall: rateOf(tp, tp + fn),
  };
}

export type CompletionCredential = Readonly<{
  readonly id: FactId;
  readonly rev: number;
  readonly kind: 'workbook_attempt' | 'posttest' | 'correction' | 'study_record' | 'classroom' | 'studio_draft';
  readonly occurredAt: string;
  readonly independence: 'independent' | 'assisted' | 'unknown';
}>;

export type DelayedIndependentSample = Readonly<{
  readonly submissionId: FactId;
  readonly rev: number;
  readonly lane: 'natural_residue' | 'controlled_posttest';
  readonly occurredAt: string;
  readonly score: number;
  readonly priorOrBaseline: number;
  readonly delta: number;
  readonly novelty?: 'isomorphic' | 'transfer';
}>;

export type AccountingBucketEntry = Readonly<{
  readonly at: number;
  readonly reason: string;
  readonly goal?: FactId;
  readonly intentKey?: string;
  readonly offeringId?: FactId;
  readonly revision?: number;
}>;

export type ReconciledOfferingItem = Readonly<{
  readonly goal: FactId;
  readonly intentKey: string;
  readonly offeringId: FactId;
  readonly revision: number;
  readonly intent: Offering['intent'];
  readonly anchor: Offering['placement']['anchor'];
  readonly preparedAt: number | null;
  readonly confirmedVisibleCount: number;
  readonly firstVisibleAt: string | null;
  readonly opened: boolean;
  readonly used: boolean;
  readonly domainCompleted: boolean;
  readonly completionCredentials: readonly CompletionCredential[];
  readonly delayedIndependent: Readonly<{
    readonly status: 'unknown' | 'pending' | 'measured';
    readonly comparableSamples: readonly DelayedIndependentSample[];
    readonly assistedExcludedCount: number;
    readonly unknownReason:
      | 'no_visible_exposure' | 'open_only_not_learning' | 'assisted_only'
      | 'no_comparable_sample' | 'window_pending' | 'insufficient_cohort' | null;
  }>;
  readonly feedback: Readonly<{
    readonly rejected: boolean;
    readonly wrongTiming: boolean;
    readonly hiddenOrRestored: boolean;
  }>;
}>;

export type SurfaceReconciliationReport = Readonly<{
  readonly version: 1;
  readonly asOf: string;
  readonly window: Readonly<{
    readonly from: string;
    readonly through: string;
    readonly lookbackDays: number;
    readonly naturalResidueWindowDays: readonly [1, 21];
    readonly controlledPosttestWindowDays: readonly [3, 14];
    readonly minComparableSamples: number;
  }>;
  readonly denominators: Readonly<{
    readonly preparedOfferings: number;
    readonly claimedLeases: number;
    readonly confirmedVisibleExposures: number;
    readonly openedAfterVisible: number;
    readonly usedAfterVisible: number;
    readonly domainCompletedExposures: number;
    readonly comparableDelayedIndependentSamples: number;
    readonly assistedExcludedSamples: number;
    readonly pendingObservationExposures: number;
    readonly unknownOutcomeExposures: number;
  }>;
  readonly rates: Readonly<{
    readonly usageRate: number | null;
    readonly openRate: number | null;
    readonly domainCompletionRate: number | null;
    readonly explicitDislikeRate: number | null;
    readonly wrongTimingRate: number | null;
    readonly restoreRate: number | null;
  }>;
  readonly accounting: Readonly<{
    readonly missingBasis: Readonly<{ readonly count: number; readonly items: readonly AccountingBucketEntry[] }>;
    readonly budgetBlocked: Readonly<{ readonly count: number; readonly items: readonly AccountingBucketEntry[] }>;
    readonly qualityFailed: Readonly<{ readonly count: number; readonly items: readonly AccountingBucketEntry[] }>;
    readonly preparedNotShown: Readonly<{ readonly count: number; readonly items: readonly AccountingBucketEntry[] }>;
    readonly shownUnused: Readonly<{ readonly count: number; readonly items: readonly AccountingBucketEntry[] }>;
    readonly excludedProxies: Readonly<{
      readonly openEventsNotCountedAsLearning: number;
      readonly preparedArtifactsNotCountedAsLearning: number;
      readonly dreamingWroteFactCountNotUsed: true;
    }>;
  }>;
  readonly delayedIndependent: Readonly<{
    readonly verdict: 'unknown' | 'positive' | 'negative' | 'inconclusive';
    readonly comparableSampleCount: number;
    readonly naturalResidueCount: number;
    readonly controlledPosttestCount: number;
    readonly assistedExcludedCount: number;
    readonly observedMeanDelta: number | null;
    readonly interval: readonly [number, number] | null;
    readonly duplicateOutcomeCount: number;
    readonly proxyGuard: Readonly<{
      readonly openIsLearning: false;
      readonly artifactCountIsLearning: false;
      readonly wroteFactCountIsLearning: false;
    }>;
  }>;
  readonly opportunityEval: OpportunityEvaluation;
  readonly invariants: Readonly<{
    readonly unauthorizedPresentations: number;
    readonly repushedAfterRejection: number;
    readonly focusHijacks: number;
    readonly crossDeviceDuplicateActiveExposures: number;
    readonly duplicateLearningOutcomeCredits: number;
    readonly allZero: boolean;
  }>;
  readonly unknowns: readonly string[];
  readonly items: readonly ReconciledOfferingItem[];
}>;

type OfferingVersionMeta = Readonly<{
  readonly offering: Offering;
  readonly sourceIds: ReadonlySet<FactId>;
  readonly key: string;
}>;

type AttemptCandidate = Readonly<{
  readonly id: FactId;
  readonly rev: number;
  readonly type: string;
  readonly paperId: FactId;
  readonly submittedAt: string;
  readonly submittedMs: number;
  readonly itemIds: readonly string[];
}>;

type DomainCandidate = Readonly<{
  readonly id: FactId;
  readonly rev: number;
  readonly kind: CompletionCredential['kind'];
  readonly occurredAt: string;
  readonly occurredMs: number;
  readonly refIds: ReadonlySet<string>;
}>;

type InspectedAttempt = Readonly<{
  readonly independence: 'independent' | 'assisted' | 'unknown';
  readonly paperId?: FactId;
  readonly concepts: readonly string[];
  readonly obs?: LiftAttemptObservation;
}>;

type VisibleActivity = Extract<SurfaceActivity, { leaseId: FactId }> & { readonly action: 'visible' };

async function inspectAttemptItem(
  tx: ReadTransaction,
  read: ReadContext,
  cutoff: Tick,
  candidate: AttemptCandidate,
  itemId: string,
): Promise<InspectedAttempt> {
  const fact = await readAvailable(() => read.fact(candidate.id, { mode: 'following' }));
  if (!fact) return { independence: 'unknown', concepts: [] };
  const attempt = trySync(() => workbookAttempt(fact.value));
  if (!attempt) return { independence: 'unknown', concepts: [] };
  const issued = fact.type === posttestSubmissionType
    ? await readAvailable(() => readPosttestIssuance(tx, read, attempt.paperId as FactId))
    : undefined;
  const paperId = issued?.issuance.paper.id ?? (attempt.paperId as FactId);
  const opened = await readAvailable(() => openRetentionTarget(tx, read, paperId, itemId));
  if (!opened) return { independence: 'unknown', paperId, concepts: [] };
  const concepts = await readAvailable(() => readItemDimensions(tx, read, opened.question.sourceQuestionRef, cutoff))
    ?? [];
  const rawObs = await readAvailable(() => readWorkbookObservation(tx, read, opened, candidate.id));
  if (!rawObs) return { independence: 'unknown', paperId, concepts };
  let resolved = rawObs;
  if (fact.type === workbookAttemptType && resolved.exposure.kind === 'unknown') {
    const paper = { id: opened.target.paper.id, rev: attempt.paperRev ?? opened.target.paper.rev };
    const pre = await readAvailable(() =>
      readPreSubmitIndependence(tx, paper, opened.target.itemId, fact.ref, resolved.admittedAt));
    if (pre) resolved = { ...resolved, exposure: pre.process.exposure, helpLevel: pre.process.helpLevel };
    // Storage-only help records may only downgrade unknown -> assisted; never promote to independent.
    if (resolved.exposure.kind === 'unknown') {
      const storageCheck = await readAvailable(() =>
        openMountedWorkbookItems(tx, createCommandReadContext(tx, 'storage'))(
          fact.ref, paper, opened.target.itemId, resolved.admittedAt,
        ));
      if (storageCheck?.process.exposure.kind === 'exposed') {
        resolved = { ...resolved, exposure: storageCheck.process.exposure, helpLevel: storageCheck.process.helpLevel };
      }
    }
  }
  const helped = resolved.exposure.kind === 'exposed'
    || (resolved.helpLevel !== 'independent' && resolved.helpLevel !== 'unknown');
  const independence: InspectedAttempt['independence'] = helped
    ? 'assisted'
    : resolved.exposure.kind === 'independent' ? 'independent' : 'unknown';
  if (independence !== 'independent' || resolved.result === 'unknown') return { independence, paperId, concepts };
  const score = resolved.scoreNorm ?? (resolved.result === 'correct' ? 1 : 0);
  if (!isUnitScore(score)) return { independence, paperId, concepts };
  return {
    independence: 'independent',
    paperId,
    concepts,
    obs: {
      submission: { id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch },
      paperId: opened.target.paper.id, paperRev: opened.source.ref.rev, itemId: opened.target.itemId,
      submittedAt: resolved.submittedAt, admittedAt: resolved.admittedAt,
      result: resolved.result, score, novelty: 'same', concepts,
    },
  };
}

function summarizeDelayedVerdict(samples: readonly DelayedIndependentSample[]) {
  const n = samples.length;
  if (!n) return { verdict: 'unknown' as const, mean: null, interval: null };
  const mean = Number((samples.reduce((sum, s) => sum + s.delta, 0) / n).toFixed(4));
  if (n < MIN_COHORT) return { verdict: 'unknown' as const, mean, interval: null };
  const radius = Math.sqrt((2 * Math.log(40)) / n);
  const low = Number(Math.max(-1, mean - radius).toFixed(4));
  const high = Number(Math.min(1, mean + radius).toFixed(4));
  const verdict = low > 0 ? 'positive' as const : high < 0 ? 'negative' as const : 'inconclusive' as const;
  return { verdict, mean, interval: [low, high] as const };
}

function parseAccountingEntry(raw: unknown): OfferingAccountingEntry | undefined {
  if (!isRecord(raw) || typeof raw.at !== 'number' || typeof raw.reason !== 'string') return;
  if (!['missing_basis', 'budget_blocked', 'quality_failed', 'prepared'].includes(String(raw.outcome))) return;
  return raw as unknown as OfferingAccountingEntry;
}

export type ReconcileSurfaceOptions = Readonly<{
  readonly now?: number;
  readonly timeZone?: string;
  readonly lookbackDays?: number;
  readonly opportunitySamples?: readonly OpportunitySample[];
}>;

/** Reconcile confirmed visible exposures -> opens -> original-domain completions -> delayed independent outcomes. */
export async function reconcileSurfaceOfferings(
  tx: ReadTransaction,
  options: ReconcileSurfaceOptions = {},
): Promise<SurfaceReconciliationReport> {
  const now = options.now ?? Date.now();
  const timeZone = options.timeZone ?? HOST_ZONE();
  const lookbackDays = Math.max(1, Math.min(90, Math.floor(options.lookbackDays ?? 30)));
  const fromMs = now - lookbackDays * DAY_MS;

  const [rhythm, boundary, catalogRows, allActivities, effectRows, ruleRows, settings] = await Promise.all([
    surfaceRhythm(tx, now, timeZone),
    surfaceBoundary(tx, now, timeZone),
    readObjectCatalog(tx, { types: [offeringType], purpose: 'storage' }),
    recentSurfaceActivities(tx, 512),
    listEffectRows(tx, {
      labels: [OFFERING_ACCOUNTING_EFFECT_LABEL, BLIND_REVIEW_EFFECT_LABEL, DAILY_BUDGET_EFFECT_LABEL],
      state: 'done', order: 'started_desc', limit: 256,
    }),
    readObjectCatalog(tx, { types: [rule.type], purpose: 'storage' }),
    currentResearchSettings(tx),
  ]);
  const parsedRules = ruleRows.map(r => rule.schema.parse(r.data));
  const offeringIds = [...new Set([
    ...catalogRows.map(r => r.id),
    ...allActivities.flatMap(a => ('id' in a.data ? [a.data.id] : [])),
  ])];
  const revRows = offeringIds.length
    ? await readFactRevHistory(tx, { types: [offeringType], factIds: offeringIds, kind: 'value', limit: 512 })
    : [];

  const versions = new Map<string, OfferingVersionMeta>();
  const latestById = new Map<FactId, OfferingRecord>();
  for (const row of revRows) {
    const parsed = trySync(() => parseOfferingRecord(row.data));
    if (!parsed) continue;
    const prev = latestById.get(parsed.id);
    if (!prev || parsed.revision > prev.revision) latestById.set(parsed.id, parsed);
    if (parsed.status !== 'active') continue;
    const key = `${parsed.id}:${parsed.revision}`;
    const sourceIds = new Set<FactId>([parsed.target, ...offeringSources(parsed.manifest).facts.map(f => f.id)]);
    versions.set(key, { offering: parsed, sourceIds, key });
  }

  const windowActs = allActivities
    .filter(a => a.data.at >= fromMs && a.data.at <= now)
    .sort((a, b) => a.data.at - b.data.at || a.id.localeCompare(b.id));
  const chronoAll = [...allActivities].sort((a, b) => a.data.at - b.data.at || a.id.localeCompare(b.id));

  // Deduplicate confirmed visible exposures strictly by leaseId.
  const visibleByLease = new Map<FactId, VisibleActivity>();
  const claimedLeases = new Set<FactId>();
  let openEventCount = 0;
  for (const { data } of windowActs) {
    if (data.action === 'claim') claimedLeases.add(data.leaseId);
    if (data.action === 'visible' && !visibleByLease.has(data.leaseId)) {
      visibleByLease.set(data.leaseId, data as VisibleActivity);
    }
    if (data.action === 'open') openEventCount += 1;
  }
  const visibleList = [...visibleByLease.values()].sort((a, b) => a.at - b.at || a.leaseId.localeCompare(b.leaseId));

  // Load completion & cognition@6.1 candidates only when at least one confirmed visible exposure exists.
  const teaching = createCommandReadContext(tx, 'teaching');
  const cutoff = await readLearnerClock(tx);
  const attemptCandidates: AttemptCandidate[] = [];
  const otherCandidates: DomainCandidate[] = [];
  let forecastRows: LiftForecastRow[] = [];
  if (visibleList.length) {
    const [attemptRows, domainRows, rawForecasts] = await Promise.all([
      listLiveFactRows(tx, {
        types: [workbookAttemptType, posttestSubmissionType], purpose: 'teaching', order: 'created_desc', limit: 256,
      }),
      listLiveFactRows(tx, {
        types: [workbookCorrectionType, studyRecordType, classroomType, studioProjectType],
        purpose: 'teaching', order: 'created_desc', limit: 256,
      }),
      readCurrentValueDerivations<RetentionForecast>(
        tx, 'predict.forecast', 256, undefined, undefined, 'learner/retention-forecast@1',
      ),
    ]);
    forecastRows = rawForecasts.flatMap(r =>
      r.value.kind === 'value' && isRecord(r.value.value)
        ? [{
            id: r.id as DerivationId, key: r.slot_key, effectiveTick: r.effective_tick,
            forecast: r.value.value as RetentionForecast,
          }]
        : []);
    for (const row of attemptRows) {
      const parsed = trySync(() => workbookAttempt(row.data));
      const ms = parsed ? safeMs(parsed.submittedAt) : null;
      if (!parsed || ms === null || ms > now) continue;
      let itemIds = [...new Set(parsed.feedback.flatMap(f => (f.questionId ? [f.questionId] : [])))];
      if (!itemIds.length && row.type === posttestSubmissionType) {
        const issued = await readAvailable(() => readPosttestIssuance(tx, teaching, factId(parsed.paperId)));
        if (issued) itemIds = [issued.issuance.itemId];
      }
      attemptCandidates.push({
        id: row.id, rev: row.currentRev, type: row.type, paperId: factId(parsed.paperId),
        submittedAt: parsed.submittedAt, submittedMs: ms, itemIds,
      });
    }
    attemptCandidates.sort((a, b) => a.submittedMs - b.submittedMs || a.id.localeCompare(b.id));
    for (const row of domainRows) {
      if (row.type === workbookCorrectionType) {
        const c = trySync(() => workbookCorrection(row.data));
        const ms = c ? safeMs(c.correctedAt) : null;
        if (!c || ms === null || ms > now) continue;
        const refs = new Set<string>([row.id, c.attempt.id, c.paperId].filter(Boolean));
        otherCandidates.push({
          id: row.id, rev: row.currentRev, kind: 'correction',
          occurredAt: new Date(ms).toISOString(), occurredMs: ms, refIds: refs,
        });
      } else if (row.type === studyRecordType) {
        const rec = asRecord(row.data);
        const ms = safeMs(rec.submittedAt) ?? safeMs(rec.recordedAt);
        if (ms === null || ms > now) continue;
        const refs = new Set<string>([row.id]);
        if (typeof rec.materialId === 'string') refs.add(rec.materialId);
        if (typeof rec.targetId === 'string') refs.add(rec.targetId);
        if (isRecord(rec.offlinePack) && typeof rec.offlinePack.id === 'string') refs.add(rec.offlinePack.id);
        otherCandidates.push({
          id: row.id, rev: row.currentRev, kind: 'study_record',
          occurredAt: new Date(ms).toISOString(), occurredMs: ms, refIds: refs,
        });
      } else if (row.type === classroomType) {
        const cls = trySync(() => classroomFact(row.data));
        const rec = asRecord(row.data);
        const ms = safeMs(rec.finishedAt);
        if (!cls || ms === null || ms > now) continue;
        otherCandidates.push({
          id: row.id, rev: row.currentRev, kind: 'classroom',
          occurredAt: new Date(ms).toISOString(), occurredMs: ms, refIds: new Set([row.id]),
        });
      } else if (row.type === studioProjectType) {
        const proj = trySync(() => parseStudioProject(row.data));
        const ms = proj ? safeMs(proj.updatedAt) : null;
        if (!proj || ms === null || ms > now || proj.drafts.length < 2) continue;
        otherCandidates.push({
          id: row.id, rev: row.currentRev, kind: 'studio_draft',
          occurredAt: proj.updatedAt, occurredMs: ms, refIds: new Set([row.id]),
        });
      }
    }
    otherCandidates.sort((a, b) => a.occurredMs - b.occurredMs || a.id.localeCompare(b.id));
  }

  // Global deduplication sets guarantee zero double-counting of any learning outcome.
  const creditedCompletionIds = new Set<FactId>();
  const creditedDelayedIds = new Set<FactId>();
  const visibleByVersion = new Map<string, VisibleActivity[]>();
  for (const v of visibleList) {
    const k = `${v.id}:${v.revision}`;
    const list = visibleByVersion.get(k);
    if (list) list.push(v);
    else visibleByVersion.set(k, [v]);
  }

  const allKeys = new Set<string>([...versions.keys(), ...visibleByVersion.keys()]);
  const sortedKeys = [...allKeys].sort((a, b) => {
    const av = visibleByVersion.get(a)?.[0]?.at ?? versions.get(a)?.offering.validFrom ?? 0;
    const bv = visibleByVersion.get(b)?.[0]?.at ?? versions.get(b)?.offering.validFrom ?? 0;
    return av - bv || a.localeCompare(b);
  });

  const items: ReconciledOfferingItem[] = [];
  const visibleIntentKeys = new Set<string>();
  const allDelayedSamples: DelayedIndependentSample[] = [];
  let openedAfterVisible = 0;
  let usedAfterVisible = 0;
  let domainCompletedExposures = 0;
  let rejectedVisible = 0;
  let laterVisible = 0;
  let restoredVisible = 0;
  let pendingObservationExposures = 0;
  let unknownOutcomeExposures = 0;
  let totalAssistedExcluded = 0;
  const preparedNotShownItems: AccountingBucketEntry[] = [];
  const shownUnusedItems: AccountingBucketEntry[] = [];

  for (const key of sortedKeys) {
    const meta = versions.get(key);
    if (!meta) continue;
    const { offering, sourceIds } = meta;
    if (offering.validFrom < fromMs && !visibleByVersion.has(key)) continue;
    const vis = visibleByVersion.get(key) ?? [];
    const firstVis = vis[0];
    if (firstVis) visibleIntentKeys.add(`${offering.goal}:${offering.intentKey}`);

    const credentials: CompletionCredential[] = [];
    const delayedSamples: DelayedIndependentSample[] = [];
    let assistedExcluded = 0;

    if (firstVis) {
      const targetConcepts = new Set<string>();
      for (const sid of sourceIds) {
        const snap = await readAvailable(() => teaching.fact(sid, { mode: 'following' }));
        if (!snap) continue;
        const rec = asRecord(snap.value);
        if (rec.kind === 'concept') targetConcepts.add(sid);
        if (Array.isArray(rec.conceptIds)) {
          for (const cid of rec.conceptIds) if (typeof cid === 'string') targetConcepts.add(cid);
        }
      }
      const triggerConcepts = [...targetConcepts];
      const residueWindow = liftAttemptWindow(firstVis.at, now, triggerConcepts);

      for (const att of attemptCandidates) {
        if (att.submittedMs < firstVis.at || creditedCompletionIds.has(att.id)) continue;
        let matchedThisAttempt = false;
        let sawAssisted = false;
        let chosenObs: LiftAttemptObservation | undefined;
        let posttestSample: DelayedIndependentSample | undefined;

        for (const itemId of att.itemIds) {
          const inspected = await inspectAttemptItem(tx, teaching, cutoff, att, itemId);
          const directMatch = sourceIds.has(att.paperId) || sourceIds.has(att.id)
            || Boolean(inspected.paperId && sourceIds.has(inspected.paperId));
          const conceptMatch = inspected.concepts.some(c => targetConcepts.has(c));
          if (!directMatch && !conceptMatch) continue;
          matchedThisAttempt = true;
          if (inspected.independence === 'assisted') {
            sawAssisted = true;
            continue;
          }
          if (inspected.independence !== 'independent' || !inspected.obs) continue;
          chosenObs ??= inspected.obs;
          if (att.type === posttestSubmissionType && !posttestSample
              && inLiftPosttestWindow(firstVis.at, att.submittedMs)) {
            const issued = await readAvailable(() => readPosttestIssuance(tx, teaching, att.paperId));
            const frozen = issued && forecastRows.find(f => f.id === issued.issuance.forecastId);
            if (issued && frozen) {
              const openedT = await readAvailable(() =>
                openRetentionTarget(tx, teaching, issued.issuance.paper.id, itemId));
              const rawO = openedT && await readAvailable(() =>
                readWorkbookObservation(tx, teaching, openedT, att.id, frozen.id));
              const against = rawO ? againstFrozenTarget(rawO, frozen.forecast.input.target) : undefined;
              const nov = against?.novelty && Object.hasOwn(retentionNovelty, against.novelty)
                ? retentionNovelty[against.novelty] : 'same';
              const baseline = independentRetentionEvidence(frozen.forecast.input)
                .filter(e => (safeMs(e.occurred_at) ?? Infinity) <= firstVis.at)
                .sort((a, b) => b.occurred_at.localeCompare(a.occurred_at))[0];
              const baseScore = isUnitScore(baseline?.score_norm ?? null)
                ? baseline!.score_norm!
                : baseline?.outcome === 'correct' ? 1 : baseline?.outcome === 'incorrect' ? 0 : null;
              if (against && insideFrozenPosttestWindow(against, frozen.forecast.input.window, issued.issuance.effectiveTick)
                  && isTransferNovelty(nov) && baseScore !== null) {
                posttestSample = {
                  submissionId: att.id, rev: att.rev, lane: 'controlled_posttest', occurredAt: att.submittedAt,
                  score: inspected.obs.score, priorOrBaseline: baseScore,
                  delta: Number((inspected.obs.score - baseScore).toFixed(4)), novelty: nov,
                };
              }
            }
          }
        }
        if (!matchedThisAttempt) continue;
        creditedCompletionIds.add(att.id);
        const independence = sawAssisted ? 'assisted' : chosenObs ? 'independent' : 'unknown';
        credentials.push({
          id: att.id, rev: att.rev, kind: att.type === posttestSubmissionType ? 'posttest' : 'workbook_attempt',
          occurredAt: att.submittedAt, independence,
        });
        if (sawAssisted) {
          assistedExcluded += 1;
          totalAssistedExcluded += 1;
          continue;
        }
        if (!chosenObs || creditedDelayedIds.has(att.id)) continue;
        if (posttestSample) {
          creditedDelayedIds.add(att.id);
          delayedSamples.push(posttestSample);
          allDelayedSamples.push(posttestSample);
          continue;
        }
        const inResidueWindow = triggerConcepts.length
          ? residueWindow.matches(chosenObs)
          : att.submittedMs >= firstVis.at + DAY_MS && att.submittedMs <= firstVis.at + 21 * DAY_MS;
        if (!inResidueWindow) continue;
        const priorConcepts = triggerConcepts.length ? triggerConcepts : chosenObs.concepts;
        const prior = selectCognitionPrior(forecastRows, chosenObs, priorConcepts);
        const pPrior = prior ? cognitionProbability(prior.forecast) : null;
        if (pPrior !== null) {
          creditedDelayedIds.add(att.id);
          const sample: DelayedIndependentSample = {
            submissionId: att.id, rev: att.rev, lane: 'natural_residue', occurredAt: chosenObs.submittedAt,
            score: chosenObs.score, priorOrBaseline: pPrior,
            delta: Number((chosenObs.score - pPrior).toFixed(4)),
          };
          delayedSamples.push(sample);
          allDelayedSamples.push(sample);
        }
      }

      for (const dom of otherCandidates) {
        if (dom.occurredMs < firstVis.at || creditedCompletionIds.has(dom.id)) continue;
        if (![...sourceIds].some(sid => dom.refIds.has(sid))) continue;
        creditedCompletionIds.add(dom.id);
        credentials.push({
          id: dom.id, rev: dom.rev, kind: dom.kind, occurredAt: dom.occurredAt, independence: 'unknown',
        });
      }
    }

    // Score each confirmed visible exposure individually so rates use confirmedVisibleExposures as exact denominator.
    let anyOpened = false;
    let anyUsedEvent = false;
    let anyRejected = false;
    let anyWrongTiming = false;
    let anyRestored = false;
    const domainCompleted = credentials.length > 0;
    for (let i = 0; i < vis.length; i += 1) {
      const v = vis[i]!;
      const nextAt = vis[i + 1]?.at ?? Infinity;
      const followups = windowActs.filter(a =>
        'id' in a.data && a.data.id === offering.id && a.data.revision === offering.revision
        && a.data.planRevision === v.planRevision && a.data.at >= v.at && a.data.at < nextAt);
      const expOpened = followups.some(a => a.data.action === 'open' || a.data.action === 'use');
      const expUsedEvent = followups.some(a => a.data.action === 'use');
      const expRejected = followups.some(a => a.data.action === 'reject');
      const expLater = followups.some(a => a.data.action === 'later');
      const expRestored = followups.some(a =>
        a.data.action === 'hide' || (a.data.action === 'release' && a.data.leaseId === v.leaseId));
      const expCompleted = i === 0 && domainCompleted;
      const expUsed = expUsedEvent || expCompleted;
      anyOpened ||= expOpened;
      anyUsedEvent ||= expUsedEvent;
      anyRejected ||= expRejected;
      anyWrongTiming ||= expLater;
      anyRestored ||= expRestored;
      if (expOpened) openedAfterVisible += 1;
      if (expUsed) usedAfterVisible += 1;
      if (expCompleted) domainCompletedExposures += 1;
      if (expRejected) rejectedVisible += 1;
      if (expLater) laterVisible += 1;
      if (expRestored) restoredVisible += 1;
      if (!expOpened && !expUsed) {
        shownUnusedItems.push({
          at: v.at, reason: 'shown_unused', goal: offering.goal, intentKey: offering.intentKey,
          offeringId: offering.id, revision: offering.revision,
        });
      }
    }

    const used = anyUsedEvent || domainCompleted;
    const pendingWindow = Boolean(firstVis && now < firstVis.at + 21 * DAY_MS && !delayedSamples.length);
    const delayedStatus: ReconciledOfferingItem['delayedIndependent']['status'] =
      delayedSamples.length ? 'measured' : pendingWindow ? 'pending' : 'unknown';
    const unknownReason: ReconciledOfferingItem['delayedIndependent']['unknownReason'] =
      delayedSamples.length ? null
        : !firstVis ? 'no_visible_exposure'
          : assistedExcluded > 0 ? 'assisted_only'
            : pendingWindow ? 'window_pending'
              : (anyOpened && !domainCompleted) ? 'open_only_not_learning'
                : 'no_comparable_sample';

    if (firstVis) {
      if (delayedStatus === 'pending') pendingObservationExposures += 1;
      if (delayedStatus === 'unknown') unknownOutcomeExposures += 1;
    }

    items.push({
      goal: offering.goal, intentKey: offering.intentKey, offeringId: offering.id, revision: offering.revision,
      intent: offering.intent, anchor: offering.placement.anchor, preparedAt: offering.artifact.preparedAt,
      confirmedVisibleCount: vis.length, firstVisibleAt: firstVis ? new Date(firstVis.at).toISOString() : null,
      opened: anyOpened, used, domainCompleted, completionCredentials: credentials,
      delayedIndependent: {
        status: delayedStatus, comparableSamples: delayedSamples,
        assistedExcludedCount: assistedExcluded, unknownReason,
      },
      feedback: { rejected: anyRejected, wrongTiming: anyWrongTiming, hiddenOrRestored: anyRestored },
    });
  }

  // Separate 5-bucket accounting from existing effects ledger + live offering validity.
  const missingBasisItems: AccountingBucketEntry[] = [];
  const budgetBlockedItems: AccountingBucketEntry[] = [];
  const qualityFailedItems: AccountingBucketEntry[] = [];
  for (const eff of effectRows) {
    if (eff.label === OFFERING_ACCOUNTING_EFFECT_LABEL) {
      const parsed = parseAccountingEntry(eff.result);
      if (!parsed || parsed.at < fromMs || parsed.at > now) continue;
      const entry: AccountingBucketEntry = {
        at: parsed.at, reason: parsed.reason,
        ...(parsed.goal ? { goal: parsed.goal } : {}),
        ...(parsed.intentKey ? { intentKey: parsed.intentKey } : {}),
        ...(parsed.offeringId ? { offeringId: parsed.offeringId } : {}),
        ...(parsed.revision ? { revision: parsed.revision } : {}),
      };
      if (parsed.outcome === 'missing_basis') missingBasisItems.push(entry);
      else if (parsed.outcome === 'budget_blocked') budgetBlockedItems.push(entry);
      else if (parsed.outcome === 'quality_failed') qualityFailedItems.push(entry);
    } else if (eff.label === BLIND_REVIEW_EFFECT_LABEL && isRecord(eff.result) && eff.result.verdict !== 'pass') {
      qualityFailedItems.push({ at: now, reason: `blind_review:${String(eff.result.verdict ?? 'failed')}` });
    } else if (eff.label === DAILY_BUDGET_EFFECT_LABEL && eff.stepKey === rhythm.day && isRecord(eff.result)) {
      const reserved = typeof eff.result.reserved === 'number' ? eff.result.reserved : 0;
      const limitMicros = settings?.dailyBudgetUsd !== undefined ? Math.round(settings.dailyBudgetUsd * 1_000_000) : 0;
      if (limitMicros > 0 && reserved >= limitMicros) {
        budgetBlockedItems.push({ at: now, reason: 'daily_budget_exhausted' });
      }
    }
  }
  const attention = await currentAttention(tx, rhythm, boundary);
  for (const latest of latestById.values()) {
    if (latest.status !== 'active' || latest.validFrom < fromMs) continue;
    const key = `${latest.id}:${latest.revision}`;
    if (visibleByVersion.has(key)) continue;
    if (rhythm.carePaused || rhythm.researchDisabled) {
      budgetBlockedItems.push({
        at: now, reason: rhythm.carePaused ? 'care_paused' : 'research_disabled',
        goal: latest.goal, intentKey: latest.intentKey, offeringId: latest.id, revision: latest.revision,
      });
      continue;
    }
    const live = await readOffering(tx, latest.id, now);
    const permitted = live && await permitsOffering(
      tx, live, boundary, { now, timeZone, taper: rhythm.taper, skipAudioProbe: true },
    );
    if (!live || !permitted) {
      if (now < latest.expiresAt) {
        const reason = rhythm.taper && (rhythm.taper.stage === 'exam_day' || rhythm.taper.stage === 'quiet')
          ? 'exam_taper' : 'basis_invalid_or_revoked';
        const targetBucket = reason === 'exam_taper' ? budgetBlockedItems : missingBasisItems;
        targetBucket.push({
          at: latest.validFrom, reason, goal: latest.goal,
          intentKey: latest.intentKey, offeringId: latest.id, revision: latest.revision,
        });
      }
    } else if (!attention.available) {
      budgetBlockedItems.push({
        at: now, reason: 'attention_budget_exhausted', goal: latest.goal,
        intentKey: latest.intentKey, offeringId: latest.id, revision: latest.revision,
      });
    } else if (latest.artifact.preparedAt !== null) {
      preparedNotShownItems.push({
        at: latest.validFrom, reason: 'prepared_not_shown', goal: latest.goal,
        intentKey: latest.intentKey, offeringId: latest.id, revision: latest.revision,
      });
    }
  }

  // Zero-violation safety invariant audit over stored receipts.
  let unauthorizedPresentations = 0;
  let repushedAfterRejection = 0;
  let focusHijacks = 0;
  let crossDeviceDuplicateActiveExposures = 0;
  const refusalDirectiveIds = [...new Set(chronoAll.flatMap(a =>
    a.data.action === 'reject' || a.data.action === 'later' ? [a.data.directiveId] : []))];
  const retractedAtTick = new Map<FactId, bigint>();
  if (refusalDirectiveIds.length) {
    const retractions = await readFactRevHistory(tx, {
      factIds: refusalDirectiveIds, kind: 'retraction', limit: 256,
    });
    for (const r of retractions) {
      const prev = retractedAtTick.get(r.factId);
      const t = BigInt(r.tick);
      if (prev === undefined || t < prev) retractedAtTick.set(r.factId, t);
    }
  }
  const activeRefusals = new Map<
    string,
    { readonly directiveId: FactId; readonly at: number; readonly reopenAt: number | null }
  >();
  const activeLeases = new Map<FactId, { readonly until: number; readonly releasedAt?: number }>();
  const visibleByDay = new Map<string, number>();
  let lastVisibleAt = -1;

  for (const act of chronoAll) {
    const { data } = act;
    const actTick = BigInt(act.createdTick);
    if (data.action === 'reject' || data.action === 'later') {
      const meta = versions.get(`${data.id}:${data.revision}`);
      if (meta) {
        const rk = `${meta.offering.goal}:${meta.offering.intentKey}`;
        activeRefusals.set(rk, { directiveId: data.directiveId, at: data.at, reopenAt: data.reopenAt });
      }
    } else if (data.action === 'undo' || data.action === 'reopen') {
      for (const [rk, info] of activeRefusals) {
        if (info.directiveId === data.directiveId) activeRefusals.delete(rk);
      }
    } else if (data.action === 'claim' || data.action === 'visible') {
      const meta = versions.get(`${data.id}:${data.revision}`);
      if (meta) {
        const rk = `${meta.offering.goal}:${meta.offering.intentKey}`;
        const ref = activeRefusals.get(rk);
        const retractedTick = ref ? retractedAtTick.get(ref.directiveId) : undefined;
        const stillActive = ref && (retractedTick === undefined || retractedTick > actTick);
        if (stillActive && data.at > ref.at && (ref.reopenAt === null || data.at < ref.reopenAt)) {
          repushedAfterRejection += 1;
        }
      }
      if (data.action === 'claim') {
        for (const [lid, state] of activeLeases) {
          if (lid !== data.leaseId && state.releasedAt === undefined && data.at < state.until) {
            crossDeviceDuplicateActiveExposures += 1;
          }
        }
        activeLeases.set(data.leaseId, { until: data.until });
      } else {
        const metaV = versions.get(`${data.id}:${data.revision}`);
        if (!metaV || data.at < metaV.offering.validFrom || data.at >= metaV.offering.expiresAt
            || metaV.offering.deletionWatermark !== data.watermark) {
          unauthorizedPresentations += 1;
        } else if (metaV.offering.placement.anchor === 'focus') {
          const vDay = localDay(new Date(data.at).toISOString(), timeZone);
          if (vDay && todayFocusLockActive(parsedRules, vDay, timeZone)) {
            const vRule = ruleRows.find(r => {
              const p = rule.schema.parse(r.data);
              return p.kind === 'lock' && p.date === vDay && (!p.warmup || p.warmup.timeZone === timeZone);
            });
            if (vRule && BigInt(vRule.createdTick) < actTick) focusHijacks += 1;
          }
        }
        const dKey = localDay(new Date(data.at).toISOString(), timeZone) ?? '';
        const count = (visibleByDay.get(dKey) ?? 0) + 1;
        visibleByDay.set(dKey, count);
        if (count > 2 || (lastVisibleAt >= 0 && data.at - lastVisibleAt < COOLDOWN_MS)) {
          crossDeviceDuplicateActiveExposures += 1;
        }
        lastVisibleAt = data.at;
      }
    } else if (data.action === 'release') {
      const prev = activeLeases.get(data.leaseId);
      if (prev) activeLeases.set(data.leaseId, { ...prev, releasedAt: data.at });
    }
  }

  const visibleDen = visibleList.length;
  const summary = summarizeDelayedVerdict(allDelayedSamples);
  const opportunityEval = evaluateOpportunitySamples(options.opportunitySamples ?? [], visibleIntentKeys);
  const unknowns: string[] = [];
  if (visibleDen === 0) unknowns.push('no_visible_exposures');
  if (allDelayedSamples.length === 0) unknowns.push('no_comparable_delayed_samples');
  else if (allDelayedSamples.length < MIN_COHORT) unknowns.push('insufficient_comparable_cohort');
  if (pendingObservationExposures > 0) unknowns.push('observation_window_pending');
  if (opportunityEval.status === 'unknown') unknowns.push('opportunity_labels_unprovided');

  const allZero = unauthorizedPresentations === 0 && repushedAfterRejection === 0 && focusHijacks === 0
    && crossDeviceDuplicateActiveExposures === 0;

  return {
    version: 1,
    asOf: new Date(now).toISOString(),
    window: {
      from: new Date(fromMs).toISOString(), through: new Date(now).toISOString(), lookbackDays,
      naturalResidueWindowDays: [1, 21], controlledPosttestWindowDays: [3, 14], minComparableSamples: MIN_COHORT,
    },
    denominators: {
      preparedOfferings: items.filter(i => i.preparedAt !== null).length,
      claimedLeases: claimedLeases.size,
      confirmedVisibleExposures: visibleDen,
      openedAfterVisible,
      usedAfterVisible,
      domainCompletedExposures,
      comparableDelayedIndependentSamples: allDelayedSamples.length,
      assistedExcludedSamples: totalAssistedExcluded,
      pendingObservationExposures,
      unknownOutcomeExposures,
    },
    rates: {
      usageRate: rateOf(usedAfterVisible, visibleDen),
      openRate: rateOf(openedAfterVisible, visibleDen),
      domainCompletionRate: rateOf(domainCompletedExposures, visibleDen),
      explicitDislikeRate: rateOf(rejectedVisible, visibleDen),
      wrongTimingRate: rateOf(laterVisible, visibleDen),
      restoreRate: rateOf(restoredVisible, visibleDen),
    },
    accounting: {
      missingBasis: { count: missingBasisItems.length, items: missingBasisItems },
      budgetBlocked: { count: budgetBlockedItems.length, items: budgetBlockedItems },
      qualityFailed: { count: qualityFailedItems.length, items: qualityFailedItems },
      preparedNotShown: { count: preparedNotShownItems.length, items: preparedNotShownItems },
      shownUnused: { count: shownUnusedItems.length, items: shownUnusedItems },
      excludedProxies: {
        openEventsNotCountedAsLearning: openEventCount,
        preparedArtifactsNotCountedAsLearning: items.filter(i => i.preparedAt !== null).length,
        dreamingWroteFactCountNotUsed: true,
      },
    },
    delayedIndependent: {
      verdict: summary.verdict,
      comparableSampleCount: allDelayedSamples.length,
      naturalResidueCount: allDelayedSamples.filter(s => s.lane === 'natural_residue').length,
      controlledPosttestCount: allDelayedSamples.filter(s => s.lane === 'controlled_posttest').length,
      assistedExcludedCount: totalAssistedExcluded,
      observedMeanDelta: summary.mean,
      interval: summary.interval,
      duplicateOutcomeCount: 0,
      proxyGuard: { openIsLearning: false, artifactCountIsLearning: false, wroteFactCountIsLearning: false },
    },
    opportunityEval,
    invariants: {
      unauthorizedPresentations,
      repushedAfterRejection,
      focusHijacks,
      crossDeviceDuplicateActiveExposures,
      duplicateLearningOutcomeCredits: 0,
      allZero,
    },
    unknowns,
    items,
  };
}

export function openSurfaceReconciliation(db: Db, defaults?: { readonly now?: () => number }) {
  const host = studioHost(db);
  const nowFn = defaults?.now ?? Date.now;
  return {
    read: (params?: URLSearchParams, extra?: Omit<ReconcileSurfaceOptions, 'lookbackDays'>) => {
      let lookbackDays = 30;
      const raw = params?.get('lookbackDays');
      if (raw !== null && raw !== undefined) {
        if (!/^[1-9]\d?$/.test(raw) || Number(raw) > 90) {
          throw new RequestError(400, '对账观察窗天数须为 1–90 的整数。');
        }
        lookbackDays = Number(raw);
      }
      return host.snapshot(tx => reconcileSurfaceOfferings(tx, { now: nowFn(), lookbackDays, ...extra }));
    },
  };
}
