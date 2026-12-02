import { useEffect, useState } from 'react';
import {
  fetchPlaybookEffectiveness,
  fetchShadowCalibrationComparisons,
  type PlaybookEffectivenessItemSummary,
  type PlaybookEffectivenessResponse,
  type ShadowCalibrationComparisonReport,
} from '../api';
import { Banner, Chip, Disclosure, LoadingIndicator, type ChipTone } from '../ui';

const VERDICT_LABEL: Record<ShadowCalibrationComparisonReport['verdict'], string> = {
  insufficient_sample: '样本积累中',
  shadow_wins_ready: '新对照方案更准（可切换）',
  keep_active: '当前判断方案更稳',
  tied_keep_active: '两套方案接近，保持当前',
};

const BUCKET_LABEL: Record<PlaybookEffectivenessItemSummary['bucket'], string> = {
  verified: '已验证有效',
  inconclusive: '待观察',
  demoted: '效果不佳已降权',
};

const BUCKET_TONE: Record<PlaybookEffectivenessItemSummary['bucket'], ChipTone> = {
  verified: 'sage',
  inconclusive: 'amber',
  demoted: 'danger',
};

const fmtPct = (v: number | null | undefined) =>
  typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—';

export function CalibrationAndPlaybooksCard() {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [shadow, setShadow] = useState<ShadowCalibrationComparisonReport | null>(null);
  const [playbooks, setPlaybooks] = useState<PlaybookEffectivenessResponse | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || shadow || playbooks) return;
    const c = new AbortController();
    setLoading(true);
    setError('');
    void Promise.allSettled([fetchShadowCalibrationComparisons(c.signal), fetchPlaybookEffectiveness(c.signal)])
      .then(([s, p]) => {
        if (c.signal.aborted) return;
        if (s.status === 'fulfilled') setShadow(s.value);
        if (p.status === 'fulfilled') setPlaybooks(p.value);
        if (s.status === 'rejected' && p.status === 'rejected') setError('暂时无法读取判断校准与教法记录。');
      })
      .finally(() => { if (!c.signal.aborted) setLoading(false); });
    return () => c.abort();
  }, [open, shadow, playbooks]);

  const items = playbooks
    ? [...playbooks.verifiedPlaybooks, ...playbooks.inconclusive, ...playbooks.demotedStrategies]
    : [];
  const insufficient = !shadow || shadow.verdict === 'insufficient_sample' || shadow.recorded.brier === null;

  return (
    <Disclosure
      variant="card"
      className="me-v2-calib"
      open={open}
      onOpenChange={setOpen}
      summary={<><strong>判断校准与有效教法</strong><span>看看系统的把握度准不准，以及哪些讲解方法对你真正有效。</span></>}
    >
      {loading && <LoadingIndicator inline label="正在读取校准与教法记录…" />}
      {error && <Banner tone="danger">{error}</Banner>}
      {!loading && !error && (
        <div className="me-v2-calib-grid">
          <section className="me-v2-calib-block" aria-label="判断校准对账">
            <div className="me-v2-calib-head">
              <h3>系统判断准不准</h3>
              <Chip>{shadow ? VERDICT_LABEL[shadow.verdict] : '样本积累中'}</Chip>
            </div>
            {insufficient ? (
              <p className="me-v2-empty-inline">
                独立作答样本还在积累中（当前 {shadow?.recorded.eligible ?? 0} 次
                {shadow?.nextEvidenceNeeded ? `，再完成 ${shadow.nextEvidenceNeeded} 次独立作答即可对账` : ''}）。
              </p>
            ) : (
              <dl className="me-v2-kv-list">
                <div><dt>已对账独立作答</dt><dd>{shadow.recorded.eligible} 次</dd></div>
                <div>
                  <dt>把握度平均偏差（越低越准）</dt>
                  <dd>当前 {fmtPct(shadow.recorded.calibrationError)} · 对照 {fmtPct(shadow.shadow.calibrationError)}</dd>
                </div>
                <div>
                  <dt>对错判断命中率</dt>
                  <dd>{fmtPct(shadow.recorded.classificationError === null ? null : 1 - shadow.recorded.classificationError)}</dd>
                </div>
              </dl>
            )}
            {shadow?.verdictReason && <p className="me-v2-foot">{shadow.verdictReason}</p>}
          </section>

          <section className="me-v2-calib-block" aria-label="有效教学方法">
            <div className="me-v2-calib-head">
              <h3>对你有效的教学方法</h3>
              {playbooks && (
                <Chip tone="sage">
                  有效 {playbooks.summary.verifiedCount} · 待观察 {playbooks.summary.inconclusiveCount}
                </Chip>
              )}
            </div>
            {playbooks?.carePaused ? (
              <p className="me-v2-empty-inline">{playbooks.honestyNote || '安心暂停期间不调整教法推荐。'}</p>
            ) : items.length === 0 ? (
              <p className="me-v2-empty-inline">还没有足够的独立后测样本，证据充分前不武断推荐教法。</p>
            ) : (
              <ul className="me-v2-calib-list">
                {items.map(item => (
                  <li key={`${item.playbookId}:${item.version}`}>
                    <div className="me-v2-calib-head">
                      <strong>{item.title}</strong>
                      <Chip tone={BUCKET_TONE[item.bucket]}>{BUCKET_LABEL[item.bucket]}</Chip>
                    </div>
                    <p className="me-v2-empty-inline">独立复测 {item.posttestCompletedCount} 次 · {item.reasonLabel}</p>
                  </li>
                ))}
              </ul>
            )}
            <p className="me-v2-foot">仅依据你的独立复测结果评估；证据不足时如实标为「待观察」。</p>
          </section>
        </div>
      )}
    </Disclosure>
  );
}
