import { isNonNegInt } from '../shared/values.ts';

type DreamingOutcomeRecord = {
  readonly atMs: number; readonly failed: boolean; readonly wroteFactCount: number; readonly netReduction: number;
};

export function dreamingRecord(raw: Record<string, unknown> | undefined): DreamingOutcomeRecord | null {
  if (!raw || !isNonNegInt(raw.atMs) || typeof raw.failed !== 'boolean') return null;
  return {
    atMs: raw.atMs,
    failed: raw.failed,
    wroteFactCount: isNonNegInt(raw.wroteFactCount) ? raw.wroteFactCount : 0,
    netReduction: typeof raw.netReduction === 'number' && Number.isFinite(raw.netReduction) ? raw.netReduction : 0,
  };
}
