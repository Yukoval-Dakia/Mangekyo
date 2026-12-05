import { useState } from 'react';
import { api, ApiError } from '../api';
import { ReadState, useResource } from '../workspace';
import { ExamPostmortem, type Postmortem } from './exam-postmortem';
import { PaperOverlay, type PaperOverlayPage } from './paper-overlay';

type Review = {
  readonly realExam: boolean;
  readonly choices: Readonly<Record<string, 'first' | 'second' | 'insufficient-evidence'>>;
  readonly tailReason?: 'no_time' | 'calculation';
  readonly examAt?: number;
};
type View = {
  readonly runId: string;
  readonly revision: number | null;
  readonly review: Review;
  readonly pages: readonly PaperOverlayPage[];
  readonly postmortem: Postmortem | null;
  readonly execution_fingerprint: { readonly counts: readonly Count[]; readonly preExamChecks: readonly Count[] };
};
type Count = { readonly type: string; readonly papers: number; readonly check: string };

function localExamTime(timestamp?: number) {
  if (timestamp === undefined) return '';
  const date = new Date(timestamp);
  return new Date(timestamp - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function PaperOverlayReview({ path, runId }: { readonly path: string; readonly runId?: string }) {
  const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
  const resource = useResource<View>(path + query);
  const [latest, setLatest] = useState<View>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [diagnosing, setDiagnosing] = useState<string>();
  const view = resource.error ? undefined : latest ?? resource.data;
  async function save(review: Review) {
    if (!view?.revision || busy || diagnosing) return;
    setBusy(true);
    setError('');
    try {
      setLatest(await api<View>(path, { method: 'POST', body: { ...(runId ? { runId } : {}), revision: view.revision, review } }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '这次选择暂未保存。');
      setLatest(undefined);
      resource.reload();
    } finally { setBusy(false); }
  }
  async function diagnose(sourceId: string) {
    if (busy || diagnosing) return;
    setDiagnosing(sourceId);
    setError('');
    try {
      setLatest(await api<View>(path + '/diagnostic', {
        method: 'POST', body: { ...(runId ? { runId } : {}), sourceId },
      }));
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '本页诊断暂不可用。');
      setLatest(undefined);
      resource.reload();
    } finally { setDiagnosing(undefined); }
  }
  const fingerprint = view?.execution_fingerprint;
  return <section className="issued-panel paper-process-review" aria-label="拍回作答分析">
    <h2>拍回作答分析</h2>
    <ReadState resource={resource}/>
    {error && <p role="alert">{error}</p>}
    {view && !view.pages.length && <p>暂无可用的纸面步骤。可用学习用途拍回清楚的原图。</p>}
    {diagnosing && <p role="status">正在分析本页笔迹…</p>}
    {view?.pages.map(page => <PaperOverlay key={page.sourceId} page={page} busy={busy || Boolean(diagnosing)}
      diagnose={page.canDiagnosePdf ? () => void diagnose(page.sourceId) : undefined}
      image={stepId => {
        const params = new URLSearchParams(query);
        params.set('sourceId', page.sourceId);
        params.set('page', String(page.page));
        if (stepId) params.set('stepId', stepId);
        return `/api${path}/image?${params}`;
      }}
      selectReading={(id, choice) => void save({ ...view.review, choices: { ...view.review.choices, [id]: choice } })}/>)}
    {view && view.pages.length > 0 && (view.postmortem
      ? <ExamPostmortem report={view.postmortem} busy={busy || Boolean(diagnosing)}
        onTailReason={tailReason => void save({ ...view.review, tailReason })}/>
      : <div><button type="button" className="tonal-button" disabled={busy || Boolean(diagnosing)}
        onClick={() => void save({ ...view.review, realExam: true })}>标为实考卷</button></div>)}
    {view && fingerprint && fingerprint.counts.length > 0 && <>
      <h3>个人易错提醒</h3>
      <ul>{fingerprint.counts.map(count => <li key={count.type}>{count.check} · {count.papers} 份作答有记录</li>)}</ul>
      <form className="study-actions" onSubmit={event => {
          event.preventDefault();
          const time = Date.parse(String(new FormData(event.currentTarget).get('examAt') ?? ''));
          if (Number.isFinite(time)) void save({ ...view.review, examAt: time });
        }}>
        <label className="field issued-field">下次考试时间
          <input type="datetime-local" name="examAt" required defaultValue={localExamTime(view.review.examAt)} disabled={busy || Boolean(diagnosing)}/>
        </label>
        <button type="submit" className="tonal-button" disabled={busy || Boolean(diagnosing)}>保存时间</button>
      </form>
      {fingerprint.preExamChecks.length > 0 && <>
        <h3>考前自查</h3>
        <ul>{fingerprint.preExamChecks.map(count => <li key={count.type}>{count.check}</li>)}</ul>
      </>}
    </>}
  </section>;
}
