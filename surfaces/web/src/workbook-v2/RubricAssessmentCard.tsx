import { useId, useState, type ReactNode } from 'react';
import { assessmentNote, errorStageLabel } from '../learning-labels.ts';
import MathText from '../math-text.tsx';
import { Button, Chip } from '../ui';
import type {
  FocusedQuestion, StepVerdictWire, VerifiableCheckState, WorkbookCheck, WorkbookReviewActions,
  WorkbookV2Assessment, WorkbookV2Attempt, WorkbookV2Critique, WorkbookV2Feedback, WorkbookV2VerifiableCheck,
} from './types.ts';

export function formatGradingErrorMessage(order: number, message: string): string {
  const trimmed = message.trim();
  const prefix = trimmed.startsWith('批改未完成') || trimmed.startsWith('批注未完成') ? '' : '批改未完成。';
  return `第 ${order + 1} 题${prefix}${trimmed}`;
}

export const isAttemptGradingQueued = (attempt?: WorkbookV2Attempt | null) =>
  attempt?.formalAssessment?.state === 'queued' || attempt?.legacyAssessmentQueued === true;

export function pendingRubricQuestionIds(
  questions: readonly FocusedQuestion[],
  feedbackByQuestion: ReadonlyMap<string, WorkbookV2Feedback>,
  assessmentByQuestion: ReadonlyMap<string, WorkbookV2Assessment>,
  appeals: WorkbookReviewActions['appeals'] | undefined,
  formalCriteria: readonly { readonly itemId: string }[] | undefined,
): string[] {
  return questions.filter(q => {
    const answer = feedbackByQuestion.get(q.id)?.answer;
    const assessment = assessmentByQuestion.get(q.id);
    const appeal = appeals && Object.hasOwn(appeals, q.id) ? appeals[q.id] : undefined;
    return q.kind === 'rubric' && typeof answer === 'string' && answer.trim() &&
      !formalCriteria?.some(c => c.itemId === q.id) && !(appeal?.status === 'resolved' && !appeal.stale) &&
      (!assessment || (!assessment.critique && assessment.verdict === 'pending'));
  }).map(q => q.id);
}

export { errorStageLabel };

export const CRITIQUE_ANCHOR_CAP = 3;
export const verifiableCheckStateMeta: Record<VerifiableCheckState, { label: string; tone: 'sage' | 'amber' | 'info' }> = {
  met: { label: '已满足', tone: 'sage' },
  gap: { label: '还需补充', tone: 'amber' },
  unknown: { label: '暂时无法判断', tone: 'info' },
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
        aria-label={`查看批注 · ${check.label}`} onClick={() => toggle(check)}>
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
    <div className="wbv2-critique" aria-label="作答批注">
      <div className="wbv2-critique-tracks">
        <section className="wbv2-critique-track" aria-label="逐项核对">
          <h4 className="wbv2-critique-title">逐项核对</h4>
          {segments.length > 0 && (
            <p className="wbv2-critique-draft" aria-label="原文批注">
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
              <p className="wbv2-critique-observation"><span>核对结果</span><MathText text={assessmentNote(openCheck.observation)} /></p>
              {openCheck.followUpPrompt && (
                <p className="wbv2-critique-followup"><span>想一想</span><MathText text={openCheck.followUpPrompt} /></p>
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
                      复核会把题目、修改后的作答和参考要点发给 {destination.model}（{destination.baseUrl}），可能产生费用。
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
            <p className="wbv2-critique-note">每轮最多 {CRITIQUE_ANCHOR_CAP} 处原文批注。</p>
          )}
        </section>
        <section className="wbv2-critique-track wbv2-critique-track-unknown" aria-label="仅供参考，不打分">
          <h4 className="wbv2-critique-title">仅供参考，不打分</h4>
          {critique.ungradableDimensions.length === 0 && <p className="wbv2-critique-note">这道题没有额外建议。</p>}
          <ul className="wbv2-critique-dimensions">
            {critique.ungradableDimensions.map(dimension => (
              <li key={dimension.dimension} className="wbv2-critique-dimension">
                <div className="wbv2-critique-check-head">
                  <span className="wbv2-critique-check-label">{dimension.dimension}</span>
                  <Chip tone="info">不计入掌握度</Chip>
                </div>
                <p className="wbv2-critique-reason">{assessmentNote(dimension.reason)}</p>
              </li>
            ))}
          </ul>
        </section>
      </div>
      {(critique.rechecks?.length ?? 0) > 0 && (
        <p className="wbv2-critique-trail" role="status">
          已复核 {critique.rechecks!.length} 次 · 上次复核 {critique.rechecks!.at(-1)!.checkedAt}
        </p>
      )}
    </div>
  );
}

export function verdictMeta(
  assessment: Pick<WorkbookV2Assessment, 'verdict'> | undefined,
): { label: string; tone: 'ok' | 'warn' | 'info' } | null {
  if (!assessment || assessment.verdict === 'pending') return null;
  if (assessment.verdict === 'correct') return { label: '正确', tone: 'ok' };
  if (assessment.verdict === 'partial') return { label: '部分正确', tone: 'info' };
  return { label: '有偏差', tone: 'warn' };
}

const checkLabels = { met: '满足', partial: '部分满足', unmet: '未满足', pending: '待核对' } as const;

export function AssessmentChecks({ checks }: { checks: readonly WorkbookCheck[] }) {
  return (
    <section className="wbv2-feedback-row" aria-label="逐项批改">
      <span className="wbv2-feedback-label">逐项批改</span>
      <ul className="wbv2-evidence-list">
        {checks.map((check, index) => (
          <li key={index}>
            <strong><MathText text={assessmentNote(check.criterion)} /></strong>{' · '}{checkLabels[check.status]}
            {check.possible !== undefined && ` · ${check.earned} / ${check.possible} 分`}
            {check.reference && <div><MathText text={assessmentNote(check.reference)} /></div>}
            {(check.quote || check.evidence) && <q><MathText text={check.quote || check.evidence} /></q>}
          </li>
        ))}
      </ul>
    </section>
  );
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
    <section className="wbv2-rubric" aria-label="批改结果">
      {(stage || score) && (
        <div className="wbv2-rubric-meta">
          {stage && <Chip tone="amber">错因 · {stage}</Chip>}
          {score && <Chip tone="info">得分 {score.earned} / {score.maximum}</Chip>}
        </div>
      )}
      {assessment.checks?.some(check => check.reference) && <AssessmentChecks checks={assessment.checks} />}
      {!assessment.checks?.some(check => check.reference) && assessment.feedback.trim() !== '' && (
        <div className="wbv2-feedback-row">
          <span className="wbv2-feedback-label">批改说明</span>
          <div className="wbv2-feedback-value"><MathText text={assessmentNote(assessment.feedback)} /></div>
        </div>
      )}
      {!assessment.checks?.some(check => check.reference) && assessment.evidence.length > 0 && (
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

export function AssessTrigger({ onAssess, destination, count, progress }: {
  progress?: string;
  count?: number;
  onAssess: () => void;
  destination: { model: string; baseUrl: string; authorized: boolean };
}) {
  const [confirming, setConfirming] = useState(false);
  if (progress) return <Button variant="tonal" size="sm" disabled>{progress}</Button>;
  if (!confirming || destination.authorized) {
    return (
      <Button variant="tonal" size="sm" onClick={() => destination.authorized ? onAssess() : setConfirming(true)}>
        {count ? `批改整卷（${count} 道待批）` : '批改'}
      </Button>
    );
  }
  return (
    <div className="wbv2-confirm" role="group" aria-label="确认批改">
      <p className="wbv2-confirm-text">这次交卷只需确认一次。批改会把题目、你的作答和参考要点发给下方模型，可能产生费用。
        如果题目带有共用材料，也会一起发送。
        {count ? `这次会批改 ${count} 道主观题。` : '这次只批改这一题，接着批改同卷其他题时不再询问。'}</p>
      <p className="wbv2-assessment-target"><strong>{destination.model}</strong><small>{destination.baseUrl}</small></p>
      <div className="wbv2-confirm-actions">
        <Button variant="filled" size="sm" onClick={() => { setConfirming(false); onAssess(); }}>确认批改</Button>
        <Button variant="text" size="sm" onClick={() => setConfirming(false)}>取消</Button>
      </div>
    </div>
  );
}

export type CorrectionReflection = { note?: string; purpose?: 'teaching' };
export type QuestionCorrectionState = {
  attemptRev: number;
  recorded: boolean;
  note?: string;
  correctionId?: string;
};

export function applyStepRepairCorrection(
  attempt: WorkbookV2Attempt,
  itemId: string,
  result: {
    parentSubmissionId: string;
    parentSubmissionRev: number;
    correctionVerdict: string;
    stepVerdicts: readonly StepVerdictWire[];
  },
): WorkbookV2Attempt {
  if (attempt.id !== result.parentSubmissionId || attempt.rev !== result.parentSubmissionRev) return attempt;
  const corrected = new Set(attempt.correctedItemIds);
  if (result.correctionVerdict === 'correct') corrected.add(itemId);
  else corrected.delete(itemId);
  const corrections = attempt.corrections
    ? Object.fromEntries(Object.entries(attempt.corrections).filter(([key]) => key !== itemId))
    : undefined;
  return {
    ...attempt,
    correctedItemIds: [...corrected],
    ...(corrections && Object.keys(corrections).length ? { corrections } : {}),
    stepVerdicts: { ...attempt.stepVerdicts, [itemId]: result.stepVerdicts },
  };
}

export function resolveQuestionCorrection(
  attempt: WorkbookV2Attempt | null | undefined,
  itemId: string | undefined,
  correctionItemIds: ReadonlySet<string>,
  correctedItemIds: ReadonlySet<string>,
): QuestionCorrectionState | undefined {
  if (!attempt || !itemId || !correctionItemIds.has(itemId) || typeof attempt.rev !== 'number') return undefined;
  const recorded = correctedItemIds.has(itemId);
  const rec = attempt.corrections;
  const saved = rec && Object.hasOwn(rec, itemId) ? rec[itemId] : undefined;
  const note = recorded && typeof saved?.note === 'string' && saved.note.trim() ? saved.note : undefined;
  return {
    attemptRev: attempt.rev,
    recorded,
    ...(note ? { note, ...(saved?.id ? { correctionId: saved.id } : {}) } : {}),
  };
}

export function MarkCorrectedButton({ busy, recorded, savedNote, onMark }: {
  busy: boolean; recorded: boolean; savedNote?: string | undefined;
  onMark?: ((reflection: CorrectionReflection) => void) | undefined;
}) {
  const [note, setNote] = useState('');
  const [share, setShare] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  if (recorded) {
    const reflection = typeof savedNote === 'string' && savedNote.trim() ? savedNote : undefined;
    if (!reflection) return <Chip tone="sage" className="wbv2-corrected-badge">已订正</Chip>;
    return (
      <div className="wbv2-correction-recorded">
        <div className="wbv2-correction-recorded-head">
          <Chip tone="sage" className="wbv2-corrected-badge">已订正</Chip>
          <button
            type="button" className="wbv2-correction-toggle"
            aria-expanded={expanded} aria-controls={panelId}
            onClick={() => setExpanded(open => !open)}
          >
            {expanded ? '收起订正反思' : '查看订正反思'}
          </button>
        </div>
        {expanded && (
          <section id={panelId} className="wbv2-correction-reflection" aria-label="本次订正反思">
            <p className="wbv2-correction-reflection-kicker">本次订正反思（仅本人回看，与下方自留口诀分开保存）</p>
            <p className="wbv2-correction-reflection-body">{reflection}</p>
          </section>
        )}
      </div>
    );
  }
  if (!onMark) return null;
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
