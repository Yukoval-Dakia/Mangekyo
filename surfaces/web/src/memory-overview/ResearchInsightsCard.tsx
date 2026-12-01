import { useEffect, useState } from 'react';
import type { ExamPacingReviewWire } from '@mangekyo/kernel';
import { api } from '../api';

function readStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === 'string' ? val : '';
}

/** 简洁的答题时间复盘：仅在有真实配速数据时展示，无数据整卡不渲染。 */
export function ResearchInsightsCard() {
  const [pacing, setPacing] = useState<ExamPacingReviewWire | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void api<ExamPacingReviewWire>('/papers/exam-pacing', { signal: controller.signal, cache: 'no-store' })
      .then(data => { if (!controller.signal.aborted) setPacing(data); })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  if (!pacing || pacing.status !== 'ready' || pacing.observedAttemptCount <= 0) return null;

  const bottleneck = (pacing.bottleneckItems ?? [])
    .map(raw => readStr(raw as Record<string, unknown>, 'summaryLabel'))
    .filter(Boolean)
    .slice(0, 2);
  const positive = (pacing.positiveStrategyExamples ?? [])
    .map(raw => readStr(raw as Record<string, unknown>, 'summaryLabel'))
    .filter(Boolean)
    .slice(0, 1);

  return (
    <section className="calibration-card" aria-labelledby="research-insights-title">
      <div className="subhead">
        <h2 id="research-insights-title">答题时间复盘</h2>
      </div>
      <div className="calibration-summary">
        <p>
          {pacing.headline}
          {typeof pacing.observedAttemptCount === 'number' && pacing.observedAttemptCount > 0
            ? `（基于最近 ${pacing.observedAttemptCount} 次可比作答）`
            : ''}
        </p>
        {bottleneck.length > 0 && (
          <ul className="calibration-list">
            {bottleneck.map((summary, index) => (
              <li key={`bottleneck-${index}`}>
                <div><strong>最耗时</strong><p>{summary}</p></div>
              </li>
            ))}
            {positive.map((summary, index) => (
              <li key={`positive-${index}`}>
                <div><strong>做得好的地方</strong><p>{summary}</p></div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
