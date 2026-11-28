import type { ReadTransaction } from '@mangekyo/kernel';
import {
  evaluateShadowCalibrationPk, evaluateShadowCalibrationPkFromCases,
  type RetentionReplaySummary, type ShadowCalibrationPkReport,
} from './shadow-calibration-pk.ts';

/**
 * Read-only host projection for the shadow-calibration PK. Candidate keys are fetched in a short
 * snapshot (filtered to `work.state = 'satisfied'`), then evaluated outside that DB transaction via
 * the authorized comparison reader so there are never nested connections or pool deadlocks.
 */

export type ShadowComparisonGet = (key: string) => Promise<{
  readonly state: string; readonly value?: unknown;
}>;

export type ShadowCalibrationPkHostReport = ShadowCalibrationPkReport & {
  readonly shadowMethod: string | null;
  readonly recordedMethod: string | null;
  readonly hardGatesAudited: boolean;
};

const insufficient = (): ShadowCalibrationPkHostReport => ({
  ...evaluateShadowCalibrationPkFromCases([]),
  shadowMethod: null,
  recordedMethod: null,
  hardGatesAudited: false,
});

function formatMethodRef(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const { id, version } = raw as { id?: unknown; version?: unknown };
  return typeof id === 'string' && id.trim() && typeof version === 'string' && version.trim()
    ? `${id.trim()}@${version.trim()}`
    : null;
}

function readExplicitHardGates(raw: unknown) {
  if (!raw || typeof raw !== 'object') return undefined;
  const g = raw as Record<string, unknown>;
  const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (ok(g.tristateMislabelCount) && ok(g.assistedContaminationCount) && ok(g.f37DriftCount)) {
    return {
      tristateMislabelCount: g.tristateMislabelCount,
      assistedContaminationCount: g.assistedContaminationCount,
      f37DriftCount: g.f37DriftCount,
    };
  }
  return undefined;
}

/** List newest satisfied shadow comparison keys so pending/failed rows cannot starve older valid runs. */
export async function listSatisfiedShadowComparisonKeys(
  tx: ReadTransaction, slotType: string, limit = 64,
): Promise<readonly string[]> {
  const { rows } = await tx.query<{ slot_key: string }>(
    `SELECT s.slot_key FROM slot_state s
       JOIN work w ON (w.learner_id,w.slot_type,w.slot_key)=(s.learner_id,s.slot_type,s.slot_key)
      WHERE s.learner_id=$1 AND s.slot_type=$2 AND w.state='satisfied'
      ORDER BY s.changed_tick DESC LIMIT $3`,
    [tx.learner, slotType, limit]);
  return rows.map(row => row.slot_key);
}

/** Evaluate the newest still-valid shadow comparison without holding an outer DB transaction open. */
export async function readShadowCalibrationPkFromKeys(
  keys: readonly string[], readComparison: ShadowComparisonGet,
): Promise<ShadowCalibrationPkHostReport> {
  for (const key of keys) {
    let comparison;
    try { comparison = await readComparison(key); }
    catch { continue; }
    if (comparison?.state !== 'complete' || comparison.value === undefined || comparison.value === null) continue;
    try {
      const value = comparison.value as RetentionReplaySummary & {
        readonly method?: unknown;
        readonly cases?: readonly { readonly recorded?: { readonly method?: unknown } }[];
        readonly hardGates?: unknown;
      };
      const explicitGates = readExplicitHardGates(value.hardGates);
      const report = evaluateShadowCalibrationPk(value, undefined, explicitGates);
      const shadowMethod = formatMethodRef(value.method);
      const recordedMethod = formatMethodRef(value.cases?.[0]?.recorded?.method);
      const hardGatesAudited = explicitGates !== undefined && report.shadow.eligible > 0;
      return { ...report, shadowMethod, recordedMethod, hardGatesAudited };
    }
    catch { continue; }
  }
  return insufficient();
}
