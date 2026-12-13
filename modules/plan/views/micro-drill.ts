import { isoDayAt } from './today-extras.ts';

export type MicroDrillKind =
  | 'strategy_selection'
  | 'first_step'
  | 'partial_relay'
  | 'dual_source'
  | 'predict_verify'
  | 'sensory_anchor'
  | 'blind_diff'
  | 'fault_microcard';

export type MicroDrillOutcome = 'correct' | 'partial' | 'incorrect' | 'unknown';

export type MicroDrillProgressRecord = {
  readonly kind: MicroDrillKind;
  readonly taskId: string;
  readonly day: string;
  readonly recordedAt?: string;
  readonly outcome: MicroDrillOutcome;
  readonly diagnosedStage?: string;
  readonly conceptId?: string;
};

const MICRO_DRILL_MARKER = '[micro-drill:v1] ';
const RECOGNIZED_KINDS = new Set<string>([
  'strategy_selection',
  'first_step',
  'partial_relay',
  'dual_source',
  'predict_verify',
  'sensory_anchor',
  'blind_diff',
  'fault_microcard',
]);
const ALL_CATALOG_TASK_IDS = new Set<string>([
  'drill-a2-domain',
  'drill-a2-incline-friction',
  'drill-a3-charge',
  'drill-a3-induction-step',
  'drill-a5-temp-scope',
  'drill-a5-archive-conflict',
  'drill-a6-clamp',
  'drill-a6-shortcircuit',
  'drill-a7-feoh2',
  'drill-a7-biuret',
  'drill-a7-normal-force',
  'drill-a8-sqrt-range',
  'drill-a8-log-ineq',
]);
const PERSONAL_TASK_ID_RE = /^personal:(?:a2|a3):[A-Za-z0-9:_-]{3,180}$/;
const DRIP_TASK_ID_RE = /^drip:[A-Za-z0-9:_-]{3,190}$/;

function isRecognizedMicroDrillTaskId(kind: string, taskId: string): boolean {
  if (kind === 'strategy_selection') return /^strategy:[0-9A-HJKMNP-TV-Z]{26}$/.test(taskId);
  if (kind === 'fault_microcard') return DRIP_TASK_ID_RE.test(taskId);
  return ALL_CATALOG_TASK_IDS.has(taskId) || PERSONAL_TASK_ID_RE.test(taskId);
}

export function microDrillDayFor(nowIso: string, rawTimeZone?: string | null): string {
  const tz = typeof rawTimeZone === 'string' && rawTimeZone.trim().length > 0 ? rawTimeZone.trim() : 'Asia/Shanghai';
  return isoDayAt(nowIso, tz) ?? isoDayAt(nowIso, 'Asia/Shanghai') ?? nowIso.slice(0, 10);
}

export function parseMicroDrillStudyRecord(text: string): MicroDrillProgressRecord | null {
  const idx = text.lastIndexOf(MICRO_DRILL_MARKER);
  if (idx < 0) return null;
  const line = text.slice(idx + MICRO_DRILL_MARKER.length).split('\n', 1)[0]?.trim();
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (
      typeof parsed.kind !== 'string' ||
      !RECOGNIZED_KINDS.has(parsed.kind) ||
      typeof parsed.taskId !== 'string' ||
      !isRecognizedMicroDrillTaskId(parsed.kind, parsed.taskId) ||
      typeof parsed.day !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(parsed.day) ||
      (parsed.outcome !== 'correct' &&
        parsed.outcome !== 'partial' &&
        parsed.outcome !== 'incorrect' &&
        parsed.outcome !== 'unknown')
    ) {
      return null;
    }
    return {
      kind: parsed.kind as MicroDrillKind,
      taskId: parsed.taskId,
      day: parsed.day,
      ...(typeof parsed.recordedAt === 'string' && parsed.recordedAt.trim()
        ? { recordedAt: parsed.recordedAt.trim() }
        : {}),
      outcome: parsed.outcome,
      ...(typeof parsed.diagnosedStage === 'string' && parsed.diagnosedStage.trim()
        ? { diagnosedStage: parsed.diagnosedStage.trim() }
        : {}),
      ...(typeof parsed.conceptId === 'string' && parsed.conceptId.trim()
        ? { conceptId: parsed.conceptId.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export function countStabilizedMicrocardsByDrip(
  records: readonly MicroDrillProgressRecord[],
): ReadonlyMap<string, number> {
  const latest = new Map<string, { readonly stamp: string; readonly outcome: MicroDrillOutcome }>();
  for (const record of records) {
    if (record.kind !== 'fault_microcard' || !record.taskId.startsWith('drip:')) continue;
    const stamp = record.recordedAt ?? record.day;
    const prev = latest.get(record.taskId);
    if (!prev || stamp >= prev.stamp) {
      latest.set(record.taskId, { stamp, outcome: record.outcome });
    }
  }
  const counts = new Map<string, number>();
  for (const [dripId, state] of latest) {
    if (state.outcome === 'correct') counts.set(dripId, 1);
  }
  return counts;
}
