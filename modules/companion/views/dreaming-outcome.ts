import type { Json, Revision } from '@mangekyo/kernel';
import { isNonEmptyStr, isNonNegInt, optionalRev, requireObj, toJson } from './faculty-parse.ts';

export const dreamingOutcomeType = 'companion.dreamingOutcome';
export const recordDreamingOutcomeCommand = 'companion.recordDreamingOutcome';
export const MAX_DREAMING_OUTCOME_WINDOW = 40;

export type DreamingOutcomeRecord = {
  readonly atMs: number; readonly failed: boolean; readonly wroteFactCount: number; readonly netReduction: number;
};
export type DreamingOutcomeState = { readonly outcomes: readonly DreamingOutcomeRecord[]; readonly outcomeVersion: 1 };
export type RecordDreamingOutcomeInput = { readonly id: string; readonly record: DreamingOutcomeRecord; readonly existingRev?: Revision };

function parseRecord(raw: Record<string, unknown> | undefined): DreamingOutcomeRecord | null {
  if (!raw || !isNonNegInt(raw.atMs) || typeof raw.failed !== 'boolean') return null;
  return {
    atMs: raw.atMs,
    failed: raw.failed,
    wroteFactCount: isNonNegInt(raw.wroteFactCount) ? raw.wroteFactCount : 0,
    netReduction: typeof raw.netReduction === 'number' && Number.isFinite(raw.netReduction) ? raw.netReduction : 0,
  };
}

export function dreamingOutcomeState(value: unknown): DreamingOutcomeState {
  const raw = requireObj(value, 'Dreaming 状态格式无效。');
  const outcomes = Array.isArray(raw.outcomes)
    ? raw.outcomes.slice(-MAX_DREAMING_OUTCOME_WINDOW).flatMap(item => {
      const parsed = typeof item === 'object' && item !== null ? parseRecord(item as Record<string, unknown>) : null;
      return parsed ? [parsed] : [];
    }) : [];
  return { outcomes, outcomeVersion: 1 };
}

export function appendDreamingOutcome(state: DreamingOutcomeState, record: DreamingOutcomeRecord): DreamingOutcomeState {
  return { outcomes: [...state.outcomes, record].slice(-MAX_DREAMING_OUTCOME_WINDOW), outcomeVersion: 1 };
}

export function parseRecordDreamingOutcomeInput(value: unknown): RecordDreamingOutcomeInput {
  const raw = requireObj(value, 'Dreaming 记录指令格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  if (!id) throw new Error('Dreaming 记录缺少稳定标识。');
  const record = parseRecord(raw.record as Record<string, unknown> | undefined);
  if (!record) throw new Error('Dreaming 记录缺少结算字段。');
  const existingRev = optionalRev(raw.existingRev);
  return { id, record, ...(existingRev !== undefined ? { existingRev } : {}) };
}

export const serializeDreamingOutcomeState: (state: DreamingOutcomeState) => Json = toJson;
