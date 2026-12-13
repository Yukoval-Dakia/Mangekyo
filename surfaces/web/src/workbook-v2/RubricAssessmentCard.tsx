import { useState, type ReactNode } from 'react';
import { errorStageLabel } from '../learning-labels.ts';
import MathText from '../math-text.tsx';
import { Button, Chip } from '../ui';
import type { VerifiableCheckState, WorkbookV2Assessment, WorkbookV2Critique, WorkbookV2VerifiableCheck } from './types.ts';

export { errorStageLabel };

export const CRITIQUE_ANCHOR_CAP = 3;
export const verifiableCheckStateMeta: Record<VerifiableCheckState, { label: string; tone: 'sage' | 'amber' | 'info' }> = {
  met: { label: '已满足', tone: 'sage' },
  gap: { label: '有缺口', tone: 'amber' },
  unknown: { label: '保持 unknown', tone: 'info' },
};

type AnchorSegment = { start: number; end: number; checkId: string };
/** 原稿上最多高亮 3 处锚点句段；互相重叠或越界的锚点直接跳过，绝不重复计入。 */
export function anchoredSegments(draft: string, checks: readonly WorkbookV2VerifiableCheck[]): AnchorSegment[] {
  const found = checks
    .flatMap(check => {
      const quote = check.anchor?.quote;
      if (!quote) return [];
      const start = draft.indexOf(quote);
      return start < 0 ? [] : [{ start, end: start + quote.length, checkId: check.checkId }];
    })
    .sort((a, b) => a.start - b.start || a.end - b.end || a.checkId.localeCompare(b.checkId));
  const picked: AnchorSegment[] = [];
  for (const segment of found) {
    if (picked.length >= CRITIQUE_ANCHOR_CAP) break;
    if (picked.some(held => segment.start < held.end && held.start < segment.end)) continue;
    picked.push(segment);
  }
  return picked;
}

export function OpenCritiquePanel({ critique, draft: original, onRecheck, busy, destination }: {
  critique: WorkbookV2Critique;
  draft: string;
  destination?: { model: string; baseUrl: string } | undefined;
  busy?: boolean | undefined;
  onRecheck?: ((checkId: string, revisedAnswer: string) => void) | undefined;
}) {
  const [openCheckId, setOpenCheckId] = useState<string | null>(null);
  const [revision, setRevision] = useState('');
  const draft = critique.rechecks?.reduce((text, entry) =>
    entry.previousQuote ? text.replace(entry.previousQuote, () => entry.revisedQuote) : text, original) ?? original;
  const anchored = critique.verifiableChecks.filter(check => check.anchor !== undefined);
  const segments = anchoredSegments(draft, critique.verifiableChecks);
  const openCheck = critique.verifiableChecks.find(check => check.checkId === openCheckId);
  const openSegment = segments.find(segment => segment.checkId === openCheckId);
  const toggle = (check: WorkbookV2VerifiableCheck) => {
    const next = openCheckId === check.checkId ? null : check.checkId;
    setOpenCheckId(next);
    setRevision(next ? (check.anchor?.quote ?? '') : '');
  };
  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const segment of segments) {
    if (segment.start > cursor) nodes.push(draft.slice(cursor, segment.start));
    const check = critique.verifiableChecks.find(entry => entry.checkId === segment.checkId)!;
    nodes.push(
      <button key={segment.checkId} type="button" className="wbv2-critique-anchor" aria-expanded={openCheckId === segment.checkId}
        aria-label={`原稿锚点 · ${check.label}`} onClick={() => toggle(check)}>
        {draft.slice(segment.start, segment.end)}
      </button>,
    );
    cursor = segment.end;
  }
  if (cursor < draft.length) nodes.push(draft.slice(cursor));
  const submitRecheck = () => {
    if (!openCheck || !openSegment || !onRecheck || busy || revision === openCheck.anchor?.quote) return;
    const next = draft.slice(0, openSegment.start) + revision + draft.slice(openSegment.end);
    onRecheck(openCheck.checkId, next);
  };
  return (
    <div className="wbv2-critique" aria-label="开放作答双轨批注">
      <div className="wbv2-critique-tracks">
        <section className="wbv2-critique-track" aria-label="可核验硬核查">
          <h4 className="wbv2-critique-title">可核验硬核查</h4>
          {segments.length > 0 && (
            <p className="wbv2-critique-draft" aria-label="原稿原位批注">
              {nodes}
            </p>
          )}
          <ul className="wbv2-critique-checks">
            {critique.verifiableChecks.map(check => {
              const meta = verifiableCheckStateMeta[check.state] ?? verifiableCheckStateMeta.unknown;
              return (
                <li key={check.checkId} className="wbv2-critique-check">
                  <div className="wbv2-critique-check-head">
                    <span className="wbv2-critique-check-label">{check.label}</span>
                    <Chip tone={meta.tone}>{meta.label}</Chip>
                  </div>
                  {!segments.some(segment => segment.checkId === check.checkId) && (
                    <button type="button" className="wbv2-critique-check-toggle" aria-expanded={openCheckId === check.checkId}
                      onClick={() => toggle(check)}>
                      {openCheckId === check.checkId ? '收起观察与追问' : '查看观察与追问'}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {openCheck && (
            <div className="wbv2-critique-detail" role="group" aria-label={`核查详情 · ${openCheck.label}`}>
              <p className="wbv2-critique-observation"><span>客观观察</span><MathText text={openCheck.observation} /></p>
              {openCheck.followUpPrompt && (
                <p className="wbv2-critique-followup"><span>改法追问</span><MathText text={openCheck.followUpPrompt} /></p>
              )}
              {onRecheck && openSegment && (
                <div className="wbv2-critique-recheck">
                  <label className="wbv2-critique-recheck-label">
                    只修改这一句，其余原稿不动
                    <textarea rows={3} maxLength={500} value={revision} disabled={busy === true} aria-label="修改这句原文"
                      onChange={event => setRevision(event.currentTarget.value)} />
                  </label>
                  {destination && (
                    <p className="wbv2-critique-note">
                      点击复核将把题目、修改后的作答和评分标准发送至 {destination.model}（{destination.baseUrl}），可能产生费用。
                    </p>
                  )}
                  <Button variant="tonal" size="sm" loading={busy === true}
                    disabled={busy === true || !revision.trim() || revision === openCheck.anchor?.quote} onClick={submitRecheck}>
                    只复核这处修改
                  </Button>
                </div>
              )}
            </div>
          )}
          {anchored.length > CRITIQUE_ANCHOR_CAP && (
            <p className="wbv2-critique-note">每轮最多 {CRITIQUE_ANCHOR_CAP} 处原稿锚点批注。</p>
          )}
        </section>
        <section className="wbv2-critique-track wbv2-critique-track-unknown" aria-label="不打分 · 保持 unknown">
          <h4 className="wbv2-critique-title">不打分 · 保持 unknown</h4>
          {critique.ungradableDimensions.length === 0 && <p className="wbv2-critique-note">本题没有声明主观维度。</p>}
          <ul className="wbv2-critique-dimensions">
            {critique.ungradableDimensions.map(dimension => (
              <li key={dimension.dimension} className="wbv2-critique-dimension">
                <div className="wbv2-critique-check-head">
                  <span className="wbv2-critique-check-label">{dimension.dimension}</span>
                  <Chip tone="info">unknown · 不计入掌握度</Chip>
                </div>
                <p className="wbv2-critique-reason">{dimension.reason}</p>
              </li>
            ))}
          </ul>
        </section>
      </div>
      {(critique.rechecks?.length ?? 0) > 0 && (
        <p className="wbv2-critique-trail" role="status">
          已留存 {critique.rechecks!.length} 条单点复核修订轨迹 · 最近一次复核 {critique.rechecks!.at(-1)!.checkedAt}
        </p>
      )}
    </div>
  );
}

export function verdictMeta(assessment: Pick<WorkbookV2Assessment, 'verdict'> | undefined): { label: string; tone: 'ok' | 'warn' | 'info' } | null {
  if (!assessment || assessment.verdict === 'pending') return null;
  if (assessment.verdict === 'correct') return { label: '正确', tone: 'ok' };
  if (assessment.verdict === 'partial') return { label: '部分正确', tone: 'info' };
  return { label: '待订正', tone: 'warn' };
}

export function RubricAssessmentCard({ assessment, draft, onRecheck, recheckBusy, destination }: {
  destination?: { model: string; baseUrl: string } | undefined;
  assessment: WorkbookV2Assessment;
  draft?: string | undefined;
  recheckBusy?: boolean | undefined;
  onRecheck?: ((checkId: string, revisedAnswer: string) => void) | undefined;
}) {
  const stage = errorStageLabel(assessment.errorStage);
  const score = assessment.critique ? undefined : assessment.score;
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
          <div className="wbv2-feedback-value"><MathText text={assessment.feedback} /></div>
        </div>
      )}
      {assessment.evidence.length > 0 && (
        <div className="wbv2-feedback-row">
          <span className="wbv2-feedback-label">原文依据</span>
          <ul className="wbv2-evidence-list">
            {assessment.evidence.map((entry, idx) => <li key={idx}><MathText text={entry} /></li>)}
          </ul>
        </div>
      )}
      {assessment.critique && (
        <OpenCritiquePanel key={assessment.id} destination={destination} critique={assessment.critique}
           draft={draft ?? ''} onRecheck={onRecheck} busy={recheckBusy} />
      )}
    </section>
  );
}

export function AssessTrigger({ assessing, onAssess, destination }: {
  assessing: boolean;
  onAssess: () => void;
  destination: { model: string; baseUrl: string };
}) {
  const [confirming, setConfirming] = useState(false);
  if (assessing) return <p className="wbv2-attach-note info" role="status">正在按评分标准批改…</p>;
  if (!confirming) return <Button variant="tonal" size="sm" onClick={() => setConfirming(true)}>按评分标准批改</Button>;
  return (
    <div className="wbv2-confirm" role="group" aria-label="确认批改">
      <p className="wbv2-confirm-text">本题、你的作答与评分标准会发送到以下服务，可能产生模型费用。</p>
      <p className="wbv2-assessment-target"><strong>{destination.model}</strong><small>{destination.baseUrl}</small></p>
      <div className="wbv2-confirm-actions">
        <Button variant="filled" size="sm" onClick={() => { setConfirming(false); onAssess(); }}>确认批改</Button>
        <Button variant="text" size="sm" onClick={() => setConfirming(false)}>取消</Button>
      </div>
    </div>
  );
}

export type CorrectionReflection = { note?: string; purpose?: 'teaching' };
export function MarkCorrectedButton({ busy, recorded, onMark }: {
  busy: boolean; recorded: boolean; onMark: (reflection: CorrectionReflection) => void;
}) {
  const [note, setNote] = useState('');
  const [share, setShare] = useState(false);
  if (recorded) return <Chip tone="sage" className="wbv2-corrected-badge">已订正</Chip>;
  return (
    <div className="wbv2-correction-note">
      <label>订正反思（可选）
        <textarea value={note} rows={2} maxLength={2000} disabled={busy} onChange={event => {
          setNote(event.target.value);
          if (!event.target.value.trim()) setShare(false);
        }} />
      </label>
      {note.trim() && <label>
        <input type="checkbox" checked={share} disabled={busy} onChange={event => setShare(event.target.checked)} />
        允许这条订正用于学习，在关联教材段旁提示我的原话
      </label>}
      <Button variant="tonal" size="sm" loading={busy} disabled={busy}
        onClick={() => onMark(note.trim() ? { note, ...(share ? { purpose: 'teaching' } : {}) } : {})}>
        {busy ? '正在记录…' : '标记已完成订正'}
      </Button>
    </div>
  );
}
