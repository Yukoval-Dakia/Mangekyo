import { listWorkRows, type ReadTransaction } from '@mangekyo/kernel/host-api';
import {
  isReplayObservationId, selectReplayCases, summarizeRetentionReplay,
} from '@mangekyo/module-learner/views/retention-replay';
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
  isReplayObservationId(raw.observationId) &&
  isRecord(raw.recorded) &&
  isRecord(raw.shadow) &&
  isRecord(raw.baseline);

export async function listSatisfiedShadowComparisonKeys(tx: ReadTransaction, slotType: string, limit = 128): Promise<readonly string[]> {
  const rows = await listWorkRows(tx, { slotTypes: [slotType], states: ['satisfied'], order: 'slot_changed_desc', limit });
  return rows.filter(row => row.slotChangedTick !== null).map(row => row.slotKey);
}

export async function readShadowCalibrationPkFromKeys(
  keys: readonly string[],
  readComparison: ShadowComparisonGet,
): Promise<ShadowCalibrationPkHostReport> {
  let targetShadowMethod: string | null = null;
  let anchorRawMethod: unknown;
  const rows: (ReplayCaseRow & { reportIndex: number })[] = [];
  const reportsWithInvalidIds = new Map<string | null, unknown[]>();
  const audits: (ShadowHardGates | undefined)[] = [];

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
      if (rows.length) continue;
      const report = trySync(() => evaluateShadowCalibrationPk(value, undefined, explicitGates));
      if (!report) continue;
      const shadowMethod = formatMethodRef(value.method) ?? (typeof value.shadowMethod === 'string' ? value.shadowMethod : null);
      return { ...report, shadowMethod, recordedMethod: null, hardGatesAudited: explicitGates !== undefined && report.shadow.eligible > 0 };
    }

    const shadowMethod =
      formatMethodRef(value.method) ??
      (typeof value.shadowMethod === 'string' && value.shadowMethod.trim() ? value.shadowMethod.trim() : null);
    // 评分只用有效行，但同一候选的任一原始报告缺少后测标识时，仍交由单报告规则拒绝晋级。
    if (value.cases.some(row => !isReplayObservationId(row?.observationId))) {
      reportsWithInvalidIds.set(shadowMethod, value.cases);
    }
    const validCases = value.cases.filter(isReplayCaseRow);
    if (!validCases.length || !trySync(() => summarizeRetentionReplay(validCases))) continue;

    if (!rows.length) {
      targetShadowMethod = shadowMethod;
      anchorRawMethod = value.method;
    } else if (shadowMethod !== targetShadowMethod) continue;

    const reportIndex = audits.length;
    audits.push(explicitGates);
    for (const row of validCases) {
      rows.push({ ...row, reportIndex });
    }
  }

  // 跨报告先核对同一后测的结果，重复预测仍以最新报告为准。
  const selected = selectReplayCases(rows, (a, b) => a.reportIndex - b.reportIndex);
  if (!selected.length) {
    return { ...evaluateShadowCalibrationPkFromCases([]), shadowMethod: null, recordedMethod: null, hardGatesAudited: false };
  }
  const gates = { tristateMislabelCount: 0, assistedContaminationCount: 0, f37DriftCount: 0 };
  let allContributingAudited = true;
  for (const index of new Set(selected.map(row => row.reportIndex))) {
    const audit = audits[index];
    if (!audit) allContributingAudited = false;
    else {
      gates.tristateMislabelCount += audit.tristateMislabelCount;
      gates.assistedContaminationCount += audit.assistedContaminationCount;
      gates.f37DriftCount += audit.f37DriftCount;
    }
  }
  const recordedMethod = selected.map(row => formatMethodRef(row.recorded.method)).find(ref => ref !== null) ?? null;
  const summary = {
    ...summarizeRetentionReplay(selected),
    cases: reportsWithInvalidIds.get(targetShadowMethod),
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
