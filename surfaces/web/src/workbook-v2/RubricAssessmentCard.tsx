import { useState } from 'react';
import MathText from '../math-text.tsx';
import { errorStageLabel } from '../learning-labels.ts';
import { Button, Chip } from '../ui';
import type { WorkbookV2Assessment } from './types.ts';

export { errorStageLabel };

export function verdictMeta(assessment: Pick<WorkbookV2Assessment, 'verdict'> | undefined): {
  label: string;
  tone: 'ok' | 'warn' | 'info';
} | null {
  if (!assessment || assessment.verdict === 'pending') return null;
  if (assessment.verdict === 'correct') return { label: '正确', tone: 'ok' };
  if (assessment.verdict === 'partial') return { label: '部分正确', tone: 'info' };
  return { label: '待订正', tone: 'warn' };
}

export function RubricAssessmentCard({ assessment }: { assessment: WorkbookV2Assessment }) {
  const stage = errorStageLabel(assessment.errorStage);
  const score = assessment.score;
  return (
    <section className="wbv2-rubric" aria-label="评分标准批改结果">
      {(stage || score) && (
        <div className="wbv2-rubric-meta">
          {stage && <Chip tone="amber">错因 · {stage}</Chip>}
          {score && <Chip tone="info">得分 {score.earned} / {score.maximum}</Chip>}
        </div>
      )}
      {assessment.feedback.trim() !== '' && (
        <div className="wbv2-feedback-row">
          <span className="wbv2-feedback-label">批改说明</span>
          <div className="wbv2-feedback-value">
            <MathText text={assessment.feedback} />
          </div>
        </div>
      )}
      {assessment.evidence.length > 0 && (
        <div className="wbv2-feedback-row">
          <span className="wbv2-feedback-label">原文依据</span>
          <ul className="wbv2-evidence-list">
            {assessment.evidence.map((entry, index) => (
              <li key={index}>
                <MathText text={entry} />
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export function AssessTrigger({
  assessing,
  onAssess,
  destination,
}: {
  assessing: boolean;
  onAssess: () => void;
  destination: { model: string; baseUrl: string };
}) {
  const [confirming, setConfirming] = useState(false);
  if (assessing) {
    return (
      <p className="wbv2-attach-note info" role="status">
        正在按评分标准批改…
      </p>
    );
  }
  if (!confirming) {
    return (
      <Button variant="tonal" size="sm" onClick={() => setConfirming(true)}>
        按评分标准批改
      </Button>
    );
  }
  return (
    <div className="wbv2-confirm" role="group" aria-label="确认批改">
      <p className="wbv2-confirm-text">本题、你的作答与评分标准会发送到以下服务，可能产生模型费用。</p>
      <p className="wbv2-assessment-target"><strong>{destination.model}</strong><small>{destination.baseUrl}</small></p>
      <div className="wbv2-confirm-actions">
        <Button variant="filled" size="sm" onClick={() => { setConfirming(false); onAssess(); }}>
          确认批改
        </Button>
        <Button variant="text" size="sm" onClick={() => setConfirming(false)}>
          取消
        </Button>
      </div>
    </div>
  );
}

export function MarkCorrectedButton({
  busy,
  recorded,
  onMark,
}: {
  busy: boolean;
  recorded: boolean;
  onMark: () => void;
}) {
  if (recorded) {
    return (
      <Chip tone="sage" className="wbv2-corrected-badge">
        已订正
      </Chip>
    );
  }
  return (
    <Button variant="tonal" size="sm" loading={busy} disabled={busy} onClick={onMark}>
      {busy ? '正在记录…' : '标记已完成订正'}
    </Button>
  );
}
