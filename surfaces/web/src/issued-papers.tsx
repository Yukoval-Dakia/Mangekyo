import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { api, formatLearnerError, remember, remembered, sanitizeLearnerText } from './api';
import { subscribeDeletionWatermark } from './deletion-watermark';
import { IssuedPaperReview, IssuedPaperView, hasPresentation, type IssuedPaper } from './issued-paper-view';
import { PaperReturnUpload, type ReturnSource } from './issued-papers-upload';
import { Button } from './ui';
import { PdfExportButton, PdfExportReturnControls } from './workbook-v2/PdfExportReturnControls';
import { PageTitle, ReadState, useResource } from './workspace';
import './issued-papers.css';

type Candidate = {
  title: string;
  source: { id: string; rev: number };
  epoch: string;
  extraction?: { derivationId: string; sourceRev: number; modelMethod: string };
};
type Catalog = {
  sources: Candidate[];
  returns: ReturnSource[];
  issued: { issuanceId: string; title: string; pageCount: number; issuedAt?: string }[];
};

const path = '/capture/papers';
const candidateKey = ({ source, epoch, extraction }: Candidate) => JSON.stringify([source, epoch, extraction]);

function issueLabel(item: Catalog['issued'][number], ordinal: number) {
  // 发行标识是内容摘要，不能当作带时间的 ULID 解码。仅记录本机确认的新发行。
  const date = Date.parse(item.issuedAt ?? remembered('paper-issued:' + item.issuanceId) ?? '');
  const when = Number.isFinite(date) ? new Date(date).toLocaleDateString('zh-CN') + ' 发行 · ' : '';
  return `${item.pageCount} 页 · ${when}第 ${ordinal} 份`;
}

export default function IssuedPapers({ embedded = false }: { embedded?: boolean }) {
  const catalog = useResource<Catalog>(path);
  const data = catalog.error ? undefined : catalog.data;
  const [sourceKey, setSourceKey] = useState('');
  const [id, setId] = useState(() => new URLSearchParams(location.search).get('issuanceId') ?? '');
  const [returning, setReturning] = useState(false);
  const [runId, setRunId] = useState('');
  const [view, setView] = useState<{ paper: IssuedPaper; print: boolean }>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const candidate = data?.sources.find(item => candidateKey(item) === sourceKey);
  const issued = data?.issued.find(item => item.issuanceId === id);

  function refresh() {
    setRevision(n => n + 1);
    catalog.reload();
  }

  const refreshAfterDeletion = useEffectEvent(() => {
    generation.current++;
    setView(undefined);
    setReturning(false);
    refresh();
  });
  useEffect(() => subscribeDeletionWatermark(() => refreshAfterDeletion()), []);

  function selectPaper(next: string, upload = false) {
    setId(next);
    setReturning(upload);
    setRunId(upload ? remembered('paper-run:' + next) ?? '' : '');
    setView(undefined);
    setError('');
  }

  function changeRun(next: string) {
    remember('paper-run:' + id, next || null);
    setRunId(next);
  }

  async function openPaper(target: Candidate | string, print = false) {
    const reprint = typeof target === 'string';
    const body = reprint ? { issuanceId: target } : {
      source: target.source, epoch: target.epoch, extraction: target.extraction, layout: { lines: 32, columns: 56 },
    };
    if (busy) return;
    const opening = ++generation.current;
    setBusy(true);
    setError('');
    setView(undefined);
    try {
      const result = await api<IssuedPaper>(path + (reprint ? '/reprint' : '/issue'), { method: 'POST', body });
      if (opening !== generation.current) return;
      if (!hasPresentation(result) || (reprint && result.issuanceId !== target)) {
        setError('缺少有效的卷面展示许可。');
        return;
      }
      if (!reprint && !data?.issued.some(item => item.issuanceId === result.issuanceId)) {
        remember('paper-issued:' + result.issuanceId, new Date().toISOString());
      }
      selectPaper(result.issuanceId);
      setView({ paper: result, print });
    } catch (failure) {
      setError(formatLearnerError(failure, '未收到回执，请重新确认。'));
    } finally {
      if (!reprint) catalog.reload();
      setBusy(false);
    }
  }

  return (
    <div className={embedded ? 'issued-papers issued-papers--embedded' : 'issued-papers'}>
      <div className="print-controls">
        {!embedded && (
          <>
            <a className="back-link" href="/papers">‹ 返回试卷</a>
            <PageTitle title="纸面试卷" />
          </>
        )}
        <ReadState resource={catalog} />
        {error && <p role="alert">{error}</p>}
        {data && (
          <>
            <section className="issued-panel">
              <h2>发行纸卷</h2>
              {data.sources.length ? (
                <div className="study-actions" role="group" aria-label="卷面来源">
                  {data.sources.map((item, index) => {
                    const key = candidateKey(item);
                    return (
                      <Button key={key} size="sm" variant={sourceKey === key ? 'tonal' : 'outlined'}
                        aria-pressed={sourceKey === key} disabled={busy} onClick={() => setSourceKey(key)}>
                        {sanitizeLearnerText(item.title) || '试卷'} · {index + 1}
                      </Button>
                    );
                  })}
                  <Button size="sm" disabled={!candidate || busy} onClick={() => candidate && void openPaper(candidate)}>
                    发行纸卷
                  </Button>
                </div>
              ) : <p className="issued-empty">当前没有获准发行的来源。</p>}
            </section>
            <h2>已发行试卷</h2>
            {!data.issued.length && <p className="issued-empty">当前没有可读取的发行记录。</p>}
            {data.issued.map((item, index) => {
              const { issuanceId, pageCount } = item;
              const active = returning && id === issuanceId;
              const open = (print: boolean) => void openPaper(issuanceId, print);
              return (
                <article key={issuanceId} className="issued-panel">
                  <header className="issued-panel-heading">
                    <h3><button className="issued-title" title="查看冻结卷面" disabled={busy} onClick={() => open(false)}>
                      {sanitizeLearnerText(item.title) || '纸面试卷'}
                    </button></h3>
                    <p>{issueLabel(item, data.issued.length - index)}</p>
                  </header>
                  <div className="study-actions">
                    <PdfExportButton issuanceId={issuanceId} onExported={catalog.reload} />
                    <Button size="sm" variant="outlined" disabled={busy} onClick={() => open(true)}>重印</Button>
                    <Button size="sm" variant="tonal" disabled={busy} aria-expanded={active}
                      onClick={() => selectPaper(issuanceId, !active)}>拍照交回</Button>
                  </div>
                  {active && (
                    <>
                      <PaperReturnUpload key={runId} issuanceId={id} pageCount={pageCount} originals={data.returns}
                        retryId={runId} busy={busy} setBusy={setBusy} reload={refresh} />
                      <div className="study-actions">
                        <span className="issued-meta">{runId ? '另一次作答' : '首次作答'}</span>
                        <Button size="sm" variant="text" disabled={busy} onClick={() => {
                          const bytes = crypto.getRandomValues(new Uint8Array(13));
                          changeRun(Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('').toUpperCase());
                        }}>开始另一次作答</Button>
                        {runId && <Button size="sm" variant="text" disabled={busy} onClick={() => changeRun('')}>返回首次作答</Button>}
                      </div>
                    </>
                  )}
                </article>
              );
            })}
          </>
        )}
        <PdfExportReturnControls onReturned={next => { selectPaper(next); refresh(); }} />
      </div>
      {issued && view?.paper.issuanceId === id && <IssuedPaperView paper={view.paper} print={view.print} />}
      {issued && (
        <div className="print-controls">
          <IssuedPaperReview key={revision} issuanceId={id} {...(runId ? { runId } : {})} />
        </div>
      )}
    </div>
  );
}
