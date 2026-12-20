import {
  commandId, factId, listTombstonedIds, readCommandsLog, readCurrentValueDerivations,
  readEdgeDirectory, readObjectCatalog, turnOnlyPurpose,
  type CommandHooks, type Db, type FactId, type Json, type LearnerId,
  type LiveFactRow, type ReadTransaction, type Revision,
} from '@mangekyo/kernel/host-api';
import {
  createPythonDeriverHost, longHorizonMpcMethod,
  type BanditActionKind, type BanditCandidateInput, type BanditObservationInput,
  type BanditTombstoneInput, type LongHorizonMpcInput, type LongHorizonMpcResult,
  type MpcBeliefState, type MpcConceptInput, type MpcEdgeInput, type MpcEdgeKind,
  type MpcGoalInput, type MpcRollingDayInput, type PythonDeriverHost, type TimeSlot,
} from '@mangekyo/python-deriver';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { claimType, parseRefusalClaim } from '@mangekyo/module-companion/views/claim';
import { parseSurfaceActivity, surfaceActivityType } from '@mangekyo/module-companion/views/surface-activity';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { campaignArcType } from '@mangekyo/module-plan/views/campaign-arc';
import {
  buildDriftAlignmentBrief, confirmAlignmentDecisionCommand, projectGreenLightPrep,
  projectZeroGuiltHorizon,
  type GreenLightPrepProjection, type RedLightDriftAlignmentBrief, type ZeroGuiltHorizonProjection,
} from '@mangekyo/module-plan/views/long-horizon-alignment';
import {
  emptyRollingLoadDay, isLateNightInstant, localRollingDay, projectRollingLoadSignal,
  type RollingLoadDay,
} from '@mangekyo/module-plan/views/rolling-load';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import {
  alignmentDecisionType, extractStrategicStateFromFacts, StrategicInputError,
} from '@mangekyo/module-plan/views/strategic-alignment';
import { triagePolicyType } from '@mangekyo/module-plan/views/triage-policy';
import { asRecord, DAY_MS, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { RequestError } from '../core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../core/identity.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';

const GOAL_FACT_TYPE = 'activity.studyGoal';
const OFFERING_FACT_TYPE = 'companion.offering';
const CAPTURE_SOURCE_TYPE = 'capture.source';
const TEXT_MATERIAL_TYPE = 'activity.textMaterial';
const MISCONCEPTION_TYPES = ['learner.misconception', 'learner.misconceptionPattern'] as const;
const TURN_ONLY_PREFIX = turnOnlyPurpose('');
const ACTION_KINDS: readonly BanditActionKind[] = [
  'micro_practice', 'counterexample_card', 'minefield_block',
  'targeted_lesson', 'deep_inquiry', 'wait',
];
const EDGE_KINDS = new Set<MpcEdgeKind>([
  'prereq_of', 'encompasses', 'confusable', 'related_to', 'targets_concept',
]);

export type LongHorizonPrivacyAudit = Readonly<{
  readonly excludedHeldCount: number;
  readonly excludedTombstonedCount: number;
  readonly excludedCuriosityCount: number;
  readonly excludedTurnOnlyCount: number;
  readonly excludedPurposeCount: number;
}>;

export type LongHorizonSandboxSnapshot = Readonly<{
  readonly asOf: string;
  readonly seed: number;
  readonly mpc: LongHorizonMpcResult;
  readonly horizon: ZeroGuiltHorizonProjection;
  readonly alignmentBrief: RedLightDriftAlignmentBrief | null;
  readonly greenLightPrep: GreenLightPrepProjection;
  readonly privacyAudit: LongHorizonPrivacyAudit;
}>;

export type EvaluateSandboxOptions = Readonly<{
  readonly now?: string;
  readonly timeZone?: string;
  readonly seed?: number;
  readonly horizonWeeks?: number;
  readonly examAddedOrTightened?: boolean;
}>;

export type ConfirmAlignmentInput = Readonly<{
  readonly briefId: string;
  readonly optionId: string;
  readonly confirmed: boolean;
  readonly actor?: 'learner' | 'companion';
  readonly requestId?: string;
  readonly now?: string;
  readonly driftSummary?: string;
  readonly consequencePreview?: string;
  readonly tombstoneKey?: string;
  readonly triageUpdate?: Readonly<{
    readonly scopeId: string;
    readonly tier: 'core' | 'focus' | 'capped' | 'parked';
    readonly label?: string;
    readonly capBoundary?: string;
    readonly revisitCondition?: string;
  }>;
  readonly goalUpdate?: Readonly<{
    readonly id: string;
    readonly expectedRev: number;
    readonly status: 'active' | 'paused' | 'completed' | 'exited';
  }>;
  readonly campaignUpdate?: Readonly<{
    readonly weeklyAvailableHours?: number;
    readonly weeksRemaining?: number;
    readonly phase?: string;
  }>;
}>;

export type ConfirmAlignmentResult = Readonly<{
  readonly briefId: string;
  readonly optionId: string;
  readonly committed: boolean;
  readonly proposedOnly: boolean;
  readonly wroteCount: number;
  readonly proposalIds: readonly string[];
}>;

export type LongHorizonSandboxOptions = Readonly<{
  readonly learner?: LearnerId;
  readonly pythonHost?: PythonDeriverHost;
  readonly hooks?: CommandHooks;
  readonly now?: () => string;
}>;

type PrivacyCounters = {
  excludedHeldCount: number;
  excludedTombstonedCount: number;
  excludedCuriosityCount: number;
  excludedTurnOnlyCount: number;
  excludedPurposeCount: number;
};

function isTurnOnlyRow(row: LiveFactRow): boolean {
  if (row.purpose.some(p => p === 'turn_only' || p.startsWith(TURN_ONLY_PREFIX))) return true;
  const d = asRecord(row.data);
  return d.turnOnly === true || d.retention === 'turn_only' || d.retention === 'ephemeral';
}

function allowFact(
  row: LiveFactRow,
  held: ReadonlySet<string>,
  tombstoned: ReadonlySet<string>,
  requireTeaching: boolean,
  counters: PrivacyCounters,
): boolean {
  if (held.has(row.id)) {
    counters.excludedHeldCount += 1;
    return false;
  }
  if (tombstoned.has(row.id)) {
    counters.excludedTombstonedCount += 1;
    return false;
  }
  if (isTurnOnlyRow(row)) {
    counters.excludedTurnOnlyCount += 1;
    return false;
  }
  if (isCuriosityIsolated({ type: row.type, purpose: row.purpose, value: row.data })) {
    counters.excludedCuriosityCount += 1;
    return false;
  }
  if (requireTeaching && !row.purpose.includes('teaching') && !row.purpose.includes('all')) {
    counters.excludedPurposeCount += 1;
    return false;
  }
  return true;
}

function finiteNum(value: unknown, fallback: number, lo: number, hi: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(lo, Math.min(hi, value));
}

function slotForLocalTime(localStamp: string | null, lateNight: boolean): TimeSlot {
  if (lateNight || !localStamp) return lateNight ? 'late_night' : 'evening';
  const hour = Number(localStamp.slice(11, 13));
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 18) return 'afternoon';
  return hour >= 18 && hour < 23 ? 'evening' : 'late_night';
}

function refIdOf(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  const obj = asRecord(value);
  const inner = asRecord(obj.sourceUse ?? obj.fact);
  return trimmedStr(inner.id) || trimmedStr(obj.id);
}

function actionKindFromString(raw: unknown): BanditActionKind | null {
  const s = trimmedStr(raw);
  return (ACTION_KINDS as readonly string[]).includes(s) ? (s as BanditActionKind) : null;
}

function extractCognitionBeliefs(
  rows: readonly unknown[],
  allowedConcepts: ReadonlySet<string>,
  held: ReadonlySet<string>,
  tombstoned: ReadonlySet<string>,
) {
  const map = new Map<string, Readonly<{
    readonly state: MpcBeliefState;
    readonly masteryProb: number | null;
    readonly stabilityDays: number | null;
    readonly retrievability: number | null;
  }>>();
  for (const row of rows) {
    const val = asRecord(asRecord(asRecord(row).value).value);
    const beliefs = Array.isArray(val.beliefs_v2) ? val.beliefs_v2 : [];
    for (const raw of beliefs) {
      const b = asRecord(raw);
      const kcId = trimmedStr(b.kc_id);
      if (!kcId || !allowedConcepts.has(kcId) || held.has(kcId) || tombstoned.has(kcId)) continue;
      if (map.has(kcId)) continue;
      const state: MpcBeliefState =
        b.state === 'observed' || b.state === 'prior_belief' ? b.state : 'unknown';
      const prob = typeof b.probability === 'number' && Number.isFinite(b.probability)
        ? Math.max(0, Math.min(1, b.probability)) : null;
      const stab = typeof b.stability_days === 'number' && Number.isFinite(b.stability_days) && b.stability_days > 0
        ? Math.min(3650, b.stability_days) : null;
      const ret = typeof b.r_now === 'number' && Number.isFinite(b.r_now)
        ? Math.max(0, Math.min(1, b.r_now)) : null;
      map.set(kcId, {
        state,
        masteryProb: state === 'unknown' ? null : prob,
        stabilityDays: stab,
        retrievability: ret,
      });
    }
  }
  return map;
}

function buildRollingFromAttempts(
  attempts: readonly LiveFactRow[],
  asOfIso: string,
  timeZone: string,
  declaredWeeklyHours: number | null,
) {
  const asOfMs = Date.parse(asOfIso);
  const byDay = new Map<string, {
    rolling: ReturnType<typeof emptyRollingLoadDay>;
    completed: number;
    slotCounts: Map<TimeSlot, number>;
  }>();
  let latestAttemptMs = Number.NEGATIVE_INFINITY;

  for (const row of attempts) {
    const d = asRecord(row.data);
    const ts = trimmedStr(d.submittedAt) || trimmedStr(d.occurredAt) || trimmedStr(d.createdAt);
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms) || ms > asOfMs) continue;
    if (ms > latestAttemptMs) latestAttemptMs = ms;
    if (asOfMs - ms > 30 * DAY_MS) continue;
    const local = localRollingDay(ts, timeZone);
    if (!local) continue;
    const dayKey = local.slice(0, 10);
    const late = isLateNightInstant(ts, timeZone);
    const slot = slotForLocalTime(local, late);
    const slotEntry = byDay.get(dayKey) ?? {
      rolling: emptyRollingLoadDay(dayKey),
      completed: 0,
      slotCounts: new Map<TimeSlot, number>(),
    };
    const rawDurMs = typeof d.effectiveDurationMs === 'number' ? d.effectiveDurationMs
      : typeof d.durationMs === 'number' ? d.durationMs : 0;
    const mins = rawDurMs > 0
      ? Math.max(1, Math.min(240, rawDurMs / 60_000))
      : finiteNum(d.activeMinutes, 18, 1, 240);
    const feedback = Array.isArray(d.feedback) ? d.feedback : [];
    const answers = asRecord(d.answers);
    const total = Math.max(feedback.length, Object.keys(answers).length, finiteNum(d.totalItems, 1, 0, 200));
    const skipped = Math.min(total, Math.floor(finiteNum(d.skippedItems, 0, 0, total)));
    const completed = Math.min(
      total,
      typeof d.completedItems === 'number'
        ? Math.floor(finiteNum(d.completedItems, total - skipped, 0, total))
        : Math.max(0, total - skipped),
    );
    const help = Math.floor(finiteNum(d.helpEvents, d.assisted === true ? 1 : 0, 0, 50));

    slotEntry.rolling.active = true;
    slotEntry.rolling.activeMinutes += mins;
    slotEntry.rolling.lateNight = slotEntry.rolling.lateNight || late;
    slotEntry.rolling.emptySession = slotEntry.rolling.emptySession || (total === 0 && mins <= 3);
    slotEntry.rolling.skippedItems += skipped;
    slotEntry.rolling.totalItems += total;
    slotEntry.rolling.helpEvents += help;
    slotEntry.completed += completed;
    slotEntry.slotCounts.set(slot, (slotEntry.slotCounts.get(slot) ?? 0) + 1);
    byDay.set(dayKey, slotEntry);
  }

  const inactiveDays = Number.isFinite(latestAttemptMs)
    ? Math.max(0, Math.floor((asOfMs - latestAttemptMs) / DAY_MS))
    : 0;
  const rollingDays: RollingLoadDay[] = [];
  const mpcDays: MpcRollingDayInput[] = [];
  for (const [dayKey, entry] of [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    rollingDays.push(entry.rolling);
    let bestSlot: TimeSlot = 'evening';
    let bestCount = -1;
    for (const [s, c] of entry.slotCounts) {
      if (c > bestCount) {
        bestCount = c;
        bestSlot = s;
      }
    }
    const totalItems = Math.min(10_000, Math.round(entry.rolling.totalItems));
    const completedItems = Math.min(totalItems, Math.round(entry.completed));
    const skippedItems = Math.min(totalItems, Math.round(entry.rolling.skippedItems));
    mpcDays.push({
      day: dayKey,
      active_minutes: Math.min(1440, Number(entry.rolling.activeMinutes.toFixed(2))),
      completed_items: completedItems,
      total_items: totalItems,
      skipped_items: skippedItems,
      help_events: Math.min(10_000, Math.round(entry.rolling.helpEvents)),
      late_night: entry.rolling.lateNight,
      empty_session: entry.rolling.emptySession,
      time_slot: bestSlot,
    });
  }

  const loadProj = projectRollingLoadSignal({
    now: asOfIso,
    timeZone,
    days: rollingDays,
    inactiveDays,
  });
  return {
    inactiveDays,
    compressed: loadProj.compressed,
    rollingLoadInput: {
      days: mpcDays.slice(-60),
      inactive_days: inactiveDays,
      declared_weekly_hours: declaredWeeklyHours,
      compressed: loadProj.compressed,
    },
  };
}

async function gatherSandboxInput(
  tx: ReadTransaction,
  asOfIso: string,
  timeZone: string,
  seed: number,
  horizonWeeks: number,
  examAddedOrTightened: boolean,
) {
  const asOfMs = Date.parse(asOfIso);
  const counters: PrivacyCounters = {
    excludedHeldCount: 0,
    excludedTombstonedCount: 0,
    excludedCuriosityCount: 0,
    excludedTurnOnlyCount: 0,
    excludedPurposeCount: 0,
  };
  const held = await listMemoryHolds(tx);

  const [
    rawAssets, rawAttempts, rawMisconceptions, rawOfferings,
    rawPlanRows, rawFeedbackRows, cognitionRows, liftRows, undoCommands,
  ] = await Promise.all([
    readObjectCatalog(tx, {
      types: [assetType, textbookPageType, CAPTURE_SOURCE_TYPE, TEXT_MATERIAL_TYPE],
      purpose: 'teaching', order: 'changed_desc', limit: 256, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [workbookAttemptType], purpose: 'teaching',
      order: 'created_desc', limit: 128, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [...MISCONCEPTION_TYPES], purpose: 'teaching',
      order: 'changed_desc', limit: 128, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [OFFERING_FACT_TYPE], purpose: 'teaching',
      order: 'changed_desc', limit: 64, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [GOAL_FACT_TYPE, campaignArcType, triagePolicyType, planRuleType, alignmentDecisionType],
      purpose: 'storage', order: 'changed_desc', limit: 64, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [surfaceActivityType, claimType],
      purpose: 'storage', order: 'created_desc', limit: 128,
    }),
    readCurrentValueDerivations<unknown>(tx, 'learner.cognition', 8).catch(() => []),
    readCurrentValueDerivations<unknown>(tx, 'learner.interventionLift', 32).catch(() => []),
    readCommandsLog(tx, {
      types: ['plan.undoStrategicAlignment', 'undo'], states: ['done'], limit: 32,
    }).catch(() => []),
  ]);

  const allCandidateIds = [
    ...rawAssets.map(r => r.id),
    ...rawAttempts.map(r => r.id),
    ...rawMisconceptions.map(r => r.id),
    ...rawOfferings.map(r => r.id),
    ...rawPlanRows.map(r => r.id),
    ...rawFeedbackRows.map(r => r.id),
  ];
  const tombstoned = await listTombstonedIds(tx, 'fact', allCandidateIds);

  const safeAssets = rawAssets.filter(r => allowFact(r, held, tombstoned, true, counters));
  const safeAttempts = rawAttempts.filter(r => {
    if (!allowFact(r, held, tombstoned, true, counters)) return false;
    const paperId = trimmedStr(asRecord(r.data).paperId);
    if (paperId && (held.has(paperId) || tombstoned.has(paperId))) {
      counters.excludedHeldCount += held.has(paperId) ? 1 : 0;
      counters.excludedTombstonedCount += tombstoned.has(paperId) ? 1 : 0;
      return false;
    }
    return true;
  });
  const safeMisconceptions = rawMisconceptions.filter(r => allowFact(r, held, tombstoned, true, counters));
  const safeOfferings = rawOfferings.filter(r => allowFact(r, held, tombstoned, true, counters));
  const safePlanRows = rawPlanRows.filter(r => allowFact(r, held, tombstoned, false, counters));
  const safeFeedbackRows = rawFeedbackRows.filter(r => allowFact(r, held, tombstoned, false, counters));

  const conceptRows = safeAssets.filter(
    r => r.type === assetType && asRecord(r.data).kind === 'concept',
  );
  const conceptIds = conceptRows.map(r => r.id);
  const conceptSet = new Set<string>(conceptIds);
  const conceptTitles = new Map<string, string>();
  const scopeLabels = new Map<string, string>();

  const rawEdges = conceptIds.length
    ? await readEdgeDirectory(tx, {
        anchors: conceptIds, direction: 'both', state: 'explicit', purpose: 'teaching', limit: 512,
      })
    : [];
  const edgeTombstoned = await listTombstonedIds(tx, 'fact', rawEdges.map(e => e.id));
  const mpcEdges: MpcEdgeInput[] = [];
  const prereqCountByConcept = new Map<string, number>();
  const variantCountByConcept = new Map<string, number>();

  for (const edge of rawEdges) {
    if (!allowFact(edge, held, edgeTombstoned, true, counters)) continue;
    const d = asRecord(edge.data);
    const body = asRecord(d.edge ?? d);
    const fromId = refIdOf(body.from_ref ?? body.from);
    const toId = refIdOf(body.to_ref ?? body.to);
    const kindRaw = trimmedStr(body.kind) as MpcEdgeKind;
    if (!fromId || !toId || held.has(fromId) || held.has(toId)
      || tombstoned.has(fromId) || tombstoned.has(toId)) continue;
    if (!EDGE_KINDS.has(kindRaw)) continue;
    if (kindRaw === 'targets_concept' && conceptSet.has(toId)) {
      variantCountByConcept.set(toId, (variantCountByConcept.get(toId) ?? 0) + 1);
    }
    if (!conceptSet.has(fromId) || !conceptSet.has(toId)) continue;
    const weight = finiteNum(body.weight ?? body.confidence, 0.8, 0.05, 1.0);
    mpcEdges.push({ from_id: fromId, to_id: toId, kind: kindRaw, weight });
    if (kindRaw === 'prereq_of') {
      prereqCountByConcept.set(toId, (prereqCountByConcept.get(toId) ?? 0) + 1);
    } else if (kindRaw === 'encompasses') {
      prereqCountByConcept.set(fromId, (prereqCountByConcept.get(fromId) ?? 0) + 1);
    }
  }

  const minefieldConcepts = new Set<string>();
  const unverifiedNotesByConcept = new Map<string, number>();
  for (const row of safeAssets) {
    const d = asRecord(row.data);
    const linked = Array.isArray(d.conceptIds)
      ? d.conceptIds.filter((c): c is string => typeof c === 'string' && conceptSet.has(c))
      : [];
    if (row.type === assetType && d.kind === 'question') {
      for (const cid of linked) {
        variantCountByConcept.set(cid, (variantCountByConcept.get(cid) ?? 0) + 1);
      }
    } else if (row.type === textbookPageType) {
      const blocks = Array.isArray(d.blocks) ? d.blocks : [];
      const hasMine = blocks.some(b => {
        const bk = trimmedStr(asRecord(b).kind);
        return bk === 'minefield' || bk === 'pitfall';
      });
      if (hasMine) for (const cid of linked) minefieldConcepts.add(cid);
    } else if (row.type === CAPTURE_SOURCE_TYPE || row.type === TEXT_MATERIAL_TYPE) {
      const unverified = d.external === true && d.verified !== true;
      if (unverified) {
        for (const cid of linked) {
          unverifiedNotesByConcept.set(cid, (unverifiedNotesByConcept.get(cid) ?? 0) + 1);
        }
      }
    }
  }

  const stubbornErrorsByConcept = new Map<string, number>();
  for (const row of safeMisconceptions) {
    const d = asRecord(row.data);
    const cid = trimmedStr(d.conceptId) || trimmedStr(d.kcId);
    if (!cid || !conceptSet.has(cid)) continue;
    const inc = Math.max(1, Math.floor(finiteNum(d.occurrenceCount ?? d.count, 1, 1, 100)));
    stubbornErrorsByConcept.set(cid, (stubbornErrorsByConcept.get(cid) ?? 0) + inc);
  }

  const strategicRows = safePlanRows.map(r => ({ id: r.id, type: r.type, data: asRecord(r.data) }));
  const strategic = extractStrategicStateFromFacts(strategicRows, []);
  const triageByScope = new Map(strategic.triagePolicy.entries.map(e => [e.scopeId, e.tier]));
  const decidedBriefIds = new Set<string>(strategic.dismissedInflectionIds);
  const beliefs = extractCognitionBeliefs(cognitionRows, conceptSet, held, tombstoned);

  const mpcConcepts: MpcConceptInput[] = [];
  for (const row of conceptRows) {
    const d = asRecord(row.data);
    const title = trimmedStr(d.title) || row.id;
    const scopeId = trimmedStr(d.scopeId) || trimmedStr(d.chapterId) || trimmedStr(d.subject) || row.id;
    conceptTitles.set(row.id, title);
    if (!scopeLabels.has(scopeId)) scopeLabels.set(scopeId, trimmedStr(d.scopeLabel) || title);
    const belief = beliefs.get(row.id);
    const state: MpcBeliefState = belief?.state ?? 'unknown';
    const prereqCount = prereqCountByConcept.get(row.id) ?? 0;
    const fireFactor = prereqCount >= 2 ? 0.7 : 1.0;
    const enterRaw = d.campaignEnterDays;
    const enterDays = typeof enterRaw === 'number' && Number.isInteger(enterRaw)
      && enterRaw >= 0 && enterRaw <= 90 ? enterRaw : null;
    mpcConcepts.push({
      concept_id: row.id,
      scope_id: scopeId,
      belief_state: state,
      mastery_prob: state === 'unknown' ? null : (belief?.masteryProb ?? null),
      stability_days: belief?.stabilityDays ?? null,
      retrievability: belief?.retrievability ?? null,
      exam_weight: finiteNum(d.examWeight, 1.0, 0.0, 10.0),
      est_first_study_hours: finiteNum(d.estFirstStudyHours, 2.0, 0.1, 40.0),
      fire_compression_factor: fireFactor,
      variant_count: variantCountByConcept.get(row.id) ?? 0,
      has_minefield_block: minefieldConcepts.has(row.id) || d.hasMinefieldBlock === true,
      unverified_external_notes: unverifiedNotesByConcept.get(row.id) ?? 0,
      stubborn_error_count: stubbornErrorsByConcept.get(row.id) ?? 0,
      triage_tier: triageByScope.get(scopeId) ?? 'core',
      campaign_enter_days: enterDays,
    });
  }

  const nearestExamDeadline = strategic.exams
    .map(e => e.date)
    .filter(d => Number.isFinite(Date.parse(d.length === 10 ? `${d}T23:59:59.000Z` : d)))
    .map(d => (d.length === 10 ? `${d}T23:59:59.000Z` : new Date(d).toISOString()))
    .filter(iso => Date.parse(iso) >= asOfMs)
    .sort()[0] ?? null;

  const goalTitles = new Map<string, string>();
  const mpcGoals: MpcGoalInput[] = [];
  for (const row of safePlanRows) {
    if (row.type !== GOAL_FACT_TYPE) continue;
    const d = asRecord(row.data);
    const textVal = trimmedStr(d.text);
    const status = trimmedStr(d.status) || 'active';
    if (!textVal || status !== 'active') continue;
    goalTitles.set(row.id, textVal);
    mpcGoals.push({
      goal_id: row.id,
      title: textVal,
      deadline_at: nearestExamDeadline,
      target_mastery: 0.80,
      concept_ids: conceptIds.slice(0, 128),
      priority_weight: 1.0,
      ...(examAddedOrTightened ? { exam_added_or_tightened: true } : {}),
    });
  }

  const declaredHours = safePlanRows.some(r => r.type === campaignArcType)
    ? finiteNum(strategic.weeklyAvailableHours, 10, 0.5, 80)
    : null;
  const rolling = buildRollingFromAttempts(safeAttempts, asOfIso, timeZone, declaredHours);

  const offeringsById = new Map<string, { targetId: string; intentKey: string; actionKind: BanditActionKind }>();
  for (const off of safeOfferings) {
    const d = asRecord(off.data);
    const targetId = trimmedStr(d.target);
    if (!targetId || held.has(targetId) || tombstoned.has(targetId)) continue;
    const intentKey = trimmedStr(d.intentKey) || trimmedStr(d.intent) || off.id;
    const rawKind = actionKindFromString(d.actionKind);
    const actionKind: BanditActionKind = rawKind ?? 'micro_practice';
    offeringsById.set(off.id, { targetId, intentKey, actionKind });
  }

  const refusalIntentByTarget = new Map<string, string>();
  for (const row of safeFeedbackRows) {
    if (row.type !== claimType || asRecord(row.data).category !== 'refusal') continue;
    const parsed = parseRefusalClaim(row.data, asOfMs);
    if (!parsed.active || !parsed.intentKey) continue;
    for (const tid of parsed.targetIds) {
      if (!refusalIntentByTarget.has(tid)) refusalIntentByTarget.set(tid, parsed.intentKey);
    }
  }
  const conceptScopeById = new Map(mpcConcepts.map(c => [c.concept_id, c.scope_id]));
  const resolveIntentKey = (tid: string, explicit?: string): string => {
    if (explicit) return explicit;
    const off = [...offeringsById.values()].find(o => o.targetId === tid);
    if (off) return off.intentKey;
    return refusalIntentByTarget.get(tid) ?? `practice:${conceptScopeById.get(tid) ?? tid}`;
  };

  const banditObservations: BanditObservationInput[] = [];
  const tombstones: BanditTombstoneInput[] = [];

  for (const liftRow of liftRows) {
    const val = asRecord(asRecord(asRecord(liftRow).value).value);
    const summary = asRecord(val.summary ?? val);
    const deltaRaw = typeof summary.meanLift === 'number' ? summary.meanLift
      : typeof summary.pairedMean === 'number' ? summary.pairedMean : null;
    if (deltaRaw === null || !Number.isFinite(deltaRaw)) continue;
    const targetId = trimmedStr(val.targetId) || trimmedStr(val.playbookId) || 'global';
    if (held.has(targetId) || tombstoned.has(targetId)) continue;
    const actionKind = actionKindFromString(val.actionKind) ?? 'micro_practice';
    const intentKey = trimmedStr(val.strategyId) || trimmedStr(val.intentKey) || 'lift-playbook';
    const contextBucket = trimmedStr(val.contextBucket) || 'default';
    banditObservations.push({
      action_kind: actionKind,
      target_id: targetId,
      intent_key: intentKey,
      context_bucket: contextBucket,
      lift_delta: Math.max(-1, Math.min(1, deltaRaw)),
      feedback: 'neutral',
      cost_minutes: 10,
      age_days: 7,
    });
  }

  for (const row of safeFeedbackRows) {
    if (row.type === claimType) {
      const d = asRecord(row.data);
      if (d.category !== 'refusal') continue;
      const parsed = parseRefusalClaim(row.data, asOfMs);
      if (!parsed.active) continue;
      const targets = parsed.targetIds.length ? parsed.targetIds : [parsed.goal || row.id];
      for (const tid of targets) {
        if (held.has(tid) || tombstoned.has(tid)) continue;
        const ik = parsed.intentKey || 'refusal';
        tombstones.push({
          tombstone_key: `refusal:${tid}:${ik}`,
          action_kind: '*',
          target_id: tid,
          intent_key: ik,
          reason: 'refusal',
        });
        banditObservations.push({
          action_kind: 'micro_practice',
          target_id: tid,
          intent_key: ik,
          context_bucket: 'default',
          lift_delta: null,
          feedback: 'dismiss',
          cost_minutes: 5,
          age_days: 1,
        });
      }
      continue;
    }
    if (row.type === surfaceActivityType) {
      let act: ReturnType<typeof parseSurfaceActivity>;
      try {
        act = parseSurfaceActivity(row.data);
      } catch {
        continue;
      }
      const ageDays = Math.max(0, Math.min(3650, (asOfMs - act.at) / DAY_MS));
      if (act.action === 'undo') {
        const meta = offeringsById.get(act.directiveId);
        const tid = meta?.targetId ?? act.directiveId;
        if (held.has(tid) || tombstoned.has(tid)) continue;
        const ik = resolveIntentKey(tid, meta?.intentKey);
        tombstones.push({
          tombstone_key: `undo:${tid}:${ik}`,
          action_kind: '*',
          target_id: tid,
          intent_key: ik,
          reason: 'undo',
        });
        banditObservations.push({
          action_kind: meta?.actionKind ?? 'micro_practice',
          target_id: tid,
          intent_key: ik,
          context_bucket: 'default',
          lift_delta: null,
          feedback: 'undo',
          cost_minutes: 5,
          age_days: ageDays,
        });
        continue;
      }
      if (!('id' in act)) continue;
      const meta = offeringsById.get(act.id);
      const targetId = meta?.targetId ?? act.id;
      if (held.has(targetId) || tombstoned.has(targetId)) continue;
      const intentKey = meta?.intentKey ?? 'surface-offering';
      const actionKind = meta?.actionKind ?? 'micro_practice';
      if (act.action === 'reject' || act.action === 'later' || act.action === 'hide') {
        tombstones.push({
          tombstone_key: `dismiss:${targetId}:${intentKey}`,
          action_kind: '*',
          target_id: targetId,
          intent_key: intentKey,
          reason: 'dismiss',
        });
        banditObservations.push({
          action_kind: actionKind,
          target_id: targetId,
          intent_key: intentKey,
          context_bucket: 'default',
          lift_delta: null,
          feedback: 'dismiss',
          cost_minutes: 5,
          age_days: ageDays,
        });
      } else if (act.action === 'use' || act.action === 'open') {
        banditObservations.push({
          action_kind: actionKind,
          target_id: targetId,
          intent_key: intentKey,
          context_bucket: 'default',
          lift_delta: null,
          feedback: 'accept',
          cost_minutes: 8,
          age_days: ageDays,
        });
      }
    }
  }

  for (const row of safePlanRows) {
    if (row.type !== alignmentDecisionType) continue;
    const d = asRecord(row.data);
    if (trimmedStr(d.decision) === 'dismiss' && trimmedStr(d.tombstoneKey)) {
      const tk = trimmedStr(d.tombstoneKey);
      const parts = tk.split(':');
      const targetId = parts[1] || trimmedStr(d.briefId) || row.id;
      const intentKey = parts[2] || 'alignment';
      tombstones.push({
        tombstone_key: tk,
        action_kind: '*',
        target_id: targetId,
        intent_key: intentKey,
        reason: 'dismiss',
      });
    }
  }

  for (const cmd of undoCommands) {
    const inp = asRecord(asRecord(cmd.input).input ?? cmd.input);
    const rawTarget = trimmedStr(inp.id) || trimmedStr(inp.targetId);
    const meta = rawTarget ? offeringsById.get(rawTarget) : undefined;
    const targetId = meta?.targetId ?? rawTarget;
    if (!targetId || held.has(targetId) || tombstoned.has(targetId)) continue;
    const ik = resolveIntentKey(targetId, meta?.intentKey);
    tombstones.push({
      tombstone_key: `undo:${targetId}:${ik}`,
      action_kind: '*',
      target_id: targetId,
      intent_key: ik,
      reason: 'undo',
    });
    banditObservations.push({
      action_kind: meta?.actionKind ?? 'micro_practice',
      target_id: targetId,
      intent_key: ik,
      context_bucket: 'default',
      lift_delta: null,
      feedback: 'undo',
      cost_minutes: 5,
      age_days: 1,
    });
  }

  const banditCandidates: BanditCandidateInput[] = [];
  const activeConcepts = mpcConcepts.filter(c => c.triage_tier !== 'parked' && c.triage_tier !== 'capped');
  for (const concept of activeConcepts.slice(0, 5)) {
    const cid = concept.concept_id;
    const ctxBucket = rolling.inactiveDays >= 4 ? 'reentry:gap' : 'default';
    const intentKey = resolveIntentKey(cid);
    const kinds: readonly BanditActionKind[] = [
      'micro_practice', 'counterexample_card', 'minefield_block', 'targeted_lesson',
    ];
    for (const kind of kinds) {
      if (banditCandidates.length >= 30) break;
      banditCandidates.push({
        candidate_id: `${kind}:${cid}`,
        action_kind: kind,
        target_id: cid,
        intent_key: intentKey,
        context_bucket: ctxBucket,
        cost_minutes: kind === 'targeted_lesson' ? 18 : 8,
        intrusion_cost: kind === 'targeted_lesson' ? 0.35 : 0.15,
      });
    }
  }
  if (activeConcepts[0]) {
    banditCandidates.push({
      candidate_id: `wait:${activeConcepts[0].concept_id}`,
      action_kind: 'wait',
      target_id: activeConcepts[0].concept_id,
      intent_key: `wait:${activeConcepts[0].scope_id}`,
      context_bucket: 'default',
      cost_minutes: 0,
      intrusion_cost: 0,
    });
  }

  const mpcInput: LongHorizonMpcInput = {
    as_of: asOfIso,
    seed,
    horizon_weeks: horizonWeeks,
    rolling_load: rolling.rollingLoadInput,
    goals: mpcGoals.slice(0, 16),
    concepts: mpcConcepts.slice(0, 256),
    edges: mpcEdges.slice(0, 1024),
    bandit_candidates: banditCandidates.slice(0, 32),
    bandit_observations: banditObservations.slice(0, 256),
    tombstones: tombstones.slice(0, 256),
  };

  const allSolid = activeConcepts.length > 0 && activeConcepts.every(
    c => c.belief_state === 'observed' && (c.mastery_prob ?? 0) >= 0.88,
  );

  return {
    mpcInput,
    inactiveDays: rolling.inactiveDays,
    compressed: rolling.compressed,
    triagePolicy: strategic.triagePolicy,
    conceptTitles,
    goalTitles,
    scopeLabels,
    decidedBriefIds,
    earlyMasteryCompleted: allSolid,
    privacyAudit: { ...counters },
  };
}

export function openLongHorizonSandbox(db: Db, options: LongHorizonSandboxOptions = {}) {
  const learner = options.learner ?? studioLearner;
  const hooks = options.hooks ?? createStudioCommandHooks();
  const nowFn = options.now ?? (() => new Date().toISOString());
  const singletonId = (type: string) => stableId('strategic-singleton', learner, type);

  async function evaluate(evalOptions: EvaluateSandboxOptions = {}): Promise<LongHorizonSandboxSnapshot> {
    const asOfIso = evalOptions.now ?? nowFn();
    const timeZone = evalOptions.timeZone ?? 'Asia/Shanghai';
    const seed = Math.max(0, Math.floor(evalOptions.seed ?? 42));
    const horizonWeeks = Math.max(1, Math.min(12, Math.floor(evalOptions.horizonWeeks ?? 4)));
    const gathered = await db.snapshot({ learner }, tx =>
      gatherSandboxInput(
        tx, asOfIso, timeZone, seed, horizonWeeks, evalOptions.examAddedOrTightened === true,
      ),
    );

    const localPython = options.pythonHost ? null : createPythonDeriverHost({ maxWorkers: 1 });
    const python = options.pythonHost ?? localPython!;
    let derived: Awaited<ReturnType<PythonDeriverHost['derive']>>;
    try {
      derived = await python.derive(longHorizonMpcMethod, gathered.mpcInput);
    } finally {
      if (localPython) await localPython.close();
    }
    if (derived.kind !== 'ok' || derived.outcome.kind !== 'value') {
      throw new RequestError(
        502,
        derived.kind === 'failed' ? derived.reason : '远期沙盘推演未返回有效结果。',
        'mpc_deriver_failed',
      );
    }
    const mpc = derived.outcome.value as LongHorizonMpcResult;
    const horizon = projectZeroGuiltHorizon({
      asOf: asOfIso,
      inactiveDays: gathered.inactiveDays,
      compressed: gathered.compressed,
      triagePolicy: gathered.triagePolicy,
      riskRanking: mpc.risk_ranking,
      banditArms: mpc.bandit.arms,
      conceptTitles: gathered.conceptTitles,
      earlyMasteryCompleted: gathered.earlyMasteryCompleted,
    });
    const alignmentBrief = buildDriftAlignmentBrief({
      asOf: asOfIso,
      inactiveDays: gathered.inactiveDays,
      capacity: mpc.capacity,
      trajectories: mpc.trajectories,
      goalTitles: gathered.goalTitles,
      scopeLabels: gathered.scopeLabels,
      decidedBriefIds: gathered.decidedBriefIds,
    });
    const greenLightPrep = projectGreenLightPrep(mpc.prep_radar);

    return {
      asOf: asOfIso,
      seed,
      mpc,
      horizon,
      alignmentBrief,
      greenLightPrep,
      privacyAudit: gathered.privacyAudit,
    };
  }

  async function confirmAlignment(input: ConfirmAlignmentInput): Promise<ConfirmAlignmentResult> {
    if (input.confirmed !== true) {
      throw new RequestError(
        400,
        '红灯战略偏航对齐必须经学习者显式确认后才能落盘。',
        'confirmation_required',
      );
    }
    const briefId = trimmedStr(input.briefId);
    const optionId = trimmedStr(input.optionId);
    if (!briefId || !optionId) {
      throw new RequestError(400, '缺少偏航对齐简报或选项标识。', 'invalid_field');
    }
    const actor = input.actor ?? 'learner';
    const now = input.now ?? nowFn();
    const decisionId = factId(stableId('decision', learner, briefId));
    const cmdId = commandId(stableId(
      confirmAlignmentDecisionCommand,
      input.requestId ?? `${briefId}:${optionId}:${actor}:${now}`,
    ));
    const planModule = await studioModule('plan');
    const host = studioHost(db, { learner, actor });

    const commandInput: Record<string, Json> = {
      id: decisionId,
      briefId,
      optionId,
      confirmed: true,
      now,
      ...(input.driftSummary ? { driftSummary: input.driftSummary } : {}),
      ...(input.consequencePreview ? { consequencePreview: input.consequencePreview } : {}),
      ...(input.tombstoneKey ? { tombstoneKey: input.tombstoneKey } : {}),
      ...(input.triageUpdate ? {
        triageUpdate: {
          id: singletonId(triagePolicyType),
          scopeId: input.triageUpdate.scopeId,
          tier: input.triageUpdate.tier,
          ...(input.triageUpdate.label ? { label: input.triageUpdate.label } : {}),
          ...(input.triageUpdate.capBoundary ? { capBoundary: input.triageUpdate.capBoundary } : {}),
          ...(input.triageUpdate.revisitCondition
            ? { revisitCondition: input.triageUpdate.revisitCondition } : {}),
        },
      } : {}),
      ...(input.goalUpdate ? {
        goalUpdate: {
          id: input.goalUpdate.id,
          expectedRev: input.goalUpdate.expectedRev,
          status: input.goalUpdate.status,
        },
      } : {}),
      ...(input.campaignUpdate ? {
        campaignUpdate: {
          id: singletonId(campaignArcType),
          ...(input.campaignUpdate.weeklyAvailableHours !== undefined
            ? { weeklyAvailableHours: input.campaignUpdate.weeklyAvailableHours } : {}),
          ...(input.campaignUpdate.weeksRemaining !== undefined
            ? { weeksRemaining: input.campaignUpdate.weeksRemaining } : {}),
          ...(input.campaignUpdate.phase ? { phase: input.campaignUpdate.phase } : {}),
        },
      } : {}),
    };

    try {
      const receipt = await host.lockedTx(tx =>
        host.boundHandler([planModule], hooks, tx)({
          id: cmdId,
          actor,
          type: confirmAlignmentDecisionCommand,
          purpose: 'storage',
          input: commandInput,
        }),
      );
      const proposalIds = receipt.proposals.map(p => String(p));
      return {
        briefId,
        optionId,
        committed: receipt.wrote.length > 0,
        proposedOnly: receipt.wrote.length === 0 && proposalIds.length > 0,
        wroteCount: receipt.wrote.length,
        proposalIds,
      };
    } catch (error) {
      if (error instanceof StrategicInputError) throw new RequestError(400, error.message);
      throw error;
    }
  }

  function readQuery(params?: URLSearchParams) {
    const rawSeed = params?.get('seed')?.trim();
    const rawWeeks = params?.get('horizonWeeks')?.trim();
    const timeZone = params?.get('timeZone') ?? undefined;
    const parsedSeed = rawSeed ? Number(rawSeed) : Number.NaN;
    const parsedWeeks = rawWeeks ? Number(rawWeeks) : Number.NaN;
    const seed = Number.isSafeInteger(parsedSeed) && parsedSeed >= 0 ? parsedSeed : undefined;
    const horizonWeeks = Number.isSafeInteger(parsedWeeks) && parsedWeeks >= 1 && parsedWeeks <= 12
      ? parsedWeeks : undefined;
    return evaluate({
      ...(timeZone ? { timeZone } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(horizonWeeks !== undefined ? { horizonWeeks } : {}),
    });
  }

  return { evaluate, readQuery, confirmAlignment };
}

export type LongHorizonSandboxService = ReturnType<typeof openLongHorizonSandbox>;
