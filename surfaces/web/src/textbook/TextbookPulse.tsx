import { createContext, lazy, Suspense, useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { submissionId } from '../api';
import { navigateSpa } from '../shared/safe-navigation';
import { openDeskLens } from '../shell/desk-lens-events';
import { DialogHost } from '../ui';
import { useVisibleDocument } from '../workbook-presentation';
import { pulseLabels as labels, type PulseConcept, type PulseReader, type PulseRows } from './pulse-projection';
import './pulse.css';

const WorkbookSurface = lazy(() => import('../workbook-v2').then(m => ({ default: m.WorkbookSurface })));
type Selection = { blockId: string; conceptId: string };
const Pulse = createContext<{
  rows: PulseRows;
  requestFor: (key: string) => string;
  selected: Selection | null;
  toggle: (v: Selection | null) => void;
  openPaper: (id: string) => void;
} | null>(null);

export function TextbookPulse({ initial, read, children }: { initial: PulseRows; read: PulseReader; children: ReactNode }) {
  const visible = useVisibleDocument();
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
    return () => {
      window.removeEventListener('focus', refreshPage);
      window.removeEventListener('pageshow', refreshPage);
    };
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
    void read(ctrl.signal)
      .then(res => {
        if (!ctrl.signal.aborted) setRows(res);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [visible, refresh, read]);

  const close = () => {
    setPaper(undefined);
    select(null);
    if (selected) document.getElementById('tb-' + selected.blockId)?.focus({ preventScroll: true });
    reload(n => n + 1);
  };

  return (
    <Pulse.Provider
      value={{
        rows,
        selected,
        toggle: v => {
          select(v);
          if (v) reload(n => n + 1);
        },
        openPaper: setPaper,
        requestFor: key => {
          const id = intents.current.get(key) ?? submissionId();
          intents.current.set(key, id);
          return id;
        },
      }}
    >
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
        return (
          <div key={row.conceptId} className="tb-pulse-mark">
            <button
              type="button"
              aria-expanded={open}
              aria-label={`${row.conceptId} · ${labels[row.state]}`}
              onClick={() => pulse.toggle(open ? null : { blockId, conceptId: row.conceptId })}
            >
              <span {...{ elementtiming: 'textbook-mastery-pulse' }}>{labels[row.state]}</span>
            </button>
            {open && (
              <div
                className="tb-menu tb-pulse-popup"
                onKeyDown={e => {
                  if (e.key === 'Escape') {
                    pulse.toggle(null);
                    document.getElementById('tb-' + blockId)?.focus();
                  }
                }}
              >
                {row.candidate ? (
                  <Claim key={row.candidate.key} candidate={row.candidate} requestFor={pulse.requestFor} open={pulse.openPaper} />
                ) : (
                  <>
                    <small>还没有这节的练习</small>
                    <button
                      type="button"
                      onClick={() => {
                        const href = document
                          .getElementById('tb-' + blockId)
                          ?.querySelector<HTMLAnchorElement>('a[href^="/companion?record="]')
                          ?.getAttribute('href');
                        if (href) navigateSpa(href);
                      }}
                    >
                      问同伴
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const anchorText = document.getElementById('tb-' + blockId)?.textContent?.trim().slice(0, 180);
                    openDeskLens('backtrace', {
                      title: `${row.conceptId} · ${labels[row.state]}`,
                      conceptId: row.conceptId,
                      conceptTitle: row.conceptId,
                      summary: `活教材掌握脉冲：${labels[row.state]}`,
                      ...(row.history
                        ? {
                            mistakeSummary:
                              row.history.kind === 'recent-error'
                                ? '存在近期错题，可在桌面透镜直接回溯原卷。'
                                : '存在历史稳固作答，可在桌面透镜核对证据。',
                          }
                        : {}),
                      ...(anchorText ? { anchorText } : {}),
                    });
                    pulse.toggle(null);
                  }}
                >
                  透镜查证
                </button>
                {row.history && <a href={row.history.href}>{row.history.kind === 'recent-error' ? '回看最近错题' : '回看旧稳题'}</a>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Claim({
  candidate,
  open,
  requestFor,
}: {
  candidate: NonNullable<PulseConcept['candidate']>;
  open: (id: string) => void;
  requestFor: (key: string) => string;
}) {
  const pending = useRef(false);
  const live = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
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
    } catch {
      if (live.current) setError(true);
    } finally {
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
