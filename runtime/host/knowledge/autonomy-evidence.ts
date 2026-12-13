import {
  parseManifest, readCurrentValueDerivations, revalidateManifest, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { manifestValidFor } from '../core/read-support.ts';
import { forecastType, type RetentionForecast } from '@mangekyo/module-learner/views/retention';

export async function readAutonomyEvidence(tx: ReadTransaction, purpose?: 'teaching') {
  const rawForecasts = await readCurrentValueDerivations<RetentionForecast>(tx, forecastType, 40);
  const validForecasts: RetentionForecast[] = [];
  for (const row of rawForecasts) {
    if (row.value.kind !== 'value') continue;
    const { method } = row.value.value;
    if (`${method.id}@${method.version}` !== 'cognition@6.1' && !row.deriver.includes('cognition@6.1')) continue;
    const manifest = parseManifest(row.manifest);
    const valid = purpose
      ? await manifestValidFor(tx, manifest, purpose, true).catch(() => false)
      : (await revalidateManifest(tx, manifest).catch(() => null))?.kind === 'valid';
    if (valid) validForecasts.push(row.value.value);
  }
  const indepObs = new Map<string, { at: string; result: 'correct' | 'incorrect' }>();
  for (const fc of validForecasts) {
    for (const obs of fc.input.observations ?? []) {
      if (obs.exposure.kind !== 'independent' || (obs.result !== 'correct' && obs.result !== 'incorrect')) continue;
      const key = `${obs.submission.id}:${obs.submission.rev}:${fc.input.target.itemId}`;
      if (!indepObs.has(key)) indepObs.set(key, { at: obs.submittedAt, result: obs.result });
    }
  }
  const sortedObs = [...indepObs.values()].sort((a, b) => a.at.localeCompare(b.at));
  const runLength = (target: 'correct' | 'incorrect') =>
    sortedObs.length - 1 - sortedObs.findLastIndex(o => o.result !== target);
  let streak = runLength('correct');
  const consecutiveFailures = runLength('incorrect');
  const recent = sortedObs.slice(-12);
  let recentCount = recent.length;
  let recentAccuracy = recentCount > 0 ? recent.filter(o => o.result === 'correct').length / recentCount : 0;

  if (recentCount === 0 && validForecasts.length > 0) {
    const probs = validForecasts.flatMap(fc =>
      fc.estimate.kind === 'probabilistic' && (fc.estimate.controlState?.n_indep ?? 0) > 0
        ? [{ n: fc.estimate.controlState!.n_indep, p: fc.estimate.masteryProb ?? fc.estimate.probability }]
        : [],
    );
    if (probs.length > 0) {
      recentCount = probs.reduce((sum, item) => sum + item.n, 0);
      recentAccuracy = probs.reduce((sum, item) => sum + item.p, 0) / probs.length;
      if (recentAccuracy >= 0.75) streak = Math.min(recentCount, Math.round(recentCount * recentAccuracy));
    }
  }

  return { validForecasts, streak, recentAccuracy, recentCount, consecutiveFailures };
}
