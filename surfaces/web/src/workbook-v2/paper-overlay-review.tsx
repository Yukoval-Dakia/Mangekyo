import { useEffect, useRef, useState } from 'react';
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

export function PaperOverlayReview({ path, runId }: { readonly path: string; readonly runId?: string }) {
  const query = runId ? `?runId=${encodeURIComponent(runId)}` : '';
  const resource = useResource<View>(path + query);
  const [latest, setLatest] = useState<View>();
  const [busyMode, setBusyMode] = useState<'save' | 'diagnose' | null>(null);
  const [error, setError] = useState('');
  const view = resource.error ? undefined : latest ?? resource.data;
  const busy = busyMode !== null;
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => {
    setLatest(undefined);
    setBusyMode(null);
    setError('');
    return () => {
      inFlight.current?.abort();
      inFlight.current = null;
    };
  }, [path, runId]);

  async function runAction(
    mode: 'save' | 'diagnose', endpoint: string, body: object, fallbackError: string,
  ) {
    if (inFlight.current) return false;
    const controller = new AbortController();
    inFlight.current = controller;
    const { signal } = controller;
    setBusyMode(mode);
    setError('');
    try {
      const payload = { ...(runId ? { runId } : {}), ...body };
      type Pending = { state: 'pending'; generation: string };
      const request = (input: object) => api<View | Pending>(endpoint, { method: 'POST', body: input, signal });
      let result = await request(payload);
      for (let i = 0; 'state' in result && i < 20; i++) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        signal.throwIfAborted();
        result = await request({ ...payload, generation: result.generation });
      }
      signal.throwIfAborted();
      if ('state' in result) {
        setError('本页仍在后台分析，稍后刷新复盘即可查看。');
        return false;
      }
      setLatest(result);
      return true;
    } catch (failure) {
      if (signal.aborted) return false;
      setError(formatLearnerError(failure, fallbackError));
      setLatest(undefined);
      resource.reload();
      return false;
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        setBusyMode(null);
      }
    }
  }

  const save = (review: Review) => view?.revision
    ? runAction('save', path, { revision: view.revision, review }, '这次选择暂未保存。')
    : false;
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
        <PaperOverlay key={`${view.runId}.${page.sourceId}.${page.page}`} page={page} busy={busy}
          diagnose={page.canDiagnosePdf ? () => diagnose(page.sourceId) : undefined}
          image={(stepId, firstPass) => {
            const params = new URLSearchParams(query);
            params.set('sourceId', page.sourceId);
            params.set('page', String(page.page));
            if (stepId) params.set('stepId', stepId);
            if (firstPass) params.set('layer', 'ink');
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
