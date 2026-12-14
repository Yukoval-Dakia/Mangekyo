import { createContext, lazy, Suspense, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { MasteryEvidence } from '../memory-overview/MasteryEvidence';
import { submissionId } from '../api';
import { navigateSpa } from '../shared/safe-navigation';
import { openDeskLens } from '../shell/desk-lens-events';
import { DialogHost } from '../ui';
import { pulseLabels as labels, type PulseConcept, type PulseReader, type PulseRows } from './pulse-projection';
import './pulse.css';

const WorkbookSurface = lazy(() => import('../workbook-v2').then(m => ({ default: m.WorkbookSurface })));
const onVis = (cb: () => void) => {
  document.addEventListener('visibilitychange', cb);
  return () => document.removeEventListener('visibilitychange', cb);
};
type Selection = { blockId: string; conceptId: string };
type PulseCtx = {
  refresh: () => void;
  rows: PulseRows; requestFor: (key: string) => string; selected: Selection | null;
  toggle: (v: Selection | null) => void; openPaper: (id: string) => void;
  conceptTitles?: ReadonlyMap<string, string>;
};
const Pulse = createContext<PulseCtx | null>(null);

export function TextbookPulse({ initial, read, conceptTitles, children }: {
  initial: PulseRows; read: PulseReader; conceptTitles?: ReadonlyMap<string, string>; children: ReactNode;
}) {
  const visible = useSyncExternalStore(onVis, () => document.visibilityState === 'visible', () => true);
  const [rows, setRows] = useState(initial);
  const [selected, select] = useState<Selection | null>(null);
  const [paper, setPaper] = useState<string>();
  const [refresh, reload] = useState(0);
  const leftPage = useRef(false);
  const intents = useRef(new Map<string, string>());

  useLayoutEffect(() => {
    const refreshPage = () => {
      select(null);
      setPaper(undefined);
      reload(n => n + 1);
    };
    window.addEventListener('focus', refreshPage);
    window.addEventListener('pageshow', refreshPage);
    return () => { window.removeEventListener('focus', refreshPage); window.removeEventListener('pageshow', refreshPage); };
  }, []);

  useLayoutEffect(() => {
    if (!visible) {
      leftPage.current = true;
      setRows(new Map());
      select(null);
      setPaper(undefined);
      return;
    }
    if (refresh === 0 && !leftPage.current) return;
    const ctrl = new AbortController();
    setRows(new Map());
    void read(ctrl.signal).then(res => { if (!ctrl.signal.aborted) setRows(res); }).catch(() => {});
    return () => ctrl.abort();
  }, [visible, refresh, read]);

  const close = () => {
    setPaper(undefined);
    select(null);
    if (selected) document.getElementById('tb-' + selected.blockId)?.focus({ preventScroll: true });
    reload(n => n + 1);
  };

  return (
    <Pulse.Provider value={{
      refresh: () => reload(n => n + 1),
      rows, selected, ...(conceptTitles ? { conceptTitles } : {}), openPaper: setPaper,
      toggle: v => { select(v); if (v) reload(n => n + 1); },
      requestFor: key => {
        const id = intents.current.get(key) ?? submissionId();
        intents.current.set(key, id);
        return id;
      },
    }}>
      {children}
      {paper && visible && (
        <DialogHost open onClose={close} title="原地测一题" variant="modal">
          <Suspense fallback={<p role="status">正在打开试卷…</p>}>
            <WorkbookSurface key={paper} paperId={paper} singleQuestionOnly />
          </Suspense>
        </DialogHost>
      )}
    </Pulse.Provider>
  );
}

export function BlockPulseMarks({ blockId }: { blockId: string }) {
  const pulse = useContext(Pulse);
  const concepts = pulse?.rows.get(blockId);
  if (!pulse || !concepts?.length) return null;
  return (
    <div className="tb-pulse-marks">
      {concepts.map(row => {
        const open = pulse.selected?.blockId === blockId && pulse.selected.conceptId === row.conceptId;
        const resolved = pulse.conceptTitles?.get(row.conceptId);
        const title = resolved ?? '相关知识点';
        const stateLabel = labels[row.state];
        return (
          <div key={row.conceptId} className="tb-pulse-mark">
            <button type="button" aria-expanded={open} aria-label={`${title} · ${stateLabel}`} title={title}
              onClick={() => pulse.toggle(open ? null : { blockId, conceptId: row.conceptId })}>
              <span {...{ elementtiming: 'textbook-mastery-pulse' }}>{resolved ? `${title} · ${stateLabel}` : stateLabel}</span>
            </button>
            {open && (
              <div className="tb-menu tb-pulse-popup" onKeyDown={e => {
                if (e.key === 'Escape') { pulse.toggle(null); document.getElementById('tb-' + blockId)?.focus(); }
              }}>
                <MasteryEvidence conceptId={row.conceptId} onChange={pulse.refresh}
                  basis={row.history?.kind === 'recent-error' ? '最近有题做错了' : row.history ? '之前独立答对过' : undefined} />
                {row.candidate ? (
                  <Claim key={row.candidate.key} candidate={row.candidate} requestFor={pulse.requestFor} open={pulse.openPaper} />
                ) : (
                  <>
                    <small>还没有这节的练习</small>
                    <button type="button" onClick={() => {
                      const href = document.getElementById('tb-' + blockId)
                        ?.querySelector<HTMLAnchorElement>('a[href^="/companion?record="]')?.getAttribute('href');
                      if (href) navigateSpa(href);
                    }}>问同伴</button>
                  </>
                )}
                <button type="button" onClick={() => {
                  const article = document.getElementById('tb-' + blockId);
                  const anchorText = article?.querySelector('[data-sediment-kind="own_words"]')
                    ? undefined : article?.textContent?.trim().slice(0, 180);
                  openDeskLens('backtrace', {
                    title: `${title} · ${stateLabel}`, conceptId: row.conceptId, conceptTitle: title,
                    summary: `活教材掌握脉冲：${stateLabel}`,
                    ...(row.history ? {
                      mistakeSummary: row.history.kind === 'recent-error'
                        ? '最近有题做错了，可以在同伴侧栏回看原卷。'
                        : '你之前答对过，可以在同伴侧栏查看作答记录。',
                    } : {}),
                    ...(anchorText ? { anchorText } : {}),
                  });
                  pulse.toggle(null);
                }}>在同伴侧栏查看记录</button>
                {row.history && <a href={row.history.href}>{row.history.kind === 'recent-error' ? '回看最近错题' : '回看旧稳题'}</a>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Claim({ candidate, open, requestFor }: {
  candidate: NonNullable<PulseConcept['candidate']>; open: (id: string) => void; requestFor: (key: string) => string;
}) {
  const pending = useRef(false);
  const live = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  async function claim() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(false);
    try {
      const paper = await candidate.issue(requestFor(candidate.key));
      if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(paper.id)) throw new Error();
      if (live.current) open(paper.id);
    } catch { if (live.current) setError(true); } finally {
      pending.current = false;
      if (live.current) setBusy(false);
    }
  }
  return (
    <button type="button" disabled={busy} onClick={claim}>
      {busy ? '正在打开…' : error ? '题目暂时打不开 · 重试' : '练 1 题'}
    </button>
  );
}
