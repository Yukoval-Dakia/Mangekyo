import { useState } from 'react';
import { api, formatLearnerError } from '../api';
import { ReadState, useResource } from '../workspace';
import { ExamPostmortem, type Postmortem } from './exam-postmortem';
import { PaperOverlay, type PaperOverlayPage } from './paper-overlay';

type Review = {
  readonly realExam: boolean;
  readonly choices: Readonly<Record<string, 'first' | 'second' | 'insufficient-evidence'>>;
  readonly tailReason?: 'no_time' | 'calculation';
  readonly examAt?: number;
};
type Count = { readonly type: string; readonly papers: number; readonly check: string };
type ProcessSignalCount = { readonly signal: 'hesitation_hotspot' | 'erase_rework'; readonly papers: number; readonly hint: string };
type View = {
  readonly runId: string;
  readonly revision: number | null;
  readonly review: Review;
  readonly pages: readonly PaperOverlayPage[];
  readonly postmortem: Postmortem | null;
  readonly execution_fingerprint: {
    readonly counts: readonly Count[];
    readonly preExamChecks: readonly Count[];
    readonly processSignals?: readonly ProcessSignalCount[];
  };
};

function localExamTime(timestamp?: number) {
  if (timestamp === undefined) return '';
  return new Date(timestamp - new Date(timestamp).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function PaperOverlayReview({ path, runId }: { readonly path: string; readonly runId?: string }) {
  const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
  const resource = useResource<View>(path + query);
  const [latest, setLatest] = useState<View>();
  const [busyMode, setBusyMode] = useState<'save' | 'diagnose' | null>(null);
  const [error, setError] = useState('');
  const view = resource.error ? undefined : latest ?? resource.data;
  const busy = busyMode !== null;

  async function runAction(mode: 'save' | 'diagnose', endpoint: string, body: object, fallbackError: string) {
    if (busy) return;
    setBusyMode(mode);
    setError('');
    try {
      setLatest(await api<View>(endpoint, { method: 'POST', body: { ...(runId ? { runId } : {}), ...body } }));
    } catch (failure) {
      setError(formatLearnerError(failure, fallbackError));
      setLatest(undefined);
      resource.reload();
    } finally {
      setBusyMode(null);
    }
  }

  const save = (review: Review) => view?.revision && void runAction('save', path, { revision: view.revision, review }, '这次选择暂未保存。');
  const diagnose = (sourceId: string) => void runAction('diagnose', path + '/diagnostic', { sourceId }, '本页诊断暂不可用。');
  const fingerprint = view?.execution_fingerprint;

  return (
    <section id="paper-review" className="issued-panel paper-process-review" aria-label="拍回作答分析">
      <h2>拍回作答分析</h2>
      <ReadState resource={resource} />
      {error && <p role="alert">{error}</p>}
      {view && !view.pages.length && <p>暂无可用的纸面步骤。可用学习用途拍回清楚的原图。</p>}
      {busyMode === 'diagnose' && <p role="status">正在分析本页笔迹…</p>}
      {view?.pages.map(page => (
        <PaperOverlay key={page.sourceId} page={page} busy={busy}
          diagnose={page.canDiagnosePdf ? () => diagnose(page.sourceId) : undefined}
          image={stepId => {
            const params = new URLSearchParams(query);
            params.set('sourceId', page.sourceId);
            params.set('page', String(page.page));
            if (stepId) params.set('stepId', stepId);
            return `/api${path}/image?${params}`;
          }}
          selectReading={(id, choice) => save({ ...view.review, choices: { ...view.review.choices, [id]: choice } })} />
      ))}
      {view && view.pages.length > 0 && (view.postmortem
        ? <ExamPostmortem report={view.postmortem} busy={busy} onTailReason={tailReason => save({ ...view.review, tailReason })} />
        : (
          <div>
            <button type="button" className="tonal-button" disabled={busy} onClick={() => save({ ...view.review, realExam: true })}>
              标为实考卷
            </button>
          </div>
        ))}
      {view && fingerprint && fingerprint.processSignals && fingerprint.processSignals.length > 0 && (
        <>
          <h3>书写过程热区信号</h3>
          <ul>{fingerprint.processSignals.map(item => (
            <li key={item.signal}>{item.hint} · {item.papers} 份作答有记录</li>
          ))}</ul>
        </>
      )}
      {view && fingerprint && fingerprint.counts.length > 0 && (
        <>
          <h3>个人易错提醒</h3>
          <ul>{fingerprint.counts.map(c => <li key={c.type}>{c.check} · {c.papers} 份作答有记录</li>)}</ul>
          <form className="study-actions" onSubmit={e => {
            e.preventDefault();
            const time = Date.parse(String(new FormData(e.currentTarget).get('examAt') ?? ''));
            if (Number.isFinite(time)) save({ ...view.review, examAt: time });
          }}>
            <label className="field issued-field">下次考试时间
              <input type="datetime-local" name="examAt" required defaultValue={localExamTime(view.review.examAt)} disabled={busy} />
            </label>
            <button type="submit" className="tonal-button" disabled={busy}>保存时间</button>
          </form>
          {fingerprint.preExamChecks.length > 0 && (
            <>
              <h3>考前自查</h3>
              <ul>{fingerprint.preExamChecks.map(c => <li key={c.type}>{c.check}</li>)}</ul>
            </>
          )}
        </>
      )}
    </section>
  );
}
