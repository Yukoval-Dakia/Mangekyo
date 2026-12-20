import {
  createAuthorizedFactReader, manifestFactInputs, readAvailable, factId, listErasureRequestsRows, listFactIds,
  listLiveFactRows, parseManifest, readCurrentSlotOutcome, readObjectCatalog, readSlotDerivations,
  revalidateManifest, type ExternalSourceRecipient, type FactId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { offeringSources, readOffering, type Offering } from '@mangekyo/module-companion/views/offering';
import { surfaceAttention, surfaceHistory, surfaceRefusals } from '@mangekyo/module-companion/views/surface-activity';
import { previewBaseChange, type SurfaceInput } from '@mangekyo/module-companion/views/surface-plan';
import { captureSourceType, isExternalSourceData } from '@mangekyo/module-capture/views/source';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { deriveExamTaper, type ExamTaperPolicy } from '@mangekyo/module-plan/views/exam-taper';
import goal from '@mangekyo/module-plan/facts/goal';
import rule from '@mangekyo/module-plan/facts/rule';
import type { PlanRule } from '@mangekyo/module-plan/views/rules';
import { matchesC5Refusal } from '@mangekyo/module-plan/views/today-c5-signals';
import { tomorrowWarmupDay } from '@mangekyo/module-plan/views/today-extras';
import { asRecord, localDay, trimmedStr } from '@mangekyo/module-plan/views/validation';
import { readCarePauseStatus } from '../core/care-pause.ts';
import { examDisciplines } from '../knowledge/exam-disciplines.ts';
import { listMemoryHolds } from '../knowledge/memory-holds.ts';
import { planningFlow, readTodayC5Signals } from '../knowledge/organizer-planning.ts';
import { currentResearchSettings } from '../knowledge/research-settings.ts';
import { examTaper } from './faculty-budget.ts';
import { verifyOfferingArtifactIntegrity, type AudioReadinessProbe } from './offering-artifact-checks.ts';

const defaults: SurfaceInput['base'] = [
  { key: 'today', anchor: 'focus', locked: false }, { key: 'library', anchor: 'shelf', locked: false },
];

export function todayFocusLockActive(rules: readonly PlanRule[], day: string, timeZone: string) {
  return rules.some(r =>
    r.kind === 'lock' && r.date === day && (!r.warmup || r.warmup.timeZone === timeZone));
}

export type SurfaceRhythm = Awaited<ReturnType<typeof surfaceRhythm>>;

export function lockedSurfaceAnchors(
  rhythm: Pick<SurfaceRhythm, 'base' | 'todayFocusLocked'>,
): ReadonlySet<Offering['placement']['anchor']> {
  const locked = new Set(rhythm.base.filter(b => b.locked).map(b => b.anchor));
  if (rhythm.todayFocusLocked) locked.add('focus');
  return locked;
}

export function isSurfaceAnchorLocked(
  rhythm: Pick<SurfaceRhythm, 'base' | 'todayFocusLocked'>,
  anchor: Offering['placement']['anchor'],
): boolean {
  return (anchor === 'focus' && rhythm.todayFocusLocked)
    || rhythm.base.some(b => b.locked && b.anchor === anchor);
}

export async function surfaceBase(
  tx: ReadTransaction,
  lock?: { readonly day: string; readonly timeZone: string; readonly rules: readonly PlanRule[] },
) {
  const [saved] = await surfaceHistory(tx, 'action', 'save');
  const applied = saved?.action === 'save' ? previewBaseChange(defaults, saved.order, saved.pin) : undefined;
  const base = applied?.state === 'preview' ? applied.proposed : defaults;
  const focusLocked = lock ? todayFocusLockActive(lock.rules, lock.day, lock.timeZone) : false;
  return focusLocked ? base.map(item => (item.key === 'today' ? { ...item, locked: true } : item)) : base;
}

export async function surfaceRhythm(tx: ReadTransaction, now: number, explicitTimeZone?: string) {
  const timeZone = explicitTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const isoNow = new Date(now).toISOString();
  const day = localDay(isoNow, timeZone)!;
  const [care, ruleRows, settings, erasures] = await Promise.all([
    readCarePauseStatus(tx, now),
    readObjectCatalog(tx, { types: [rule.type], purpose: 'storage', order: 'changed_desc', limit: 512 }),
    currentResearchSettings(tx),
    listErasureRequestsRows(tx, { limit: 1 }),
  ]);
  const ruleEntries = ruleRows.map(row => ({ createdTick: row.createdTick, rule: rule.schema.parse(row.data) }));
  const rules = ruleEntries.map(entry => entry.rule);
  const taper = deriveExamTaper(rules, day);
  const todayFocusLocked = todayFocusLockActive(rules, day, timeZone);
  let tomorrowDay = '';
  try {
    tomorrowDay = tomorrowWarmupDay(isoNow, timeZone).day;
  } catch {
    tomorrowDay = '';
  }
  const tomorrowLocked = Boolean(tomorrowDay && todayFocusLockActive(rules, tomorrowDay, timeZone));
  const base = await surfaceBase(tx, { day, timeZone, rules });
  return {
    now, day, timeZone, carePaused: care.active, careRevision: care.revision, taper, base,
    researchDisabled: settings?.enabled === false,
    dailyBudgetUsd: settings?.dailyBudgetUsd,
    todayFocusLocked,
    tomorrowLocked,
    ruleEntries,
    watermark: erasures[0]?.generation ?? '0',
  };
}

// The active goal is a local selector, never a model-supplied key or a grant to read its text.
export async function currentSurfaceGoal(tx: ReadTransaction) {
  const [id] = await listFactIds(tx, { types: [goal.type], order: 'created_desc', limit: 1, includeRetracted: true });
  if (!id) return;
  const [row] = await listLiveFactRows(tx, { ids: [id], types: [goal.type], purpose: 'storage' });
  if (row && goal.schema.parse(row.data).status === 'active') return row;
  return undefined;
}

export async function resolveSurfaceBoundary(
  tx: ReadTransaction, now: number, timeZone: string,
  options?: { readonly held?: ReadonlySet<string>; readonly expandHeldWhenNoBoundary?: boolean },
) {
  const [current, refusals, held] = await Promise.all([
    currentSurfaceGoal(tx),
    surfaceRefusals(tx, now),
    options?.held ? Promise.resolve(options.held) : listMemoryHolds(tx),
  ]);
  if (!current || held.has(current.id)) {
    const graph = options?.expandHeldWhenNoBoundary && held.size ? await planningFlow(tx, held) : undefined;
    const effectiveHeld = graph?.held.size ? new Set([...held, ...graph.held]) : held;
    return { boundary: undefined, held: effectiveHeld };
  }
  const { signals } = await readTodayC5Signals(tx, new Date(now).toISOString(), timeZone, undefined, undefined, held);
  const baseScope = signals.refusalScope ?? { targetIds: signals.refusedTopics, offerings: [], unscoped: false };
  const targetIds = new Set(baseScope.targetIds);
  let unscoped = baseScope.unscoped;
  for (const row of refusals) {
    if (row.unscoped) unscoped = true;
    for (const id of row.targetIds) targetIds.add(id);
  }
  const refusalScope = { targetIds: [...targetIds], offerings: baseScope.offerings, unscoped };
  const hasRefusal = refusalScope.unscoped || refusalScope.targetIds.length > 0;
  const graph = held.size || hasRefusal ? await planningFlow(tx, held) : undefined;
  const effectiveHeld = graph?.held.size ? new Set([...held, ...graph.held]) : held;
  if (effectiveHeld.has(current.id)) return { boundary: undefined, held: effectiveHeld };
  const local = graph && examDisciplines(graph.flowSnap);
  function excluded(id: string, value: unknown) {
    if (signals.carePaused || refusalScope.unscoped) return true;
    const linked = new Set<string>();
    const concepts = asRecord(value).conceptIds;
    if (Array.isArray(concepts)) for (const key of concepts) if (typeof key === 'string') linked.add(key);
    const singleConcept = asRecord(value).conceptId;
    if (typeof singleConcept === 'string' && singleConcept.trim()) linked.add(singleConcept.trim());
    for (const edge of graph?.flowSnap.neighborsById.get(id) ?? []) {
      if (edge.direction === 'out' && edge.relation === 'targets_concept') linked.add(edge.targetId);
    }
    return denied(id, value) || [...linked].some(key => denied(key, graph?.flowSnap.factsById.get(key)?.data));
  }
  function denied(id: string, value: unknown) {
    if (effectiveHeld.has(id)) return true;
    const data = asRecord(value);
    const subject = trimmedStr(data.subject) || trimmedStr(data.topic);
    const disciplineIds = local ? [...local.refusalDisciplineIds(id, subject)] : [];
    return matchesC5Refusal({ id, disciplineIds }, refusalScope);
  }
  return {
    held: effectiveHeld,
    boundary: {
      goal: current.id, tick: current.changedTick, carePaused: signals.carePaused, held: effectiveHeld, excluded,
      refused: (key: string) => signals.carePaused || refusalScope.unscoped ||
        refusals.some(row => row.goal === current.id && row.intentKey === key) ||
        refusalScope.offerings.some(row => row.goal === current.id && row.intentKey === key),
    },
  };
}

export async function surfaceBoundary(
  tx: ReadTransaction, now: number, timeZone: string, preloadedHeld?: ReadonlySet<string>,
) {
  const { boundary } = await resolveSurfaceBoundary(
    tx, now, timeZone, preloadedHeld ? { held: preloadedHeld } : undefined,
  );
  return boundary;
}

// A concept review requires an actual observation. Never promote a graph prior or an absent slot.
export async function observedSlot(
  tx: ReadTransaction, target: FactId, purpose: string, maySend?: ExternalSourceRecipient, witnessed?: ReadonlySet<string>,
) {
  const rows = await readSlotDerivations(tx, {
    slotTypes: ['learner.cognition', 'predict.forecast'], onlyLive: true, currentOnly: true, order: 'effective_desc',
  });
  candidate: for (const row of rows) {
    const { slotType, slotKey, id, value } = row;
    if (witnessed && !witnessed.has(id)) continue;
    const mastery = indexRecordFlowSnapshot([], [{ slotType, slotKey, id, value }]).masteryByConcept?.get(target);
    if (mastery?.beliefState !== 'observed' || row.error) continue;
    const ref = { learner: tx.learner, type: slotType, key: slotKey };
    const current = await readCurrentSlotOutcome(tx, ref, row.deriver, purpose);
    if (!current || current.id !== id || current.outcome.kind !== 'value') continue;
    const manifest = parseManifest(row.manifest);
    const verdict = await revalidateManifest(tx, manifest, purpose);
    if (verdict.kind !== 'valid' || verdict.freshness !== 'current') continue;
    if (maySend) {
      const reader = createAuthorizedFactReader(tx, purpose, maySend);
      for (const ref of await manifestFactInputs(tx, manifest.inputs)) {
        const input = await readAvailable(() => reader.fact(ref.id, { mode: 'following' }));
        if (!input || input.ref.rev !== ref.rev || input.accessEpoch !== ref.accessEpoch ||
            (input.type === captureSourceType && isExternalSourceData(input.value))) continue candidate;
      }
    }
    return { slotType, slotKey, derivationId: id };
  }
  return undefined;
}

export async function permitsOffering(
  tx: ReadTransaction, value: Offering, boundary: Awaited<ReturnType<typeof surfaceBoundary>>,
  options?: {
    readonly now?: number; readonly timeZone?: string; readonly taper?: ExamTaperPolicy | null;
    readonly skipAudioProbe?: boolean; readonly probeAudio?: AudioReadinessProbe;
    readonly held?: ReadonlySet<string>;
  },
) {
  if (!boundary || boundary.carePaused || value.goal !== boundary.goal ||
      BigInt(boundary.tick) > BigInt(value.manifest.gatherTick) || boundary.refused(value.intentKey)) return false;
  const held = options?.held ?? boundary.held;
  if (held.has(value.id) || held.has(value.goal) || held.has(value.target)) return false;
  const { facts, slots } = offeringSources(value.manifest);
  const rows = await listLiveFactRows(tx, { ids: facts.map(f => f.id), purpose: 'teaching' });
  if (rows.length !== facts.length || rows.some(row => held.has(row.id) || boundary.excluded(row.id, row.data))) {
    return false;
  }
  const target = rows.find(row => row.id === value.target);
  if (!target) return false;
  if (asRecord(target.data).kind === 'concept' && (value.intent === 'review' || value.intent === 'practice')) {
    const witnessed = new Set(slots.map(slot => String(slot.derivationId)));
    if (!await observedSlot(tx, factId(target.id), 'teaching', undefined, witnessed)) return false;
  }
  const now = options?.now ?? Date.now();
  const timeZone = options?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const taper = options?.taper !== undefined ? options.taper : await examTaper(tx, now, timeZone);
  return verifyOfferingArtifactIntegrity(tx, value, rows, {
    now,
    timeZone,
    taper,
    held: options?.held ?? boundary.held,
    ...(options?.skipAudioProbe ? { skipAudioProbe: true } : {}),
    ...(options?.probeAudio ? { probeAudio: options.probeAudio } : {}),
  });
}

// Keep settled exposures in the budget even when their offering has since been withdrawn.
export async function currentAttention(
  tx: ReadTransaction, rhythm: Awaited<ReturnType<typeof surfaceRhythm>>,
  boundary?: Awaited<ReturnType<typeof surfaceBoundary>>,
  held?: ReadonlySet<string>,
) {
  const { now, timeZone, watermark } = rhythm;
  const attention = await surfaceAttention(tx, now, timeZone);
  const { lease, remaining, nextAt } = attention;
  if (!lease) return attention;
  const item = lease.watermark === watermark ? await readOffering(tx, lease.id, now) : undefined;
  const activeBoundary = item && item.revision === lease.revision
    ? (boundary ?? await surfaceBoundary(tx, now, timeZone, held))
    : undefined;
  const ok = item && item.revision === lease.revision && await permitsOffering(
    tx, item, activeBoundary,
    { now, timeZone, taper: rhythm.taper, ...(activeBoundary ? { held: activeBoundary.held } : held ? { held } : {}) },
  );
  if (ok) return attention;
  return { ...attention, lease: undefined, available: remaining > 0 && now >= nextAt };
}
