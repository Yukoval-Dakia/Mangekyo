import type { AssembledContextBlock, AssembledLearnerContext, ContextBlockId } from '@mangekyo/kernel';
import {
  parsePlanningPreferenceSignals, type PlanningPreferenceSignals, type PreferredLearningFormat,
} from '@mangekyo/module-learner/views/understanding';
import { asRecord } from './validation.ts';

export type TodayC5MistakeCrystal = {
  readonly factId: string; readonly rule: string; readonly conceptId?: string; readonly conceptTitle?: string;
};
export type TodayRefusalOffering = {
  readonly goal: string; readonly intentKey: string;
};
export type TodayRefusalScope = {
  readonly targetIds: readonly string[];
  readonly offerings: readonly TodayRefusalOffering[];
  readonly unscoped: boolean;
};
export type RefusalTargetCandidate = {
  readonly id?: string;
  readonly open?: { readonly id: string } | null;
  readonly conceptId?: string;
  readonly conceptIds?: readonly string[];
  readonly disciplineId?: string;
  readonly disciplineIds?: readonly string[];
  readonly scopeIds?: readonly string[];
  readonly goalId?: string;
  readonly intentKey?: string;
};
export type VerifiedTodaySignalFact = {
  readonly factId: string;
  readonly rev?: number;
  readonly type: string;
  readonly data: unknown;
};
export type TodayC5Signals = {
  readonly carePaused: boolean;
  readonly refusedTopics: readonly string[];
  readonly refusalScope?: TodayRefusalScope;
  readonly refusalNotices: readonly string[];
  readonly preferredFormat: PreferredLearningFormat | null;
  readonly preferRoam: boolean;
  readonly eveningCutoffHour: number | null;
  readonly goalText: string | null;
  readonly ruleDirectives: readonly string[];
  readonly rubricTopics: readonly string[];
  readonly mistakeCrystals: readonly TodayC5MistakeCrystal[];
  readonly cognitionCues: readonly string[];
  readonly optimalStopMinutes: number | null;
  readonly fatigue: { readonly kind: 'rush' | 'slow' } | null;
  readonly totalEstimatedTokens: number;
  readonly restWeekdays?: readonly number[];
  readonly restDayNotices?: readonly string[];
};
export type TodayC5Summary = {
  readonly totalEstimatedTokens: number; readonly carePaused: boolean; readonly refusalCount: number;
  readonly preferredFormat: PreferredLearningFormat | null; readonly preferRoam: boolean;
  readonly eveningCutoffHour: number | null; readonly mistakeCrystalCount: number;
  readonly optimalStopMinutes: number | null; readonly fatigue: TodayC5Signals['fatigue'];
  readonly goalText: string | null; readonly restWeekdays?: readonly number[];
};

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const CARE_PAUSE_SCOPE = 'nudges_and_paid_background';
const isUlid = (value: unknown): value is string => typeof value === 'string' && ULID_RE.test(value);
const isWeekday = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 6;

const itemsOf = (assembled: AssembledLearnerContext, id: ContextBlockId) =>
  assembled.blocks.find(b => b.id === id)?.items ?? [];

function lookupVerified(
  item: AssembledContextBlock['items'][number],
  byId: ReadonlyMap<string, VerifiedTodaySignalFact>,
): VerifiedTodaySignalFact | undefined {
  if (!item.factId) return undefined;
  const fact = byId.get(item.factId);
  if (!fact) return undefined;
  if (fact.rev !== undefined && item.rev !== undefined && fact.rev !== item.rev) return undefined;
  return fact;
}

// Fail closed when a legacy carePause record lacks structured status fields; never default to resumed.
function isCarePauseActive(data: unknown, nowMs?: number): boolean {
  const raw = asRecord(data);
  if (raw.active === false || (typeof raw.resumedAt === 'string' && raw.resumedAt.trim().length > 0)) return false;
  if (raw.active === true && raw.scope === CARE_PAUSE_SCOPE && typeof raw.expiresAt === 'string') {
    const expiresMs = Date.parse(raw.expiresAt);
    if (Number.isFinite(expiresMs)) return nowMs === undefined || expiresMs > nowMs;
  }
  return true;
}

function parseRefusalFact(data: unknown, nowMs?: number): {
  readonly active: boolean;
  readonly targetIds: readonly string[];
  readonly offering?: TodayRefusalOffering;
  readonly unscoped: boolean;
} {
  const raw = asRecord(data);
  if (raw.action === 'forget') return { active: false, targetIds: [], unscoped: false };
  if (typeof raw.valid_until === 'string') {
    const untilMs = Date.parse(raw.valid_until);
    if (Number.isFinite(untilMs) && nowMs !== undefined && untilMs <= nowMs) {
      return { active: false, targetIds: [], unscoped: false };
    }
  }
  const refusal = asRecord(raw.refusal);
  const reopen = asRecord(refusal.reopen_condition);
  if (reopen.kind === 'at' && typeof reopen.at === 'string') {
    const reopenMs = Date.parse(reopen.at);
    if (Number.isFinite(reopenMs) && nowMs !== undefined && reopenMs <= nowMs) {
      return { active: false, targetIds: [], unscoped: false };
    }
  }
  const targets = new Set<string>();
  const scope = asRecord(raw.scope);
  if (scope.kind === 'object' && isUlid(scope.object)) targets.add(scope.object);
  if (Array.isArray(refusal.target_ids)) {
    for (const id of refusal.target_ids) if (isUlid(id)) targets.add(id);
  }
  const offering = isUlid(refusal.goal) && isUlid(refusal.intent_key)
    ? { goal: refusal.goal, intentKey: refusal.intent_key } : undefined;
  const targetIds = [...targets];
  return { active: true, targetIds, ...(offering ? { offering } : {}), unscoped: targetIds.length === 0 && !offering };
}

function parseVerifiedB2Signals(fact: VerifiedTodaySignalFact): PlanningPreferenceSignals | undefined {
  const raw = asRecord(fact.data);
  if (fact.type === 'learner.preference') {
    if (raw.signals === undefined) return undefined;
    try { return parsePlanningPreferenceSignals(raw.signals); } catch { return undefined; }
  }
  if (fact.type === 'companion.claim') {
    if (raw.version !== 1 || raw.authority !== 'directive' || raw.category !== 'preference' ||
        raw.action === 'forget' || raw.signals === undefined) return undefined;
    try { return parsePlanningPreferenceSignals(raw.signals); } catch { return undefined; }
  }
  return undefined;
}

export function extractTodaySignalsFromC5(
  assembled: AssembledLearnerContext,
  verifiedFacts: readonly VerifiedTodaySignalFact[] = [],
  options: { readonly nowMs?: number } = {},
): TodayC5Signals {
  const verifiedById = new Map(verifiedFacts.map(fact => [fact.factId, fact]));
  let carePaused = false;
  let unscopedRefusal = false;
  const refusalNotices: string[] = [];
  const refusedTargetSet = new Set<string>();
  const refusedOfferings: TodayRefusalOffering[] = [];
  const offeringKeys = new Set<string>();
  const restWeekdaySet = new Set<number>();
  const restDayNotices: string[] = [];

  for (const item of itemsOf(assembled, 'B0')) {
    const text = item.text.trim();
    const verified = lookupVerified(item, verifiedById);
    if (verified?.type === 'companion.carePause') {
      if (isCarePauseActive(verified.data, options.nowMs)) carePaused = true;
      continue;
    }
    if (!verified && item.sourceLabel === '关怀暂停') {
      carePaused = true;
      continue;
    }
    if (verified?.type === 'companion.claim') {
      const parsed = parseRefusalFact(verified.data, options.nowMs);
      if (!parsed.active) continue;
      if (text) refusalNotices.push(text);
      for (const id of parsed.targetIds) refusedTargetSet.add(id);
      if (parsed.offering) {
        const key = `${parsed.offering.goal}:${parsed.offering.intentKey}`;
        if (!offeringKeys.has(key)) {
          offeringKeys.add(key);
          refusedOfferings.push(parsed.offering);
        }
      }
      if (parsed.unscoped) unscopedRefusal = true;
      continue;
    }
    // Missing verified structure on a B0 refusal guard must fail closed rather than dropping the boundary.
    if (text) refusalNotices.push(text);
    unscopedRefusal = true;
  }

  let preferredFormat: PreferredLearningFormat | null = null;
  let preferRoam = false;
  let eveningCutoffHour: number | null = null;
  let optimalStopMinutes: number | null = null;
  for (const item of itemsOf(assembled, 'B2')) {
    const text = item.text.trim();
    const verified = lookupVerified(item, verifiedById);
    if (!verified) continue;
    const signals = parseVerifiedB2Signals(verified);
    if (!signals) continue;
    if (signals.restWeekdays?.length) {
      for (const d of signals.restWeekdays) restWeekdaySet.add(d);
      if (text && !restDayNotices.includes(text)) restDayNotices.push(text);
    }
    preferredFormat ??= signals.preferredFormat ?? null;
    if (signals.preferRoam === true) preferRoam = true;
    eveningCutoffHour ??= signals.eveningCutoffHour ?? null;
    optimalStopMinutes ??= signals.optimalStopMinutes ?? null;
  }

  let goalText: string | null = null;
  const ruleDirectives: string[] = [];
  const rubricTopics: string[] = [];
  for (const item of itemsOf(assembled, 'B3')) {
    const text = item.text.trim();
    if (!text) continue;
    if (item.sourceLabel === '学习目标' && goalText === null) goalText = text;
    else if (item.sourceLabel === '计划规则') {
      ruleDirectives.push(text);
      const verified = lookupVerified(item, verifiedById);
      if (verified?.type === 'plan.rule') {
        const data = asRecord(verified.data);
        if (data.kind === 'rest_weekday' && isWeekday(data.weekday)) {
          restWeekdaySet.add(data.weekday);
          if (!restDayNotices.includes(text)) restDayNotices.push(text);
        }
      }
    } else if (item.sourceLabel === '考纲与评分规则') {
      const topic = text.split(/[：:]/)[0]?.trim() || text;
      if (topic) rubricTopics.push(topic);
    }
  }

  const mistakeCrystals: TodayC5MistakeCrystal[] = [];
  const cognitionCues: string[] = [];
  let fatigue: TodayC5Signals['fatigue'] = null;
  for (const item of itemsOf(assembled, 'B6')) {
    const text = item.text.trim();
    if (!text) continue;
    if (item.sourceLabel === '错因结晶') mistakeCrystals.push({ factId: item.factId ?? '', rule: text });
    else cognitionCues.push(text);
    if (item.fatigue_kind) fatigue ??= { kind: item.fatigue_kind };
  }

  const targetIds = [...refusedTargetSet];
  const restWeekdays = [...restWeekdaySet].sort((a, b) => a - b);
  return {
    carePaused,
    refusedTopics: targetIds,
    refusalScope: { targetIds, offerings: refusedOfferings, unscoped: unscopedRefusal },
    refusalNotices,
    preferredFormat,
    preferRoam,
    eveningCutoffHour,
    goalText,
    ruleDirectives,
    rubricTopics,
    mistakeCrystals,
    cognitionCues,
    optimalStopMinutes,
    fatigue,
    totalEstimatedTokens: assembled.totalEstimatedTokens,
    restWeekdays,
    restDayNotices,
  };
}

export function normalizeRefusalScope(refused: TodayRefusalScope | readonly string[]): TodayRefusalScope {
  return Array.isArray(refused) ? { targetIds: refused, offerings: [], unscoped: false } : refused as TodayRefusalScope;
}

function stableEntityId(value: string): string {
  return value.trim().replace(/^(?:concept|correction|fresh|strategy):/, '').replace(/@\d+$/, '');
}

function candidateIdentities(candidate: RefusalTargetCandidate): Set<string> {
  const ids = new Set<string>();
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    ids.add(trimmed);
    const bare = stableEntityId(trimmed);
    if (bare) ids.add(bare);
  };
  add(candidate.id);
  add(candidate.open?.id);
  add(candidate.conceptId);
  for (const id of candidate.conceptIds ?? []) add(id);
  add(candidate.disciplineId);
  for (const id of candidate.disciplineIds ?? []) add(id);
  for (const id of candidate.scopeIds ?? []) add(id);
  return ids;
}

export function matchesC5Refusal(
  candidate: RefusalTargetCandidate,
  refused: TodayRefusalScope | readonly string[],
): boolean {
  const scope = normalizeRefusalScope(refused);
  if (scope.unscoped) return true;
  if (scope.offerings.length && candidate.goalId && candidate.intentKey &&
      scope.offerings.some(o => o.goal === candidate.goalId && o.intentKey === candidate.intentKey)) {
    return true;
  }
  if (!scope.targetIds.length) return false;
  const targets = new Set(scope.targetIds.map(id => id.trim()).filter(Boolean));
  for (const id of candidateIdentities(candidate)) {
    if (targets.has(id)) return true;
  }
  return false;
}

export function filterCandidatesByC5Refusals<T extends RefusalTargetCandidate & { readonly state?: string }>(
  candidates: readonly T[],
  signals: TodayC5Signals,
): readonly T[] {
  const scope = signals.refusalScope ?? normalizeRefusalScope(signals.refusedTopics);
  if (!scope.unscoped && !scope.targetIds.length && !scope.offerings.length) return candidates;
  return candidates.filter(c => Boolean(c.state) || !matchesC5Refusal(c, scope));
}

export function summarizeTodayC5Signals(signals: TodayC5Signals): TodayC5Summary {
  return {
    totalEstimatedTokens: signals.totalEstimatedTokens, carePaused: signals.carePaused,
    refusalCount: signals.refusalNotices.length, preferredFormat: signals.preferredFormat,
    preferRoam: signals.preferRoam, eveningCutoffHour: signals.eveningCutoffHour,
    mistakeCrystalCount: signals.mistakeCrystals.length, optimalStopMinutes: signals.optimalStopMinutes,
    fatigue: signals.fatigue, goalText: signals.goalText,
    ...(signals.restWeekdays?.length ? { restWeekdays: signals.restWeekdays } : {}),
  };
}
