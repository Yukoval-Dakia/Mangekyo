import { useCallback, useEffect, useState } from 'react';
import type { ShadowCalibrationPkWire } from '@mangekyo/kernel';
import { api } from '../api';

type ShadowHardGatesView = {
  readonly tristateMislabelCount?: number;
  readonly assistedContaminationCount?: number;
  readonly f37DriftCount?: number;
};

type ShadowPkView = ShadowCalibrationPkWire & {
  readonly hardGates?: ShadowHardGatesView;
  readonly hardGatePassed?: boolean;
};

const VERDICT_LABELS: Readonly<Record<ShadowCalibrationPkWire['verdict'], string>> = {
  shadow_wins_ready: '影子候选达标（待人工复核）',
  keep_active: '保持生产模型（cognition@3）',
  tied_keep_active: '表现持平 · 保持生产',
  insufficient_sample: '独立对账样本累积中',
};

function readNum(obj: Record<string, unknown>, key: string): number | null {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function fmtMetric(value: number | null, digits = 3): string {
  return value !== null ? value.toFixed(digits) : '—';
}

function fmtPct(value: number | null): string {
  return value !== null ? `${Math.round(value * 100)}%` : '—';
}

export function ShadowCalibrationPkCard() {
  const [report, setReport] = useState<ShadowPkView | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [reloadTick, setReloadTick] = useState(0);

  const reload = useCallback(() => setReloadTick((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setStatus('loading');
    api<ShadowPkView>('/retention/shadow-pk', { signal: controller.signal, cache: 'no-store' })
      .then((data) => {
        if (!controller.signal.aborted) {
          setReport(data);
          setStatus('ready');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setStatus('error');
      });
    return () => controller.abort();
  }, [reloadTick]);

  const recorded = (report?.recorded ?? {}) as Record<string, unknown>;
  const shadow = (report?.shadow ?? {}) as Record<string, unknown>;
  const gates = report?.hardGates;

  return (
    <section className="calibration-card" aria-labelledby="shadow-pk-title">
      <div className="subhead">
        <div>
          <h2 id="shadow-pk-title">影子模型校准 PK（cognition@3 vs @4）</h2>
          <p className="memory-muted">只读教研对照提案；生产默认保持 cognition@3，不自动切流。</p>
        </div>
        <button type="button" className="text-button" onClick={reload} disabled={status === 'loading'}>
          {status === 'loading' ? '读取中…' : '刷新'}
        </button>
      </div>

      {status === 'loading' && !report && <p className="memory-muted">正在读取影子模型校准对账…</p>}
      {status === 'error' && (
        <p className="memory-muted" role="status">
          暂未读取到影子校准报告；完成至少一组保持力对照后会自动汇总在此。
        </p>
      )}

      {status === 'ready' && report && (
        <>
          <div className="calibration-summary">
            <p>
              <strong>{VERDICT_LABELS[report.verdict] ?? report.verdict}</strong>
              {report.verdictReason ? ` · ${report.verdictReason}` : ''}
              {report.nextEvidenceNeeded > 0 ? `（还需 ${report.nextEvidenceNeeded} 条有效独立对账）` : ''}
            </p>
          </div>

          <ul className="calibration-list" aria-label="影子模型评分卡对比">
            <li>
              <div>
                <strong>当前生产（recorded）</strong>
                <p>
                  Brier {fmtMetric(readNum(recorded, 'brier'))} · LogLoss {fmtMetric(readNum(recorded, 'logLoss'))} · ECE{' '}
                  {fmtMetric(readNum(recorded, 'calibrationError'))} · 90% 覆盖{' '}
                  {fmtPct(readNum(recorded, 'intervalCoverage'))}
                </p>
              </div>
              <span>
                {readNum(recorded, 'scored') ?? 0}/{readNum(recorded, 'eligible') ?? 0} 题
              </span>
            </li>
            <li>
              <div>
                <strong>影子候选（shadow）</strong>
                <p>
                  Brier {fmtMetric(readNum(shadow, 'brier'))} · LogLoss {fmtMetric(readNum(shadow, 'logLoss'))} · ECE{' '}
                  {fmtMetric(readNum(shadow, 'calibrationError'))} · 90% 覆盖{' '}
                  {fmtPct(readNum(shadow, 'intervalCoverage'))}
                </p>
              </div>
              <span>
                {readNum(shadow, 'scored') ?? 0}/{readNum(shadow, 'eligible') ?? 0} 题
              </span>
            </li>
            {gates && (
              <li>
                <div>
                  <strong>安全硬门禁（{report.hardGatePassed ? '全部通过' : '存在拦截项'}）</strong>
                  <p>
                    三态误标 {gates.tristateMislabelCount ?? 0} · 受助污染 {gates.assistedContaminationCount ?? 0} ·
                    F37 漂移 {gates.f37DriftCount ?? 0}
                  </p>
                </div>
                <span>{report.hardGatePassed ? 'PASS' : 'HOLD'}</span>
              </li>
            )}
          </ul>
        </>
      )}
    </section>
  );
}
