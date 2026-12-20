import {
  listTombstonedIds, manifestFactInputs, parseManifest,
  readCommandsLog, readCurrentValueDerivations, readEdgeDirectory, readObjectCatalog,
  type LiveFactRow, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  type BanditActionKind, type BanditCandidateInput, type BanditObservationInput,
  type BanditTombstoneInput, type LongHorizonMpcInput, type MpcBeliefState,
  type MpcConceptInput, type MpcEdgeInput, type MpcEdgeKind, type MpcGoalInput,
  type MpcRollingDayInput, type TimeSlot,
} from '@mangekyo/python-deriver';
import { workbookAttemptType } from '@mangekyo/module-activity/views/workbook-values';
import { claimType, parseRefusalClaim } from '@mangekyo/module-companion/views/claim';
import { collectSupersededClaimIds } from '@mangekyo/module-companion/views/memory-claims';
import { parseSurfaceActivity, surfaceActivityType } from '@mangekyo/module-companion/views/surface-activity';
import { assetType, textbookPageType } from '@mangekyo/module-content/views/asset-contract';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { campaignArcType } from '@mangekyo/module-plan/views/campaign-arc';
import {
  emptyRollingLoadDay, isLateNightInstant, localRollingDay, projectRollingLoadSignal,
  type RollingLoadDay,
} from '@mangekyo/module-plan/views/rolling-load';
import { planRuleType } from '@mangekyo/module-plan/views/rules';
import {
  alignmentDecisionType, extractStrategicStateFromFacts,
} from '@mangekyo/module-plan/views/strategic-alignment';
import { triagePolicyType, type TriagePolicy } from '@mangekyo/module-plan/views/triage-policy';
import { asRecord, DAY_MS, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { ulidExact } from '../core/identity.ts';
import { listMemoryHolds } from '../core/memory-holds.ts';
import {
  actionKindFromString, allowFact, batchLoadLiveFacts, batchLoadRetractedIds,
  CAPTURE_SOURCE_TYPE, derivationValueTimestampMs, emptyPrivacyAudit, extractBriefGoalId,
  extractFeedbackAndPlanTargetIds, extractUndoCommandMeta, extractUndoCommandTargets,
  extractUpstreamIds, isInactiveFactData, isRevokedOfferingData, isRowAfterAsOf, isTurnOnlyRow,
  isUndoCommandAfterAsOf, OFFERING_FACT_TYPE, parseAlignmentTombstoneParts,
  parseTimestampMs, refIdOf, TEXT_MATERIAL_TYPE, verifyDerivations,
  type LongHorizonPrivacyAudit, type PrivacyCounters,
} from './long-horizon-privacy.ts';

export type { LongHorizonPrivacyAudit };

const GOAL_FACT_TYPE = 'activity.studyGoal';
const MISCONCEPTION_TYPES = ['learner.misconception', 'learner.misconceptionPattern'] as const;
const UNDO_COMMAND_TYPES = ['plan.undoStrategicAlignment', 'kernel.undoCommand', 'undo'] as const;

const ASSETS_LIMIT = 256;
const ATTEMPTS_LIMIT = 128;
const MISCONCEPTIONS_LIMIT = 128;
const OFFERINGS_LIMIT = 64;
const PLAN_LIMIT = 64;
const FEEDBACK_LIMIT = 128;
const COGNITION_LIMIT = 8;
const LIFT_LIMIT = 32;
const UNDO_LIMIT = 32;
const EDGES_LIMIT = 512;
const MAX_EXTERNAL_HOPS = 5;

const EDGE_KINDS = new Set<MpcEdgeKind>([
  'prereq_of', 'encompasses', 'confusable', 'related_to', 'targets_concept',
]);
const SAFETY_TRUNCATION_REASONS = new Set([
  'feedback_rows_truncated', 'undo_commands_truncated', 'plan_rows_truncated', 'tombstones_truncated',
]);

export type FactGuardWitness = Readonly<{
  readonly rev: Revision | null;
  readonly accessEpoch: Tick | null;
}>;

export type GatheredSandboxResult =
  | Readonly<{
      readonly carePaused: true;
      readonly privacyAudit: LongHorizonPrivacyAudit;
    }>
  | Readonly<{
      readonly carePaused: false;
      readonly mpcInput: LongHorizonMpcInput;
      readonly inactiveDays: number;
      readonly compressed: boolean;
      readonly triagePolicy: TriagePolicy;
      readonly conceptTitles: ReadonlyMap<string, string>;
      readonly goalTitles: ReadonlyMap<string, string>;
      readonly scopeLabels: ReadonlyMap<string, string>;
      readonly decidedBriefIds: ReadonlySet<string>;
      readonly earlyMasteryCompleted: boolean;
      readonly privacyAudit: LongHorizonPrivacyAudit;
      readonly truncated: boolean;
      readonly truncationReasons: readonly string[];
      readonly safetyTruncated: boolean;
      readonly unscopedRefusalBlocked: boolean;
      readonly factWitnesses: ReadonlyMap<string, FactGuardWitness>;
    }>;

type BeliefSummary = Readonly<{
  readonly state: MpcBeliefState;
  readonly masteryProb: number | null;
  readonly stabilityDays: number | null;
  readonly retrievability: number | null;
}>;

function takeBounded<T>(
  rows: readonly T[],
  limit: number,
  reason: string,
  reasons: string[],
): readonly T[] {
  if (rows.length > limit) {
    reasons.push(reason);
    return rows.slice(0, limit);
  }
  return rows;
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

function extractCognitionBeliefs(
  rows: readonly unknown[],
  allowedConcepts: ReadonlySet<string>,
  held: ReadonlySet<string>,
  tombstoned: ReadonlySet<string>,
  taintedIds: ReadonlySet<string>,
) {
  const map = new Map<string, BeliefSummary>();
  for (const row of rows) {
    const val = asRecord(asRecord(asRecord(row).value).value);
    const beliefs = Array.isArray(val.beliefs_v2) ? val.beliefs_v2 : [];
    for (const raw of beliefs) {
      const b = asRecord(raw);
      const kcId = trimmedStr(b.kc_id);
      if (!kcId || !allowedConcepts.has(kcId) || held.has(kcId)
        || tombstoned.has(kcId) || taintedIds.has(kcId)) continue;
      if (map.has(kcId)) continue;
      const prob = typeof b.probability === 'number' && Number.isFinite(b.probability)
        ? Math.max(0, Math.min(1, b.probability)) : null;
      const rawState: MpcBeliefState =
        b.state === 'observed' || b.state === 'prior_belief' ? b.state : 'unknown';
      const state: MpcBeliefState = rawState !== 'unknown' && prob === null ? 'unknown' : rawState;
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
    const maxCompleted = Math.max(0, total - skipped);
    const completed = Math.min(
      maxCompleted,
      typeof d.completedItems === 'number'
        ? Math.floor(finiteNum(d.completedItems, maxCompleted, 0, maxCompleted))
        : maxCompleted,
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
    const skippedItems = Math.min(totalItems, Math.round(entry.rolling.skippedItems));
    const completedItems = Math.min(totalItems - skippedItems, Math.round(entry.completed));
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

function compareTicksAsc(a: Tick, b: Tick): number {
  const diff = BigInt(a) - BigInt(b);
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
}

export async function gatherSandboxInput(
  tx: ReadTransaction,
  asOfIso: string,
  timeZone: string,
  seed: number,
  horizonWeeks: number,
  examAddedOrTightened: boolean,
): Promise<GatheredSandboxResult> {
  const asOfMs = Date.parse(asOfIso);
  const carePause = await readCarePauseStatus(tx, asOfMs);
  if (carePause.active) {
    return { carePaused: true, privacyAudit: emptyPrivacyAudit() };
  }

  const counters: PrivacyCounters = {
    excludedHeldCount: 0,
    excludedTombstonedCount: 0,
    excludedCuriosityCount: 0,
    excludedTurnOnlyCount: 0,
    excludedPurposeCount: 0,
  };
  const truncationReasons: string[] = [];
  const held = await listMemoryHolds(tx);

  const [
    rawAssetsAll, rawAttemptsAll, rawMisconceptionsAll, rawOfferingsAll,
    rawPlanRowsAll, rawFeedbackRowsAll, cognitionRowsAll, liftRowsAll, undoCommandsAll,
  ] = await Promise.all([
    readObjectCatalog(tx, {
      types: [assetType, textbookPageType, CAPTURE_SOURCE_TYPE, TEXT_MATERIAL_TYPE],
      purpose: 'teaching', order: 'changed_desc', limit: ASSETS_LIMIT + 1, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [workbookAttemptType], purpose: 'teaching',
      order: 'created_desc', limit: ATTEMPTS_LIMIT + 1, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [...MISCONCEPTION_TYPES], purpose: 'teaching',
      order: 'changed_desc', limit: MISCONCEPTIONS_LIMIT + 1, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [OFFERING_FACT_TYPE], purpose: 'teaching',
      order: 'changed_desc', limit: OFFERINGS_LIMIT + 1, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [GOAL_FACT_TYPE, campaignArcType, triagePolicyType, planRuleType, alignmentDecisionType],
      purpose: 'storage', order: 'changed_desc', limit: PLAN_LIMIT + 1, excludeHeld: true,
    }),
    readObjectCatalog(tx, {
      types: [surfaceActivityType, claimType],
      purpose: 'storage', order: 'created_desc', limit: FEEDBACK_LIMIT + 1,
    }),
    readCurrentValueDerivations<unknown>(tx, 'learner.cognition', COGNITION_LIMIT + 1),
    readCurrentValueDerivations<unknown>(tx, 'learner.interventionLift', LIFT_LIMIT + 1),
    readCommandsLog(tx, {
      types: [...UNDO_COMMAND_TYPES], states: ['done'], limit: UNDO_LIMIT + 1,
    }),
  ]);

  const rawAssets = takeBounded(rawAssetsAll, ASSETS_LIMIT, 'assets_truncated', truncationReasons);
  const rawAttempts = takeBounded(rawAttemptsAll, ATTEMPTS_LIMIT, 'attempts_truncated', truncationReasons);
  const rawMisconceptions = takeBounded(
    rawMisconceptionsAll, MISCONCEPTIONS_LIMIT, 'misconceptions_truncated', truncationReasons,
  );
  const rawOfferings = takeBounded(rawOfferingsAll, OFFERINGS_LIMIT, 'offerings_truncated', truncationReasons);
  const rawPlanRows = takeBounded(rawPlanRowsAll, PLAN_LIMIT, 'plan_rows_truncated', truncationReasons);
  const rawFeedbackRows = takeBounded(
    rawFeedbackRowsAll, FEEDBACK_LIMIT, 'feedback_rows_truncated', truncationReasons,
  );
  const cognitionRows = takeBounded(cognitionRowsAll, COGNITION_LIMIT, 'cognition_truncated', truncationReasons);
  const liftRows = takeBounded(liftRowsAll, LIFT_LIMIT, 'lift_truncated', truncationReasons);
  const undoCommands = takeBounded(undoCommandsAll, UNDO_LIMIT, 'undo_commands_truncated', truncationReasons);

  const undoneOrigIds = [...new Set(undoCommands.flatMap(cmd => {
    const env = asRecord(cmd.input);
    const inp = asRecord(env.input ?? cmd.input);
    const out = asRecord(asRecord(cmd.receipt).output);
    const id = trimmedStr(inp.commandId) || trimmedStr(out.undoneCommandId);
    return id && ulidExact.test(id) ? [id] : [];
  }))];
  const undoneOriginals = new Map<string, { readonly input: unknown }>();
  if (undoneOrigIds.length) {
    for (const orig of await readCommandsLog(tx, { ids: undoneOrigIds })) {
      undoneOriginals.set(orig.id, { input: orig.input });
    }
  }

  const primaryTeachingRows: readonly LiveFactRow[] = [
    ...rawAssets, ...rawAttempts, ...rawMisconceptions, ...rawOfferings,
  ];
  const loadedById = new Map<string, LiveFactRow>();
  for (const row of [...primaryTeachingRows, ...rawPlanRows, ...rawFeedbackRows]) {
    loadedById.set(row.id, row);
  }

  const upstreamById = new Map<string, readonly string[]>();
  const allIdsToVerify = new Set<string>(loadedById.keys());
  const teachingExternalRefIds = new Set<string>();
  const feedbackCheckIds = new Set<string>();
  for (const row of primaryTeachingRows) {
    const deps = extractUpstreamIds(row);
    upstreamById.set(row.id, deps);
    for (const dep of deps) {
      allIdsToVerify.add(dep);
      if (!loadedById.has(dep)) teachingExternalRefIds.add(dep);
    }
  }
  for (const id of extractFeedbackAndPlanTargetIds(
    rawPlanRows, rawFeedbackRows, undoCommands, undoneOriginals, asOfMs,
  )) {
    allIdsToVerify.add(id);
    if (!loadedById.has(id)) feedbackCheckIds.add(id);
  }

  // Collect derivation witness fact IDs & lift target IDs before unified tombstone/live checks.
  for (const deriv of [...cognitionRows, ...liftRows]) {
    try {
      const manifest = parseManifest(deriv.manifest);
      const inputs = await manifestFactInputs(tx, manifest.inputs);
      for (const fi of inputs) {
        allIdsToVerify.add(fi.id);
        if (!loadedById.has(fi.id)) teachingExternalRefIds.add(fi.id);
      }
    } catch {
      // Malformed manifests are dropped during verifyDerivations.
    }
  }
  for (const liftRow of liftRows) {
    const val = asRecord(asRecord(liftRow.value).value);
    for (const rawId of [val.targetId, val.playbookId, val.conceptId, liftRow.slot_key]) {
      const s = trimmedStr(rawId);
      if (s && ulidExact.test(s)) {
        allIdsToVerify.add(s);
        if (!loadedById.has(s)) teachingExternalRefIds.add(s);
      }
    }
  }

  const verifiedIds = new Set<string>(allIdsToVerify);
  const seenExternal = new Set<string>(loadedById.keys());
  const externalTeachingRows = new Map<string, LiveFactRow>();

  const [tombstonedInit, retractedInit, feedbackExternal] = await Promise.all([
    listTombstonedIds(tx, 'fact', [...verifiedIds]),
    batchLoadRetractedIds(tx, [...verifiedIds]),
    batchLoadLiveFacts(tx, [...feedbackCheckIds].filter(id => !teachingExternalRefIds.has(id))),
  ]);
  const tombstoned = new Set<string>(tombstonedInit);
  const retractedIds = new Set<string>(retractedInit);

  let frontier = new Set<string>([...teachingExternalRefIds].filter(id => !seenExternal.has(id)));
  for (let hop = 0; hop < MAX_EXTERNAL_HOPS && frontier.size > 0; hop += 1) {
    const batchIds = [...frontier];
    for (const id of batchIds) seenExternal.add(id);
    const unverifiedBatch = batchIds.filter(id => !verifiedIds.has(id));
    for (const id of unverifiedBatch) verifiedIds.add(id);

    const [extRows, hopTomb, hopRet] = await Promise.all([
      batchLoadLiveFacts(tx, batchIds),
      unverifiedBatch.length ? listTombstonedIds(tx, 'fact', unverifiedBatch) : Promise.resolve(new Set<string>()),
      unverifiedBatch.length ? batchLoadRetractedIds(tx, unverifiedBatch) : Promise.resolve(new Set<string>()),
    ]);
    for (const id of hopTomb) tombstoned.add(id);
    for (const id of hopRet) retractedIds.add(id);

    const nextFrontier = new Set<string>();
    for (const extRow of extRows.values()) {
      loadedById.set(extRow.id, extRow);
      externalTeachingRows.set(extRow.id, extRow);
      const deps = extractUpstreamIds(extRow);
      upstreamById.set(extRow.id, deps);
      for (const dep of deps) {
        if (!seenExternal.has(dep)) nextFrontier.add(dep);
      }
    }
    frontier = nextFrontier;
  }
  const trailingUnverified = [...frontier].filter(id => !verifiedIds.has(id));
  if (trailingUnverified.length) {
    const [tailTomb, tailRet] = await Promise.all([
      listTombstonedIds(tx, 'fact', trailingUnverified),
      batchLoadRetractedIds(tx, trailingUnverified),
    ]);
    for (const id of tailTomb) tombstoned.add(id);
    for (const id of tailRet) retractedIds.add(id);
  }
  for (const extRow of feedbackExternal.values()) {
    if (!loadedById.has(extRow.id)) loadedById.set(extRow.id, extRow);
  }

  const privacyBlockedIds = new Set<string>([...held, ...tombstoned]);
  const taintedIds = new Set<string>([...held, ...tombstoned, ...retractedIds]);
  const futureIds = new Set<string>();

  for (const row of loadedById.values()) {
    if (isTurnOnlyRow(row) || isCuriosityIsolated({ type: row.type, purpose: row.purpose, value: row.data })) {
      privacyBlockedIds.add(row.id);
      taintedIds.add(row.id);
    }
  }
  for (const row of primaryTeachingRows) {
    const okPrivacy = allowFact(row, held, tombstoned, true, counters);
    const badState = row.type === OFFERING_FACT_TYPE ? isRevokedOfferingData(row) : isInactiveFactData(row);
    if (!okPrivacy || badState) taintedIds.add(row.id);
    if (isRowAfterAsOf(row, asOfMs)) futureIds.add(row.id);
  }
  for (const extRow of externalTeachingRows.values()) {
    const requireTeaching = extRow.type !== GOAL_FACT_TYPE;
    const okPrivacy = allowFact(extRow, held, tombstoned, requireTeaching);
    const badState = extRow.type === OFFERING_FACT_TYPE
      ? isRevokedOfferingData(extRow)
      : isInactiveFactData(extRow);
    if (!okPrivacy || badState) taintedIds.add(extRow.id);
    if (isRowAfterAsOf(extRow, asOfMs)) futureIds.add(extRow.id);
  }
  for (const extRow of feedbackExternal.values()) {
    if (externalTeachingRows.has(extRow.id) || extRow.type !== OFFERING_FACT_TYPE) continue;
    if (!allowFact(extRow, held, tombstoned, true) || isRevokedOfferingData(extRow)) {
      taintedIds.add(extRow.id);
    }
    if (isRowAfterAsOf(extRow, asOfMs)) futureIds.add(extRow.id);
  }

  // Fixed-point transitive taint and future-event propagation over upstream dependencies.
  for (let pass = 0; pass < MAX_EXTERNAL_HOPS + 3; pass += 1) {
    let changed = false;
    for (const [id, deps] of upstreamById) {
      if (!taintedIds.has(id) && deps.some(dep => taintedIds.has(dep))) {
        taintedIds.add(id);
        changed = true;
      }
      if (!futureIds.has(id) && deps.some(dep => futureIds.has(dep))) {
        futureIds.add(id);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const isCleanTeaching = (row: LiveFactRow) => !taintedIds.has(row.id) && !futureIds.has(row.id);
  const safeAssets = rawAssets.filter(isCleanTeaching);
  const safeAttempts = rawAttempts.filter(isCleanTeaching);
  const safeMisconceptions = rawMisconceptions.filter(isCleanTeaching);
  const safeOfferings = rawOfferings.filter(isCleanTeaching);

  const safePlanRows = rawPlanRows.filter(row => {
    if (!allowFact(row, held, tombstoned, false, counters)) return false;
    if (isInactiveFactData(row) || isRowAfterAsOf(row, asOfMs)) return false;
    if (row.type === planRuleType) {
      const d = asRecord(row.data);
      if (d.enabled === false || d.disabled === true || d.active === false) return false;
    }
    return true;
  });

  const safeFeedbackRows = rawFeedbackRows.filter(row => {
    if (!allowFact(row, held, tombstoned, false, counters)) return false;
    if (row.type !== claimType && isInactiveFactData(row)) return false;
    if (isRowAfterAsOf(row, asOfMs)) return false;
    return true;
  });

  const conceptRows = safeAssets.filter(
    r => r.type === assetType && asRecord(r.data).kind === 'concept',
  );
  const conceptIds = conceptRows.map(r => r.id);
  const conceptSet = new Set<string>(conceptIds);
  const conceptTitles = new Map<string, string>();
  const scopeLabels = new Map<string, string>();

  const rawEdgesAll = conceptIds.length
    ? await readEdgeDirectory(tx, {
        anchors: conceptIds, direction: 'both', state: 'explicit', purpose: 'teaching', limit: EDGES_LIMIT + 1,
      })
    : [];
  const rawEdges = takeBounded(rawEdgesAll, EDGES_LIMIT, 'edges_truncated', truncationReasons);
  const edgeCheckIds = new Set<string>();
  for (const e of rawEdges) {
    edgeCheckIds.add(e.id);
    for (const dep of extractUpstreamIds(e)) edgeCheckIds.add(dep);
  }
  const [edgeTombstoned, edgeRetracted] = edgeCheckIds.size
    ? await Promise.all([
        listTombstonedIds(tx, 'fact', [...edgeCheckIds]),
        batchLoadRetractedIds(tx, [...edgeCheckIds]),
      ])
    : [new Set<string>(), new Set<string>()];

  const mpcEdges: MpcEdgeInput[] = [];
  const prereqCountByConcept = new Map<string, number>();
  const variantCountByConcept = new Map<string, number>();

  for (const edge of rawEdges) {
    if (!allowFact(edge, held, edgeTombstoned, true, counters)) continue;
    if (isInactiveFactData(edge) || isRowAfterAsOf(edge, asOfMs)) continue;
    const edgeDeps = extractUpstreamIds(edge);
    if (edgeDeps.some(dep => held.has(dep) || tombstoned.has(dep) || edgeTombstoned.has(dep)
      || edgeRetracted.has(dep) || taintedIds.has(dep) || futureIds.has(dep))) continue;
    const d = asRecord(edge.data);
    const body = asRecord(d.edge ?? d);
    const fromId = refIdOf(body.from_ref ?? body.from);
    const toId = refIdOf(body.to_ref ?? body.to);
    const kindRaw = trimmedStr(body.kind) as MpcEdgeKind;
    if (!fromId || !toId || !EDGE_KINDS.has(kindRaw)) continue;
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

  const [verifiedCognition, verifiedLift] = await Promise.all([
    verifyDerivations(tx, cognitionRows, asOfMs, held, tombstoned, taintedIds, futureIds, loadedById, counters),
    verifyDerivations(tx, liftRows, asOfMs, held, tombstoned, taintedIds, futureIds, loadedById, counters),
  ]);

  const strategicRows = safePlanRows.map(r => {
    const d = asRecord(r.data);
    if (r.type === triagePolicyType && Array.isArray(d.entries)) {
      const filteredEntries = d.entries.filter(entry => {
        const ts = parseTimestampMs(asRecord(entry).updatedAt);
        return ts === null || ts <= asOfMs;
      });
      return { id: r.id, type: r.type, data: { ...d, entries: filteredEntries } };
    }
    return { id: r.id, type: r.type, data: d };
  });
  const strategic = extractStrategicStateFromFacts(strategicRows, []);
  const triageByScope = new Map(strategic.triagePolicy.entries.map(e => [e.scopeId, e.tier]));
  const decidedBriefIds = new Set<string>(strategic.dismissedInflectionIds);
  const beliefs = extractCognitionBeliefs(verifiedCognition, conceptSet, held, tombstoned, taintedIds);

  const factWitnesses = new Map<string, FactGuardWitness>();
  for (const row of safePlanRows) {
    factWitnesses.set(row.id, { rev: row.currentRev as Revision, accessEpoch: row.accessEpoch });
  }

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

  type OfferingMeta = Readonly<{
    readonly targetId: string;
    readonly intentKey: string;
    readonly actionKind: BanditActionKind;
    readonly active: boolean;
  }>;
  const offeringsById = new Map<string, OfferingMeta>();
  for (const off of safeOfferings) {
    const d = asRecord(off.data);
    const targetId = trimmedStr(d.target);
    if (!targetId || held.has(targetId) || tombstoned.has(targetId)
      || taintedIds.has(targetId) || futureIds.has(targetId)) continue;
    const intentKey = trimmedStr(d.intentKey) || trimmedStr(d.intent) || off.id;
    const actionKind: BanditActionKind = actionKindFromString(d.actionKind) ?? 'micro_practice';
    const active = trimmedStr(d.status) === 'active' && !isInactiveFactData(off);
    offeringsById.set(off.id, { targetId, intentKey, actionKind, active });
  }

  const claimRows = safeFeedbackRows.filter(r => r.type === claimType);
  const supersededClaims = collectSupersededClaimIds(claimRows).get(claimType) ?? new Set<string>();
  const activeClaimRows = claimRows.filter(r => !supersededClaims.has(r.id));

  const refusalIntentByTarget = new Map<string, string>();
  for (const row of activeClaimRows) {
    if (asRecord(row.data).category !== 'refusal') continue;
    const parsed = parseRefusalClaim(row.data, asOfMs);
    if (!parsed.active || !parsed.intentKey) continue;
    for (const tid of parsed.targetIds) {
      if (!refusalIntentByTarget.has(tid)) refusalIntentByTarget.set(tid, parsed.intentKey);
    }
  }
  const conceptScopeById = new Map(mpcConcepts.map(c => [c.concept_id, c.scope_id]));

  const banditObservations: BanditObservationInput[] = [];
  const tombstones: BanditTombstoneInput[] = [];

  for (const liftRow of verifiedLift) {
    const val = asRecord(asRecord(liftRow.value).value);
    const summary = asRecord(val.summary ?? val);
    const deltaRaw = typeof summary.meanLift === 'number' ? summary.meanLift
      : typeof summary.pairedMean === 'number' ? summary.pairedMean : null;
    if (deltaRaw === null || !Number.isFinite(deltaRaw)) continue;
    const targetId = trimmedStr(val.targetId) || trimmedStr(val.playbookId);
    if (!targetId) continue;
    const conceptRef = trimmedStr(val.conceptId);
    const checkIds = [targetId, conceptRef, ulidExact.test(liftRow.slot_key) ? liftRow.slot_key : '']
      .filter(Boolean);
    if (checkIds.some(id => held.has(id) || tombstoned.has(id) || taintedIds.has(id) || futureIds.has(id))) {
      continue;
    }
    const actionKind = actionKindFromString(val.actionKind) ?? 'micro_practice';
    const intentKey = trimmedStr(val.strategyId) || trimmedStr(val.intentKey) || 'lift-playbook';
    const contextBucket = trimmedStr(val.contextBucket) || 'default';
    const tsMs = derivationValueTimestampMs(val);
    const ageDays = tsMs !== null ? Math.max(0, Math.min(3650, (asOfMs - tsMs) / DAY_MS)) : 7;
    banditObservations.push({
      action_kind: actionKind,
      target_id: targetId,
      intent_key: intentKey,
      context_bucket: contextBucket,
      lift_delta: Math.max(-1, Math.min(1, deltaRaw)),
      feedback: 'neutral',
      cost_minutes: 10,
      age_days: ageDays,
    });
  }

  let unscopedRefusalBlocked = false;
  for (const row of activeClaimRows) {
    const d = asRecord(row.data);
    if (d.category !== 'refusal' && d.refusal === undefined) continue;
    const parsed = parseRefusalClaim(row.data, asOfMs);
    if (!parsed.active) continue;
    const targets = parsed.targetIds.length
      ? parsed.targetIds
      : (parsed.offering ? [parsed.offering.goal] : (ulidExact.test(parsed.goal) ? [parsed.goal] : []));
    if (parsed.unscoped || targets.length === 0) {
      unscopedRefusalBlocked = true;
      continue;
    }
    for (const tid of targets) {
      if (held.has(tid) || tombstoned.has(tid) || taintedIds.has(tid)) continue;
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
  }

  // Chronologically fold surfaceActivity per offering/activity.ts and offering-reconciliation.ts:
  // `later` applies only while reopenAt > asOfMs; `reopen`/`undo` cancels matching directiveId.
  const parsedActivities: {
    readonly row: LiveFactRow;
    readonly act: ReturnType<typeof parseSurfaceActivity>;
  }[] = [];
  for (const row of safeFeedbackRows) {
    if (row.type !== surfaceActivityType) continue;
    let act: ReturnType<typeof parseSurfaceActivity>;
    try {
      act = parseSurfaceActivity(row.data);
    } catch {
      continue;
    }
    if (act.at > asOfMs) continue;
    parsedActivities.push({ row, act });
  }
  parsedActivities.sort((a, b) =>
    a.act.at - b.act.at || compareTicksAsc(a.row.createdTick, b.row.createdTick) || a.row.id.localeCompare(b.row.id));

  const activeDirectives = new Map<string, Readonly<{
    readonly kind: 'reject' | 'later';
    readonly targetId: string;
    readonly intentKey: string;
    readonly actionKind: BanditActionKind;
    readonly at: number;
    readonly reopenAt: number | null;
  }>>();
  const surfaceHides: { targetId: string; intentKey: string; actionKind: BanditActionKind; at: number }[] = [];
  const surfaceAccepts: { targetId: string; intentKey: string; actionKind: BanditActionKind; at: number }[] = [];

  for (const { act } of parsedActivities) {
    if (act.action === 'undo' || act.action === 'reopen') {
      activeDirectives.delete(act.directiveId);
      continue;
    }
    if (!('id' in act)) continue;
    if (held.has(act.id) || tombstoned.has(act.id) || taintedIds.has(act.id) || futureIds.has(act.id)) continue;
    const meta = offeringsById.get(act.id);
    const targetId = meta?.targetId ?? act.id;
    if (held.has(targetId) || tombstoned.has(targetId)
      || taintedIds.has(targetId) || futureIds.has(targetId)) continue;
    const intentKey = meta?.intentKey ?? 'surface-offering';
    const actionKind = meta?.actionKind ?? 'micro_practice';
    if (act.action === 'reject' || act.action === 'later') {
      if (held.has(act.directiveId) || tombstoned.has(act.directiveId) || retractedIds.has(act.directiveId)) continue;
      activeDirectives.set(act.directiveId, {
        kind: act.action,
        targetId,
        intentKey,
        actionKind,
        at: act.at,
        reopenAt: act.reopenAt,
      });
    } else if (act.action === 'hide') {
      surfaceHides.push({ targetId, intentKey, actionKind, at: act.at });
    } else if (act.action === 'use' || act.action === 'open') {
      surfaceAccepts.push({ targetId, intentKey, actionKind, at: act.at });
    }
  }

  const dismissedIntentByTarget = new Map<string, string>();
  for (const entry of activeDirectives.values()) {
    if (entry.kind === 'later') {
      if (entry.reopenAt === null || entry.reopenAt <= asOfMs) continue;
      if (!dismissedIntentByTarget.has(entry.targetId)) {
        dismissedIntentByTarget.set(entry.targetId, entry.intentKey);
      }
      tombstones.push({
        tombstone_key: `later:${entry.targetId}:${entry.intentKey}`,
        action_kind: '*',
        target_id: entry.targetId,
        intent_key: entry.intentKey,
        reason: 'dismiss',
      });
      continue;
    }
    if (!dismissedIntentByTarget.has(entry.targetId)) {
      dismissedIntentByTarget.set(entry.targetId, entry.intentKey);
    }
    const ageDays = Math.max(0, Math.min(3650, (asOfMs - entry.at) / DAY_MS));
    tombstones.push({
      tombstone_key: `dismiss:${entry.targetId}:${entry.intentKey}`,
      action_kind: '*',
      target_id: entry.targetId,
      intent_key: entry.intentKey,
      reason: 'dismiss',
    });
    banditObservations.push({
      action_kind: entry.actionKind,
      target_id: entry.targetId,
      intent_key: entry.intentKey,
      context_bucket: 'default',
      lift_delta: null,
      feedback: 'dismiss',
      cost_minutes: 5,
      age_days: ageDays,
    });
  }
  for (const entry of surfaceHides) {
    if (!dismissedIntentByTarget.has(entry.targetId)) {
      dismissedIntentByTarget.set(entry.targetId, entry.intentKey);
    }
    const ageDays = Math.max(0, Math.min(3650, (asOfMs - entry.at) / DAY_MS));
    tombstones.push({
      tombstone_key: `dismiss:${entry.targetId}:${entry.intentKey}`,
      action_kind: '*',
      target_id: entry.targetId,
      intent_key: entry.intentKey,
      reason: 'dismiss',
    });
    banditObservations.push({
      action_kind: entry.actionKind,
      target_id: entry.targetId,
      intent_key: entry.intentKey,
      context_bucket: 'default',
      lift_delta: null,
      feedback: 'dismiss',
      cost_minutes: 5,
      age_days: ageDays,
    });
  }
  for (const entry of surfaceAccepts) {
    const ageDays = Math.max(0, Math.min(3650, (asOfMs - entry.at) / DAY_MS));
    banditObservations.push({
      action_kind: entry.actionKind,
      target_id: entry.targetId,
      intent_key: entry.intentKey,
      context_bucket: 'default',
      lift_delta: null,
      feedback: 'accept',
      cost_minutes: 8,
      age_days: ageDays,
    });
  }

  for (const row of safePlanRows) {
    if (row.type !== alignmentDecisionType) continue;
    const d = asRecord(row.data);
    if (trimmedStr(d.decision) !== 'dismiss') continue;
    if (!trimmedStr(d.tombstoneKey) && !trimmedStr(d.tombstoneTargetId)) continue;
    const { tk, targetId, intentKey } = parseAlignmentTombstoneParts(d, row.id);
    const briefGoal = extractBriefGoalId(trimmedStr(d.briefId));
    if (!targetId || held.has(targetId) || tombstoned.has(targetId) || taintedIds.has(targetId)) continue;
    if (briefGoal && (held.has(briefGoal) || tombstoned.has(briefGoal) || taintedIds.has(briefGoal))) continue;
    tombstones.push({
      tombstone_key: tk || `dismiss:${targetId}:${intentKey}`,
      action_kind: '*',
      target_id: targetId,
      intent_key: intentKey,
      reason: 'dismiss',
    });
  }

  const resolveIntentKey = (tid: string, explicit?: string): string => {
    if (explicit) return explicit;
    const activeOff = [...offeringsById.values()].find(o => o.active && o.targetId === tid);
    if (activeOff) return activeOff.intentKey;
    return refusalIntentByTarget.get(tid)
      ?? dismissedIntentByTarget.get(tid)
      ?? `practice:${conceptScopeById.get(tid) ?? tid}`;
  };

  for (const cmd of undoCommands) {
    if (isUndoCommandAfterAsOf(cmd, asOfMs)) continue;
    const origMeta = extractUndoCommandMeta(cmd, undoneOriginals);
    for (const rawTarget of extractUndoCommandTargets(cmd, undoneOriginals)) {
      if (privacyBlockedIds.has(rawTarget)) continue;
      const meta = offeringsById.get(rawTarget);
      const targetId = meta?.targetId ?? rawTarget;
      if (!targetId || privacyBlockedIds.has(targetId)) continue;
      const targetRow = loadedById.get(targetId);
      if (targetRow && targetRow.type !== OFFERING_FACT_TYPE
        && !targetRow.purpose.includes('teaching') && !targetRow.purpose.includes('all')
        && !conceptSet.has(targetId) && !goalTitles.has(targetId)) {
        continue;
      }
      const ik = resolveIntentKey(targetId, meta?.intentKey ?? origMeta?.intentKey);
      tombstones.push({
        tombstone_key: `undo:${targetId}:${ik}`,
        action_kind: '*',
        target_id: targetId,
        intent_key: ik,
        reason: 'undo',
      });
      banditObservations.push({
        action_kind: meta?.actionKind ?? origMeta?.actionKind ?? 'micro_practice',
        target_id: targetId,
        intent_key: ik,
        context_bucket: 'default',
        lift_delta: null,
        feedback: 'undo',
        cost_minutes: 5,
        age_days: 1,
      });
    }
  }

  if (mpcGoals.length > 16) truncationReasons.push('goals_truncated');
  if (mpcConcepts.length > 256) truncationReasons.push('concepts_truncated');
  if (mpcEdges.length > 1024) truncationReasons.push('edges_truncated');
  if (banditObservations.length > 256) truncationReasons.push('bandit_observations_truncated');
  if (tombstones.length > 256) truncationReasons.push('tombstones_truncated');

  const safetyTruncated = truncationReasons.some(r => SAFETY_TRUNCATION_REASONS.has(r));
  const safetyBlocked = safetyTruncated || unscopedRefusalBlocked;

  const banditCandidates: BanditCandidateInput[] = [];
  const activeConcepts = mpcConcepts.filter(c => c.triage_tier !== 'parked' && c.triage_tier !== 'capped');
  if (!safetyBlocked) {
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
    carePaused: false,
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
    truncated: truncationReasons.length > 0,
    truncationReasons,
    safetyTruncated,
    unscopedRefusalBlocked,
    factWitnesses,
  };
}
