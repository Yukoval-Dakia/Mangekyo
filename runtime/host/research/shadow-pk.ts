import { listWorkRows, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { summarizeRetentionReplay } from '@mangekyo/module-learner/views/retention-replay';
import {
  evaluateShadowCalibrationPk,
  evaluateShadowCalibrationPkFromCases,
  type RetentionReplayCases,
  type RetentionReplaySummary,
  type ShadowCalibrationPkReport,
  type ShadowHardGates,
} from '@mangekyo/module-learner/views/shadow-calibration-pk';
import { isRecord, trySync } from './research-shared.ts';

export type ShadowComparisonGet = (key: string) => Promise<{ readonly state: string; readonly value?: unknown }>;
export type ShadowCalibrationPkHostReport = ShadowCalibrationPkReport & {
  readonly shadowMethod: string | null;
  readonly recordedMethod: string | null;
  readonly hardGatesAudited: boolean;
};

type ReplayCaseRow = RetentionReplayCases[number];
const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const formatMethodRef = (raw: unknown): string | null =>
  isRecord(raw) && typeof raw.id === 'string' && raw.id.trim() && typeof raw.version === 'string' && raw.version.trim()
    ? `${raw.id.trim()}@${raw.version.trim()}`
    : null;
const readExplicitHardGates = (raw: unknown): ShadowHardGates | undefined =>
  isRecord(raw) && nonNegInt(raw.tristateMislabelCount) && nonNegInt(raw.assistedContaminationCount) && nonNegInt(raw.f37DriftCount)
    ? {
        tristateMislabelCount: raw.tristateMislabelCount,
        assistedContaminationCount: raw.assistedContaminationCount,
        f37DriftCount: raw.f37DriftCount,
      }
    : undefined;
const isReplayCaseRow = (raw: unknown): raw is ReplayCaseRow =>
  isRecord(raw) &&
  typeof raw.forecastId === 'string' &&
  raw.forecastId.length > 0 &&
  isRecord(raw.recorded) &&
  isRecord(raw.shadow) &&
  isRecord(raw.baseline);
const isEligibleCaseRow = (row: ReplayCaseRow): boolean =>
  ['matched', 'missed', 'observed'].includes(String(row.recorded?.status)) &&
  row.exposure === 'independent' &&
  row.observed !== null &&
  row.observed !== 'unknown';

function dedupeReportCases(rows: readonly ReplayCaseRow[]): readonly ReplayCaseRow[] {
  const byId = new Map<string, ReplayCaseRow>();
  for (const row of rows) {
    const prior = byId.get(row.forecastId);
    if (!prior || (!isEligibleCaseRow(prior) && isEligibleCaseRow(row))) byId.set(row.forecastId, row);
  }
  return [...byId.values()];
}

export async function listSatisfiedShadowComparisonKeys(tx: ReadTransaction, slotType: string, limit = 128): Promise<readonly string[]> {
  const rows = await listWorkRows(tx, { slotTypes: [slotType], states: ['satisfied'], order: 'slot_changed_desc', limit });
  return rows.filter(row => row.slotChangedTick !== null).map(row => row.slotKey);
}

export async function readShadowCalibrationPkFromKeys(
  keys: readonly string[],
  readComparison: ShadowComparisonGet,
): Promise<ShadowCalibrationPkHostReport> {
  let hasCaseReports = false;
  let targetShadowMethod: string | null = null;
  let anchorRawMethod: unknown;
  let recordedMethod: string | null = null;
  let allContributingAudited = true;
  const casesByForecastId = new Map<string, ReplayCaseRow>();
  const gates = { tristateMislabelCount: 0, assistedContaminationCount: 0, f37DriftCount: 0 };

  for (const key of keys) {
    const comparison = await readComparison(key).catch(() => undefined);
    if (comparison?.state !== 'complete' || !isRecord(comparison.value)) continue;
    const value = comparison.value as RetentionReplaySummary & {
      readonly method?: unknown;
      readonly shadowMethod?: unknown;
      readonly cases?: unknown;
      readonly hardGates?: unknown;
    };
    const explicitGates = readExplicitHardGates(value.hardGates);

    if (!Array.isArray(value.cases)) {
      if (hasCaseReports) continue;
      const report = trySync(() => evaluateShadowCalibrationPk(value, undefined, explicitGates));
      if (!report) continue;
      const shadowMethod = formatMethodRef(value.method) ?? (typeof value.shadowMethod === 'string' ? value.shadowMethod : null);
      return { ...report, shadowMethod, recordedMethod: null, hardGatesAudited: explicitGates !== undefined && report.shadow.eligible > 0 };
    }

    const validCases = dedupeReportCases(value.cases.filter(isReplayCaseRow));
    if (!validCases.length || !trySync(() => summarizeRetentionReplay(validCases))) continue;

    const shadowMethod =
      formatMethodRef(value.method) ??
      (typeof value.shadowMethod === 'string' && value.shadowMethod.trim() ? value.shadowMethod.trim() : null);
    if (!hasCaseReports) {
      hasCaseReports = true;
      targetShadowMethod = shadowMethod;
      anchorRawMethod = value.method;
    } else if (shadowMethod !== targetShadowMethod) continue;

    let added = 0;
    for (const row of validCases) {
      if (casesByForecastId.has(row.forecastId)) continue;
      casesByForecastId.set(row.forecastId, row);
      added += 1;
      recordedMethod ??= formatMethodRef(row.recorded?.method);
    }
    if (added > 0) {
      if (!explicitGates) allContributingAudited = false;
      else {
        gates.tristateMislabelCount += explicitGates.tristateMislabelCount;
        gates.assistedContaminationCount += explicitGates.assistedContaminationCount;
        gates.f37DriftCount += explicitGates.f37DriftCount;
      }
    }
  }

  if (!hasCaseReports || !casesByForecastId.size) {
    return { ...evaluateShadowCalibrationPkFromCases([]), shadowMethod: null, recordedMethod: null, hardGatesAudited: false };
  }
  const summary = {
    ...summarizeRetentionReplay([...casesByForecastId.values()]),
    ...(anchorRawMethod !== undefined ? { method: anchorRawMethod } : {}),
    ...(targetShadowMethod !== null ? { shadowMethod: targetShadowMethod } : {}),
  } as RetentionReplaySummary;
  const aggregatedGates = allContributingAudited ? gates : undefined;
  const report = evaluateShadowCalibrationPk(summary, undefined, aggregatedGates);
  return {
    ...report,
    shadowMethod: targetShadowMethod,
    recordedMethod,
    hardGatesAudited: aggregatedGates !== undefined && report.shadow.eligible > 0,
  };
}
