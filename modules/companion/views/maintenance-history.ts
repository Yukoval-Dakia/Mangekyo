import type { FactSnapshot } from '@mangekyo/kernel';
import { asRecords, pushToMap, recordAt, tryOr } from '@mangekyo/module-activity/views/validation';
import { workbookAttemptType, workbookFormalAssessmentType } from '@mangekyo/module-activity/views/workbook-values';
import { assetType, parseAsset, questionPrompt } from '@mangekyo/module-content/views/asset-contract';
import goal from '@mangekyo/module-plan/facts/goal';
import {
  DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS, DEFAULT_MAINTENANCE_MIN_INTERVAL_MS, type MaintenanceEventTrigger, type MaintenanceTrigger,
} from '@mangekyo/module-plan/views/maintenance-policy';
import { mistakeCrystalType } from './mistake-crystal-def.ts';
import type { ResearchPace } from './research.ts';

export type ResearchChanges = readonly { readonly factType: string; readonly kind: string }[];
const events = new Map<string, MaintenanceEventTrigger>([
  ['capture.source', 'material_ingested'], ['activity.textMaterial', 'material_ingested'], [workbookAttemptType, 'paper_submitted'],
  ['activity.classroom', 'classroom_ended'], ['activity.classroomSession', 'classroom_ended'], ['plan.rule', 'campaign_shifted'],
]);
const competitionTypes = new Set([workbookAttemptType, workbookFormalAssessmentType, 'learner.evaluation', 'learner.misconception', mistakeCrystalType]);
export const triggersModelCompetition = (changes: ResearchChanges) =>
  changes.some(change => change.kind !== 'retract' && competitionTypes.has(change.factType));

export function classifyMaintenanceEventFromChanges(changes: ResearchChanges): MaintenanceEventTrigger | null {
  let first: MaintenanceEventTrigger | undefined;
  for (const { factType, kind } of changes) {
    if (kind === 'retract') continue;
    if (factType === goal.type || factType === 'plan.goal') return 'goal_established';
    first ??= events.get(factType);
  }
  return first ?? null;
}

type Run = {
  ranAtMs?: number; basisDigest?: string; zeroOutputStreak?: number; failureCodes?: readonly string[]; trigger?: MaintenanceTrigger;
};
const triggers = new Set<MaintenanceTrigger>(['new_signal', 'idle_cruise', 'empty_textbook_bootstrap']);
/** 已完成的记录按结束时钟倒序传入。连续巡航可跨日，强制执行只豁免每日总次数。 */
export function summarizeMaintenanceHistory(
  rows: readonly { readonly endedTick: string | null; readonly input: unknown; readonly result: unknown }[],
  nowMs: number, timeZone: string,
) {
  const date = new Intl.DateTimeFormat('en-CA', { timeZone });
  const currentDate = date.format(nowMs);
  const last = rows[0]?.result as Run | undefined;
  let runsToday = 0, idleRunsToday = 0, consecutiveIdleRuns = 0;
  for (const [index, row] of rows.entries()) {
    const run = row.result as Run | undefined;
    const idle = run?.trigger === 'idle_cruise';
    if (idle && consecutiveIdleRuns === index) consecutiveIdleRuns++;
    if (typeof run?.ranAtMs !== 'number' || date.format(run.ranAtMs) !== currentDate) continue;
    if (!(row.input as { force?: boolean } | null)?.force) runsToday++;
    if (idle) idleRunsToday++;
  }
  return {
    currentDate, runsToday, idleRunsToday, consecutiveIdleRuns,
    lastRunAtMs: last?.ranAtMs ?? null, lastRunTick: rows[0]?.endedTick ?? null,
    lastTrigger: last?.trigger && triggers.has(last.trigger) ? last.trigger : null, lastBasisDigest: last?.basisDigest ?? null,
    zeroOutputStreak: typeof last?.zeroOutputStreak === 'number' ? last.zeroOutputStreak : 0,
    lastFailureCode: last?.failureCodes?.[0] ?? null, failureCodes: last?.failureCodes,
  };
}

export function maintenanceIntervals(force: boolean, pace?: ResearchPace) {
  if (force) return { minIntervalMs: 0, idleCooldownMs: 0, force: true };
  const multiplier = pace === 'gentle' ? 2 : 1;
  return {
    minIntervalMs: DEFAULT_MAINTENANCE_MIN_INTERVAL_MS * multiplier,
    idleCooldownMs: DEFAULT_MAINTENANCE_IDLE_COOLDOWN_MS * (pace === 'active' ? 0.5 : multiplier),
  };
}

function attemptDurations(snapshots: Iterable<FactSnapshot>) {
  const durations = new Map<string, { ms: number; attempt: FactSnapshot }[]>();
  for (const attempt of snapshots) {
    const { type, value } = attempt;
    if (type !== workbookAttemptType) continue;
    const { paper, pacing, effectiveDurationMs: total } = value as Record<string, unknown>;
    const questions = asRecords(recordAt(paper)?.questions);
    const sources = new Map<string, string[]>();
    for (const q of questions) {
      const source = recordAt(q, 'sourceQuestionRef')?.id;
      if (typeof q.id === 'string' && typeof source === 'string') pushToMap(sources, q.id, source);
    }
    const items = recordAt(pacing)?.items;
    if (Array.isArray(items) && items.length) {
      for (const { questionId, effectiveDurationMs } of items) {
        if (typeof effectiveDurationMs !== 'number') continue;
        for (const id of new Set(sources.get(String(questionId)))) pushToMap(durations, id, { ms: effectiveDurationMs, attempt });
      }
    } else if (typeof total === 'number') {
      for (const id of new Set([...sources.values()].flat())) pushToMap(durations, id, { ms: total / questions.length, attempt });
    }
  }
  return durations;
}

/** 仅消费同一次授权快照。自动维护要求显式 teaching，手动维护复用宿主核对过的教学 ID。 */
export function* gardenQuestionCandidates(snapshots: ReadonlyMap<string, FactSnapshot>, forcedTeachingIds?: ReadonlySet<string>) {
  const durations = tryOr(() => attemptDurations(snapshots.values()));
  if (!durations) return;
  for (const { type, ref, accessEpoch, purpose, value } of snapshots.values()) {
    if (type !== assetType || (forcedTeachingIds ? !forcedTeachingIds.has(ref.id) : !purpose.includes('teaching'))) continue;
    const asset = tryOr(() => parseAsset(value));
    if (asset?.kind !== 'question') continue;
    const prompt = questionPrompt(asset);
    const observations = durations.get(ref.id);
    if (prompt.trim()) yield {
      ref, accessEpoch, purpose, asset, prompt, samples: observations?.map(row => row.ms),
      sampleAttempts: observations?.map(row => row.attempt),
    };
  }
}
