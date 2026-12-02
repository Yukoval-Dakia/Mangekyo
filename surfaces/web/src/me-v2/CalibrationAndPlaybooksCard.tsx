import { useEffect, useState } from 'react';
import {
  fetchPlaybookEffectiveness, fetchShadowCalibrationComparisons,
  type PlaybookEffectivenessItemSummary, type PlaybookEffectivenessResponse, type ShadowCalibrationComparisonReport,
} from '../api';
import { Disclosure } from '../components/Disclosure';

const VERDICT_LABEL: Record<ShadowCalibrationComparisonReport['verdict'], string> = {
  insufficient_sample: '证据积累中，尚不足以比较', shadow_wins_ready: 'Shadow 占优（可提议切换）',
  keep_active: '保持当前线上模型', tied_keep_active: '接近持平，保持当前线上模型',
};
const BUCKET_LABEL: Record<PlaybookEffectivenessItemSummary['bucket'], string> = {
  verified: '已验证有效', inconclusive: '待观察', demoted: '已降权',
};
const fmtNum = (v: number | null | undefined, pct = false) =>
  typeof v === 'number' && Number.isFinite(v) ? (pct ? `${(v * 100).toFixed(1)}%` : v.toFixed(3)) : '—';

export function CalibrationAndPlaybooksCard() {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [shadow, setShadow] = useState<ShadowCalibrationComparisonReport | null>(null);
  const [playbooks, setPlaybooks] = useState<PlaybookEffectivenessResponse | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open || shadow || playbooks) return;
    const c = new AbortController();
    setLoading(true); setError('');
    void Promise.allSettled([fetchShadowCalibrationComparisons(c.signal), fetchPlaybookEffectiveness(c.signal)])
      .then(([s, p]) => {
        if (c.signal.aborted) return;
        if (s.status === 'fulfilled') setShadow(s.value);
        if (p.status === 'fulfilled') setPlaybooks(p.value);
        if (s.status === 'rejected' && p.status === 'rejected') setError('暂时无法读取校准与教法实证数据。');
      }).finally(() => { if (!c.signal.aborted) setLoading(false); });
    return () => c.abort();
  }, [open, shadow, playbooks]);
  const items = playbooks ? [...playbooks.verifiedPlaybooks, ...playbooks.inconclusive, ...playbooks.demotedStrategies] : [];
  const insufficient = !shadow || shadow.verdict === 'insufficient_sample' || shadow.recorded.brier === null;
  return (
    <Disclosure variant="card" className="me-v2-card me-v2-calib" open={open} onOpenChange={setOpen}
      summary={<><strong>判断校准与有效教法</strong><span>查看系统预测准确度、Shadow 对照与实证教法效果。</span></>}>
      {loading && <p role="status" className="me-v2-empty-inline">正在读取实证记录…</p>}
      {error && <p role="alert" className="me-v2-alert">{error}</p>}
      {!loading && !error && (
        <div className="me-v2-calib-grid">
          <section className="me-v2-calib-block" aria-label="系统预测校准与 Shadow 对照">
            <div className="me-v2-calib-head">
              <h3>系统预测校准与 Shadow 对照</h3>
              <span className="me-v2-calib-chip">{shadow ? VERDICT_LABEL[shadow.verdict] : '证据积累中，尚不足以比较'}</span>
            </div>
            {insufficient ? (
              <p className="me-v2-empty-inline">证据积累中，尚不足以比较（当前独立样本 {shadow?.recorded.eligible ?? 0} 条{shadow?.nextEvidenceNeeded ? `，还需 ${shadow.nextEvidenceNeeded} 条` : ''}）。</p>
            ) : (
              <dl className="me-v2-budget-detail">
                <div><dt>独立对账样本</dt><dd>{shadow.recorded.eligible} 条（{shadow.recordedMethod ?? '线上'} vs {shadow.shadowMethod ?? 'Shadow'}）</dd></div>
                <div><dt>Brier 评分（越低越准）</dt><dd>线上 {fmtNum(shadow.recorded.brier)} · Shadow {fmtNum(shadow.shadow.brier)}</dd></div>
                <div><dt>校准误差 / 分类准确度</dt><dd>误差 {fmtNum(shadow.recorded.calibrationError, true)} / {fmtNum(shadow.shadow.calibrationError, true)} · 准确度 {fmtNum(shadow.recorded.classificationError === null ? null : 1 - shadow.recorded.classificationError, true)}</dd></div>
              </dl>
            )}
            {shadow?.verdictReason && <p className="me-v2-foot">{shadow.verdictReason}</p>}
          </section>
          <section className="me-v2-calib-block" aria-label="实证教学方法效果">
            <div className="me-v2-calib-head">
              <h3>实证教学方法效果</h3>
              {playbooks && <span className="me-v2-calib-chip">有效 {playbooks.summary.verifiedCount} · 待观察 {playbooks.summary.inconclusiveCount} · 降权 {playbooks.summary.demotedCount}</span>}
            </div>
            {playbooks?.carePaused ? <p className="me-v2-empty-inline">{playbooks.honestyNote || '关怀熔断期间不产出教法推荐或退场建议。'}</p>
              : items.length === 0 ? <p className="me-v2-empty-inline">暂无已记录的教法实证样本；在独立后测充足前不宣称因果提分。</p>
              : <ul className="me-v2-calib-list">{items.map(item => (
                  <li key={`${item.playbookId}:${item.version}`}>
                    <div className="me-v2-calib-head"><strong>{item.title}</strong><span className={`me-v2-goal-badge me-v2-goal-badge--${item.bucket}`}>{BUCKET_LABEL[item.bucket]}</span></div>
                    <p className="me-v2-empty-inline">独立后测 {item.posttestCompletedCount} 次 · {item.reasonLabel}</p>
                  </li>
                ))}</ul>}
            <p className="me-v2-foot">仅依据独立后测样本评估；证据不足时诚实标为「待观察」，不宣称因果提分。</p>
          </section>
        </div>
      )}
    </Disclosure>
  );
}
