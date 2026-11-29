import { useCallback, useEffect, useState } from 'react';
import type { ExamPacingReviewWire, LivingMineRadarWire } from '@mangekyo/kernel';
import { api } from '../api';

type PlaybookItemView = {
  readonly strategyId: string;
  readonly title?: string;
  readonly reasonLabel?: string;
  readonly reason?: string;
};

type PlaybookBanditArmView = {
  readonly strategyId: string;
  readonly title: string;
  readonly independentSamples: number;
  readonly posteriorMean: number;
  readonly credibleInterval: readonly [number, number];
  readonly ucbScore: number;
};

type PlaybookBanditPolicyView = {
  readonly status: 'care_paused' | 'insufficient_sample' | 'explore_with_guard' | 'exploit_verified';
  readonly totalIndependentSamples: number;
  readonly totalExcludedAssistedCount: number;
  readonly recommendedArm?: PlaybookBanditArmView | null;
  readonly headline: string;
  readonly guardNote: string;
};

type PlaybookEffectivenessView = {
  readonly verifiedPlaybooks: readonly PlaybookItemView[];
  readonly demotedStrategies: readonly PlaybookItemView[];
  readonly inconclusive: readonly PlaybookItemView[];
  readonly summary: {
    readonly totalCount: number;
    readonly verifiedCount: number;
    readonly demotedCount: number;
    readonly inconclusiveCount: number;
  };
  readonly banditPolicy?: PlaybookBanditPolicyView | null;
};

type InsightsData = {
  readonly pacing: ExamPacingReviewWire | null;
  readonly radar: LivingMineRadarWire | null;
  readonly playbooks: PlaybookEffectivenessView | null;
};

function readStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === 'string' ? val : '';
}

type RadarEnvelope = LivingMineRadarWire | { readonly radar?: LivingMineRadarWire | null };

function unwrapRadar(raw: RadarEnvelope | null): LivingMineRadarWire | null {
  if (!raw || typeof raw !== 'object') return null;
  const inner = 'radar' in raw && raw.radar && typeof raw.radar === 'object' ? raw.radar : raw;
  return 'metrics' in inner && inner.metrics && typeof inner.metrics === 'object'
    ? (inner as LivingMineRadarWire)
    : null;
}

export function ResearchInsightsCard({ onNavigate }: { readonly onNavigate?: ((href: string) => void) | undefined }) {
  const [data, setData] = useState<InsightsData>({ pacing: null, radar: null, playbooks: null });
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);

  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    const opts = { signal: controller.signal, cache: 'no-store' as const };
    void Promise.allSettled([
      api<ExamPacingReviewWire>('/papers/exam-pacing', opts),
      api<RadarEnvelope>('/research/radar', opts),
      api<PlaybookEffectivenessView>('/research/playbooks/effectiveness', opts),
    ]).then(([pacingRes, radarRes, playbooksRes]) => {
      if (controller.signal.aborted) return;
      setData({
        pacing: pacingRes.status === 'fulfilled' ? pacingRes.value : null,
        radar: radarRes.status === 'fulfilled' ? unwrapRadar(radarRes.value) : null,
        playbooks: playbooksRes.status === 'fulfilled' ? playbooksRes.value : null,
      });
      setLoading(false);
    });
    return () => controller.abort();
  }, [reloadTick]);

  const anyAvailable = Boolean(data.pacing || data.radar || data.playbooks);

  return (
    <section className="calibration-card" aria-labelledby="research-insights-title">
      <div className="subhead">
        <div>
          <h2 id="research-insights-title">教研洞察与考场配速</h2>
          <p className="memory-muted">汇聚考场时间性价比、活数据矿山雷达与教法实证效果（只读透明视图）。</p>
        </div>
        <button type="button" className="text-button" onClick={reload} disabled={loading}>
          {loading ? '读取中…' : '刷新'}
        </button>
      </div>

      {loading && !anyAvailable && <p className="memory-muted">正在读取教研雷达与配速复盘…</p>}
      {!loading && !anyAvailable && (
        <p className="memory-muted">当前尚无可展示的考场配速或教研雷达数据，完成练习后会自动汇聚。</p>
      )}

      {anyAvailable && (
        <ul className="calibration-list" aria-label="教研透明汇总">
          {data.pacing && (
            <li>
              <div>
                <strong>考场配速复盘（{data.pacing.observedAttemptCount ?? 0} 次可比作答）</strong>
                <p>{data.pacing.headline}</p>
                {(data.pacing.bottleneckItems ?? []).slice(0, 2).map((raw, idx) => {
                  const item = raw as Record<string, unknown>;
                  const summary = readStr(item, 'summaryLabel');
                  return summary ? (
                    <p key={`${readStr(item, 'attemptId')}:${readStr(item, 'itemId')}:${idx}`} className="memory-muted">
                      卡点 · {summary}
                    </p>
                  ) : null;
                })}
                {(data.pacing.positiveStrategyExamples ?? []).slice(0, 1).map((raw, idx) => {
                  const item = raw as Record<string, unknown>;
                  const summary = readStr(item, 'summaryLabel');
                  return summary ? (
                    <p key={`${readStr(item, 'attemptId')}:${readStr(item, 'itemId')}:${idx}`} className="memory-muted">
                      正向策略 · {summary}
                    </p>
                  ) : null;
                })}
              </div>
              <span>{data.pacing.status === 'ready' ? '已就绪' : '样本不足'}</span>
            </li>
          )}

          {data.radar && (
            <li>
              <div>
                <strong>
                  活数据矿山雷达（{data.radar.totalActionableCount} 项待处理
                  {data.radar.carePaused ? ' · 已休养暂停' : ''}）
                </strong>
                <p>
                  考纲缺口 {data.radar.metrics?.unknown_exam_gaps?.count ?? 0} · 高自信错题{' '}
                  {data.radar.metrics?.high_conf_misses?.count ?? 0} · 题源缺货{' '}
                  {data.radar.metrics?.supply_shortages?.count ?? 0} · 知识熵治理{' '}
                  {data.radar.metrics?.asset_entropy_candidates?.count ?? 0}
                </p>
                {(data.radar.topHandles ?? []).slice(0, 2).map((handle) => {
                  const canOpenRecord = Boolean(
                    handle.refId &&
                    !handle.refId.includes('::') &&
                    handle.metric !== 'asset_entropy_candidates' &&
                    onNavigate,
                  );
                  return (
                    <p key={handle.id} className="memory-muted">
                      {handle.title} · {handle.reasonLabel}
                      {canOpenRecord && (
                        <>
                          {' '}
                          <button
                            type="button"
                            className="text-button"
                            onClick={() => onNavigate!(`/materials/records/${encodeURIComponent(handle.refId!)}`)}
                          >
                            查看
                          </button>
                        </>
                      )}
                    </p>
                  );
                })}
              </div>
              <span>雷达</span>
            </li>
          )}

          {data.playbooks && (
            <li>
              <div>
                <strong>教法实证效果（共 {data.playbooks.summary?.totalCount ?? 0} 条策略）</strong>
                <p>
                  已验证有效 {data.playbooks.summary?.verifiedCount ?? 0} · 建议降级{' '}
                  {data.playbooks.summary?.demotedCount ?? 0} · 样本累积中 {data.playbooks.summary?.inconclusiveCount ?? 0}
                </p>
                {(data.playbooks.verifiedPlaybooks ?? []).slice(0, 2).map((item) => {
                  const rationale = item.reasonLabel ?? item.reason ?? '';
                  return (
                    <p key={item.strategyId} className="memory-muted">
                      有效 · {item.title ?? item.strategyId}{rationale ? `：${rationale}` : ''}
                    </p>
                  );
                })}
                {data.playbooks.banditPolicy && (
                  <p className="memory-muted">
                    教法探索策略（Bandit）：{data.playbooks.banditPolicy.headline}
                    {data.playbooks.banditPolicy.recommendedArm && (
                      <>
                        {' '}· 独立样本 {data.playbooks.banditPolicy.recommendedArm.independentSamples} 条
                        · 90% 置信区间 {Math.round(data.playbooks.banditPolicy.recommendedArm.credibleInterval[0] * 100)}%–
                        {Math.round(data.playbooks.banditPolicy.recommendedArm.credibleInterval[1] * 100)}%
                      </>
                    )}
                    {data.playbooks.banditPolicy.totalExcludedAssistedCount > 0 && (
                      <> · 已剔除 {data.playbooks.banditPolicy.totalExcludedAssistedCount} 条受助污染样本</>
                    )}
                  </p>
                )}
              </div>
              <span>教法</span>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
