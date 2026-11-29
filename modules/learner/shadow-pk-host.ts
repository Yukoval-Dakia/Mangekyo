import type { ReadTransaction } from '@mangekyo/kernel';
import { summarizeRetentionReplay } from './retention-replay.ts';
import {
  evaluateShadowCalibrationPk, evaluateShadowCalibrationPkFromCases,
  type RetentionReplayCases, type RetentionReplaySummary, type ShadowCalibrationPkReport, type ShadowHardGates,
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

type ReplayCaseRow = RetentionReplayCases[number];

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

function readExplicitHardGates(raw: unknown): ShadowHardGates | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const g = raw as Record<string, unknown>;
  const ok = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0;
  if (ok(g.tristateMislabelCount) && ok(g.assistedContaminationCount) && ok(g.f37DriftCount)) {
    return {
      tristateMislabelCount: g.tristateMislabelCount,
      assistedContaminationCount: g.assistedContaminationCount,
      f37DriftCount: g.f37DriftCount,
    };
  }
  return undefined;
}

function isReplayCaseRow(raw: unknown): raw is ReplayCaseRow {
  if (!raw || typeof raw !== 'object') return false;
  const row = raw as Record<string, unknown>;
  return typeof row.forecastId === 'string' && row.forecastId.length > 0 &&
    typeof row.recorded === 'object' && row.recorded !== null &&
    typeof row.shadow === 'object' && row.shadow !== null &&
    typeof row.baseline === 'object' && row.baseline !== null;
}

function isEligibleCaseRow(row: ReplayCaseRow): boolean {
  const status = row.recorded?.status;
  return (status === 'matched' || status === 'missed' || status === 'observed') &&
    row.exposure === 'independent' &&
    row.observed !== null &&
    row.observed !== 'unknown';
}

function dedupeReportCases(rows: readonly ReplayCaseRow[]): readonly ReplayCaseRow[] {
  const byId = new Map<string, ReplayCaseRow>();
  for (const row of rows) {
    const prior = byId.get(row.forecastId);
    if (!prior || (!isEligibleCaseRow(prior) && isEligibleCaseRow(row))) {
      byId.set(row.forecastId, row);
    }
  }
  return [...byId.values()];
}

/** List newest satisfied shadow comparison keys so pending/failed rows cannot starve older valid runs. */
export async function listSatisfiedShadowComparisonKeys(
  tx: ReadTransaction, slotType: string, limit = 128,
): Promise<readonly string[]> {
  const { rows } = await tx.query<{ slot_key: string }>(
    `SELECT s.slot_key FROM slot_state s
       JOIN work w ON (w.learner_id,w.slot_type,w.slot_key)=(s.learner_id,s.slot_type,s.slot_key)
      WHERE s.learner_id=$1 AND s.slot_type=$2 AND w.state='satisfied'
      ORDER BY s.changed_tick DESC LIMIT $3`,
    [tx.learner, slotType, limit]);
  return rows.map(row => row.slot_key);
}

/**
 * Aggregate deduplicated replay cases across newest satisfied shadow comparisons sharing the same
 * shadow method without holding an outer DB transaction open. Falls back cleanly to legacy
 * summary-only comparison payloads when no case array is present.
 */
export async function readShadowCalibrationPkFromKeys(
  keys: readonly string[], readComparison: ShadowComparisonGet,
): Promise<ShadowCalibrationPkHostReport> {
  let hasCaseReports = false;
  let targetShadowMethod: string | null = null;
  let anchorRawMethod: unknown;
  let recordedMethod: string | null = null;
  const casesByForecastId = new Map<string, ReplayCaseRow>();
  let allContributingAudited = true;
  let tristateMislabelCount = 0;
  let assistedContaminationCount = 0;
  let f37DriftCount = 0;

  for (const key of keys) {
    let comparison;
    try { comparison = await readComparison(key); }
    catch { continue; }
    if (comparison?.state !== 'complete' || comparison.value === undefined || comparison.value === null || typeof comparison.value !== 'object') {
      continue;
    }
    const value = comparison.value as RetentionReplaySummary & {
      readonly method?: unknown;
      readonly shadowMethod?: unknown;
      readonly cases?: unknown;
      readonly hardGates?: unknown;
    };
    const explicitGates = readExplicitHardGates(value.hardGates);

    if (!Array.isArray(value.cases)) {
      if (hasCaseReports) continue;
      try {
        const report = evaluateShadowCalibrationPk(value, undefined, explicitGates);
        const shadowMethod = formatMethodRef(value.method) ?? (typeof value.shadowMethod === 'string' ? value.shadowMethod : null);
        const hardGatesAudited = explicitGates !== undefined && report.shadow.eligible > 0;
        return { ...report, shadowMethod, recordedMethod: null, hardGatesAudited };
      } catch { continue; }
    }

    const validCases = dedupeReportCases(value.cases.filter(isReplayCaseRow));
    if (validCases.length === 0) continue;
    try { summarizeRetentionReplay(validCases); }
    catch { continue; }

    const shadowMethod = formatMethodRef(value.method) ??
      (typeof value.shadowMethod === 'string' && value.shadowMethod.trim() ? value.shadowMethod.trim() : null);
    if (!hasCaseReports) {
      hasCaseReports = true;
      targetShadowMethod = shadowMethod;
      anchorRawMethod = value.method;
    } else if (shadowMethod !== targetShadowMethod) {
      continue;
    }

    let added = 0;
    for (const row of validCases) {
      if (casesByForecastId.has(row.forecastId)) continue;
      casesByForecastId.set(row.forecastId, row);
      added += 1;
      if (recordedMethod === null) recordedMethod = formatMethodRef(row.recorded?.method);
    }
    if (added > 0) {
      if (!explicitGates) {
        allContributingAudited = false;
      } else {
        tristateMislabelCount += explicitGates.tristateMislabelCount;
        assistedContaminationCount += explicitGates.assistedContaminationCount;
        f37DriftCount += explicitGates.f37DriftCount;
      }
    }
  }

  if (!hasCaseReports || casesByForecastId.size === 0) return insufficient();
  const aggregatedCases = [...casesByForecastId.values()];
  const summary = {
    ...summarizeRetentionReplay(aggregatedCases),
    ...(anchorRawMethod !== undefined ? { method: anchorRawMethod } : {}),
    ...(targetShadowMethod !== null ? { shadowMethod: targetShadowMethod } : {}),
  } as RetentionReplaySummary;
  const aggregatedGates: ShadowHardGates | undefined = allContributingAudited
    ? { tristateMislabelCount, assistedContaminationCount, f37DriftCount }
    : undefined;
  const report = evaluateShadowCalibrationPk(summary, undefined, aggregatedGates);
  const hardGatesAudited = aggregatedGates !== undefined && report.shadow.eligible > 0;
  return { ...report, shadowMethod: targetShadowMethod, recordedMethod, hardGatesAudited };
}
