import type { Json, Revision } from '@mangekyo/kernel';

export const dreamingOutcomeType = 'companion.dreamingOutcome';
export const recordDreamingOutcomeCommand = 'companion.recordDreamingOutcome';

/** One settled dreaming cycle observation. `atMs` ordering is monotonic per appended entry. */
export type DreamingOutcomeRecord = {
  readonly atMs: number;
  readonly failed: boolean;
  readonly wroteFactCount: number;
  readonly netReduction: number;
};

/**
 * Bounded rolling window of dreaming cycle outcomes. Both circuits read this:
 * two consecutive zero-effect cycles trip the writeback breaker; three consecutive
 * hard failures trip the failure breaker. Bounded at 40 entries so the fact never grows.
 */
export type DreamingOutcomeState = {
  readonly outcomes: readonly DreamingOutcomeRecord[];
  readonly outcomeVersion: 1;
};

export const MAX_DREAMING_OUTCOME_WINDOW = 40;

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function dreamingOutcomeState(value: unknown): DreamingOutcomeState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Dreaming 状态格式无效。');
  const raw = value as Record<string, unknown>;
  const outcomes: DreamingOutcomeRecord[] = [];
  if (Array.isArray(raw.outcomes)) {
    for (const item of raw.outcomes.slice(-MAX_DREAMING_OUTCOME_WINDOW)) {
      if (typeof item !== 'object' || item === null) continue;
      const entry = item as Record<string, unknown>;
      if (!isNonNegativeInt(entry.atMs) || typeof entry.failed !== 'boolean') continue;
      outcomes.push({
        atMs: entry.atMs,
        failed: entry.failed,
        wroteFactCount: isNonNegativeInt(entry.wroteFactCount) ? entry.wroteFactCount : 0,
        netReduction: typeof entry.netReduction === 'number' && Number.isFinite(entry.netReduction) ? entry.netReduction : 0,
      });
    }
  }
  return { outcomes, outcomeVersion: 1 };
}

export function appendDreamingOutcome(
  state: DreamingOutcomeState,
  record: DreamingOutcomeRecord,
): DreamingOutcomeState {
  return {
    outcomes: [...state.outcomes, record].slice(-MAX_DREAMING_OUTCOME_WINDOW),
    outcomeVersion: 1,
  };
}

export type RecordDreamingOutcomeInput = {
  readonly id: string;
  readonly record: DreamingOutcomeRecord;
  readonly existingRev?: Revision;
};

export function parseRecordDreamingOutcomeInput(value: unknown): RecordDreamingOutcomeInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Dreaming 记录指令格式无效。');
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) throw new Error('Dreaming 记录缺少稳定标识。');
  const recordRaw = raw.record as Record<string, unknown> | undefined;
  if (!recordRaw || !isNonNegativeInt(recordRaw.atMs) || typeof recordRaw.failed !== 'boolean') {
    throw new Error('Dreaming 记录缺少结算字段。');
  }
  const existingRev = typeof raw.existingRev === 'number' && Number.isSafeInteger(raw.existingRev) && raw.existingRev > 0
    ? raw.existingRev
    : undefined;
  return {
    id,
    record: {
      atMs: recordRaw.atMs,
      failed: recordRaw.failed,
      wroteFactCount: isNonNegativeInt(recordRaw.wroteFactCount) ? recordRaw.wroteFactCount : 0,
      netReduction: typeof recordRaw.netReduction === 'number' && Number.isFinite(recordRaw.netReduction) ? recordRaw.netReduction : 0,
    },
    ...(existingRev !== undefined ? { existingRev: existingRev as Revision } : {}),
  };
}

export function serializeDreamingOutcomeState(state: DreamingOutcomeState): Json {
  return JSON.parse(JSON.stringify(state)) as Json;
}
