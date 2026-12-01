import { useState } from 'react';
import { Disclosure } from '../components/Disclosure';
import MathText from '../math-text.tsx';
import { reevaluateGradeAppeal, saveSelfEvaluation, submitGradeAppeal } from './api.ts';
import type { AppealView, SelfEvaluationVerdict, SelfEvaluationView } from './types.ts';

const selfLabels = { mastered: '已掌握', partial: '半懂待固', need_help: '仍需帮助' } as const;
const verdictLabels: Record<string, string> = {
  correct: '正确', partial: '部分正确', incorrect: '错误', pending: '待判', unanswered: '未作答', 'self-check': '对照自查',
};
const outcomeLabels = { upheld: '维持原判', partially_upheld: '部分改判', overturned: '改判通过' } as const;

export type ReviewActionsProps = {
  paperId: string;
  attemptId: string;
  itemId: string;
  self?: SelfEvaluationView | undefined;
  appeal?: AppealView | undefined;
  suggestPartial: boolean;
  onSelf: (value: SelfEvaluationView) => void;
  onAppeal: (value: AppealView) => void;
};

function GradeRecord({ entry }: { entry: AppealView['history'][number] }) {
  const prior = entry.priorAssessmentSnapshot;
  const score = prior.score;
  return (
    <div className="wbv2-feedback-value">
      <p>原判 {verdictLabels[prior.verdict] ?? prior.verdict}{score && ` · ${score.earned} / ${score.maximum}`} · 作答版本 {prior.attemptRef.rev}</p>
      {prior.feedback && <MathText text={prior.feedback} />}
    </div>
  );
}

export function ReviewActionsCard({ paperId, attemptId, itemId, self, appeal, suggestPartial, onSelf, onAppeal }: ReviewActionsProps) {
  const [verdict, setVerdict] = useState<SelfEvaluationVerdict | undefined>(self?.verdict);
  const [note, setNote] = useState(self?.note ?? '');
  const [selfBusy, setSelfBusy] = useState(false);
  const [selfError, setSelfError] = useState('');
  const [appealBusy, setAppealBusy] = useState(false);
  const [appealError, setAppealError] = useState('');
  const [reason, setReason] = useState('');

  const save = async () => {
    if (!verdict || selfBusy) return;
    setSelfError('');
    setSelfBusy(true);
    try { onSelf(await saveSelfEvaluation(paperId, attemptId, itemId, verdict, note)); }
    catch (error) { setSelfError(error instanceof Error ? error.message : '自评保存失败，请重试。'); }
    finally { setSelfBusy(false); }
  };
  const requestReview = async (retry: boolean) => {
    if (appealBusy) return;
    setAppealError('');
    setAppealBusy(true);
    try {
      const next = retry ? await reevaluateGradeAppeal(paperId, attemptId, itemId)
        : await submitGradeAppeal(paperId, attemptId, itemId, reason);
      onAppeal(next);
      setReason('');
    } catch (error) { setAppealError(error instanceof Error ? error.message : '复核请求失败，请重试。'); }
    finally { setAppealBusy(false); }
  };

  const changed = verdict !== self?.verdict || note.trim() !== (self?.note ?? '');
  const resolution = appeal?.status === 'resolved' ? appeal.resolution : undefined;
  const currentHistoryIndex = appeal?.history.findLastIndex(entry =>
    entry.priorAssessmentSnapshot.attemptRef.id === appeal.priorAssessmentSnapshot.attemptRef.id &&
    entry.priorAssessmentSnapshot.attemptRef.rev === appeal.priorAssessmentSnapshot.attemptRef.rev &&
    entry.submittedAt === appeal.submittedAt && entry.reason === appeal.reason && entry.status === appeal.status &&
    (entry.status === 'pending' || entry.resolution.resolvedAt === resolution?.resolvedAt)) ?? -1;
  const savedSelf = self?.verdict !== undefined && self?.verdict !== null;
  return (
    <div className="wbv2-review-actions">
      <Disclosure className="wbv2-review-disclosure" variant="inline" defaultOpen={savedSelf}
        summary={savedSelf ? '已记录你的自评 · 点此修改' : '判得不对？改判本题'}>
      <section className="wbv2-review-action" aria-label="本人自评">
        <p className="wbv2-confirm-text">自评独立保存，正式判分以评阅结果为准。</p>
        <div className="wbv2-confirm-actions" role="group" aria-label="自评选项">
          {(Object.entries(selfLabels) as [SelfEvaluationVerdict, string][]).map(([id, label]) => (
            <button type="button" key={id} className="wbv2-btn wbv2-btn--tonal wbv2-review-chip"
              aria-pressed={verdict === id} disabled={selfBusy} onClick={() => setVerdict(id)}>{label}</button>
          ))}
        </div>
        {suggestPartial && !verdict && <p className="wbv2-confirm-text">这题有部分得分，可以从「半懂待固」开始自评。</p>}
        {verdict && (
          <form className="wbv2-review-form" onSubmit={event => { event.preventDefault(); void save(); }}>
            <input type="text" maxLength={1000} value={note} aria-label="自评备注（选填）" placeholder="自评备注（选填）"
              onChange={event => setNote(event.currentTarget.value)} disabled={selfBusy} />
            <button type="submit" className="wbv2-btn wbv2-btn--tonal" disabled={selfBusy || !changed}>
              {selfBusy ? '正在保存…' : self && !changed ? '已保存' : '保存自评'}
            </button>
          </form>
        )}
        {selfError && <p className="wbv2-error" role="alert">{selfError}</p>}
      </section>
      </Disclosure>
      <section className="wbv2-review-action" aria-label="判分申诉复核">
        {appeal && (
          <>
            <p role="status">
              <span className="wbv2-verdict is-info">{appeal.stale ? '此前作答版本' : resolution ? outcomeLabels[resolution.outcome] : '待复核'}</span>
              {resolution?.score && ` 得分 ${resolution.score.earned} / ${resolution.score.maximum}`}
            </p>
            {resolution ? <MathText text={resolution.rationale} /> : appeal.status === 'pending' && <p>{appeal.message}</p>}
            <Disclosure variant="inline" summary="查看原判记录">
              <GradeRecord entry={appeal} />
              <p>申诉理由</p>
              <MathText text={appeal.reason} />
              {appeal.history.map((entry, index) => index === currentHistoryIndex ? null : (
                <Disclosure variant="inline" key={`${entry.submittedAt}:${index}`}
                  summary={`此前申诉 · 作答版本 ${entry.priorAssessmentSnapshot.attemptRef.rev}`}>
                  <GradeRecord entry={entry} />
                  {entry.status === 'resolved' && <MathText text={outcomeLabels[entry.resolution.outcome] + ' · ' + entry.resolution.rationale} />}
                </Disclosure>
              ))}
            </Disclosure>
            {appeal.status === 'pending' && !appeal.stale &&
              <button type="button" className="wbv2-btn wbv2-btn--tonal" disabled={appealBusy} onClick={() => void requestReview(true)}>
                {appealBusy ? '复核中…' : '请求复核'}
              </button>}
          </>
        )}
        {(!appeal || appeal.stale) && (
          <Disclosure variant="inline" summary="对判分有异议 · 申诉复核">
            <form className="wbv2-review-action" onSubmit={event => { event.preventDefault(); void requestReview(false); }}>
              <textarea rows={3} maxLength={2000} value={reason} aria-label="申诉理由" placeholder="哪一步应得分？请说明理由。"
                onChange={event => setReason(event.currentTarget.value)} disabled={appealBusy} required />
              <p className="wbv2-confirm-text">模型复核会核对原卷、作答、原判和你的申诉理由。</p>
              <button type="submit" className="wbv2-btn wbv2-btn--tonal" disabled={appealBusy || !reason.trim()}>
                {appealBusy ? '提交并复核中…' : '提交申诉'}
              </button>
            </form>
          </Disclosure>
        )}
        {appealError && <p className="wbv2-error" role="alert">{appealError}</p>}
      </section>
    </div>
  );
}
