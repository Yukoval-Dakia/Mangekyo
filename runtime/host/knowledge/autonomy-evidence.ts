import {
  parseManifest, readCurrentValueDerivations, revalidateManifest, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { manifestValidFor } from '../core/read-support.ts';
import {
  forecastType, type RetentionForecast, type RetentionObservation,
} from '@mangekyo/module-learner/views/retention';

export async function readAutonomyEvidence(tx: ReadTransaction, purpose?: 'teaching') {
  const rawForecasts = await readCurrentValueDerivations<RetentionForecast>(tx, forecastType, 40);
  const validForecasts: RetentionForecast[] = [];
  for (const row of rawForecasts) {
    if (row.value.kind !== 'value') continue;
    const { method } = row.value.value;
    // predict.forecast 也持有考试区间，只有保持预测带 method 和题位历史。
    if (!method || (`${method.id}@${method.version}` !== 'cognition@6.1' &&
        !row.deriver.includes('cognition@6.1'))) continue;
    const manifest = parseManifest(row.manifest);
    const valid = purpose
      ? await manifestValidFor(tx, manifest, purpose, true).catch(() => false)
      : (await revalidateManifest(tx, manifest).catch(() => null))?.kind === 'valid';
    if (valid) validForecasts.push(row.value.value);
  }
  return { validForecasts, ...summarizeAutonomyEvidence(validForecasts) };
}

type AttemptHistory = { target: { itemId: string }; observations: readonly RetentionObservation[] };

export function summarizeAutonomyEvidence(forecasts: readonly { input: AttemptHistory }[]) {
  const attempts = new Map<string, { rev: number; at: number; result: RetentionObservation['result'] }>();
  for (const { input } of forecasts) {
    for (const obs of input.observations ?? []) {
      const { id, rev } = obs.submission;
      const key = JSON.stringify([id, input.target.itemId]);
      const at = Date.parse(obs.submittedAt);
      const result = obs.exposure.kind === 'independent' && Number.isFinite(at) ? obs.result : 'unknown';
      const prior = attempts.get(key);
      if (!prior || rev > prior.rev) attempts.set(key, { rev, at, result });
      else if (rev === prior.rev && (prior.at !== at || prior.result !== result)) prior.result = 'unknown';
    }
  }

  const sorted = [...attempts.values()].filter(o => o.result !== 'unknown').sort((a, b) => b.at - a.at);
  // 同刻正误并列时，只认严格晚于最后一次相反结果的作答。最近窗口也保留边界处的并列项。
  const runLength = (target: 'correct' | 'incorrect') => {
    const lastBreak = sorted.find(o => o.result !== target);
    return lastBreak ? sorted.filter(o => o.at > lastBreak.at).length : sorted.length;
  };
  const recent = sorted.filter(o => o.at >= (sorted[11]?.at ?? -Infinity));
  const correct = runLength('correct');
  return {
    streak: correct >= 2 ? correct : 0,
    consecutiveFailures: runLength('incorrect'),
    recentCount: recent.length,
    recentAccuracy: recent.length ? recent.filter(o => o.result === 'correct').length / recent.length : 0,
  };
}
