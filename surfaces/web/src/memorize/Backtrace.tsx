import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useVisibleDocument } from '../workbook-presentation';
import { answerLabel } from './answer-label';
import { fetchMemorizeCard, type Occurrence } from './api';
import { FormulaText, hasFormulaMarkup } from './FormulaText';
import { occurrenceSourceHref } from './session-model';
import { subscribeSourceRechecks } from './source-rechecks';

export function Backtrace({ occurrenceId, onClose }: { readonly occurrenceId: string; readonly onClose: () => void }) {
  const [live, setLive] = useState<Occurrence | null>(null);
  const [failed, setFailed] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const foreground = useVisibleDocument();

  useLayoutEffect(() => {
    let request: AbortController | undefined;
    const revalidate = () => {
      request?.abort();
      setLive(null); setFailed(false);
      if (!foreground) return;
      const { signal } = request = new AbortController();
      void fetchMemorizeCard(occurrenceId, signal).then(
        value => { if (!signal.aborted) setLive(value); },
        () => { if (!signal.aborted) setFailed(true); },
      );
    };
    const unsubscribe = subscribeSourceRechecks(revalidate);
    revalidate();
    return () => { request?.abort(); unsubscribe(); };
  }, [occurrenceId, foreground]);

  useEffect(() => { anchor.current?.scrollIntoView({ block: 'center' }); }, [live]);
  const view = foreground && live?.id === occurrenceId ? live : null;
  const label = answerLabel(view?.answer);
  const directHref = occurrenceSourceHref(view ?? undefined);

  return (
    <section className="backtrace" aria-label="原题回看">
      <header className="backtrace-top">
        <button type="button" className="tonal-button recite-back" onClick={onClose}>‹ 返回继续背</button>
        {view && <span><FormulaText text={view.mark.head} /></span>}
      </header>
      {failed && <p className="m3-card backtrace-box" role="status">这处原题当前无法回看。来源材料可能已改为仅保存、撤回或永久删除。</p>}
      {!failed && view && (
        <>
          <p className="backtrace-meta">
            <span>{view.title}{view.questionTitle ? ` · ${view.questionTitle}` : ''}</span>
            {directHref && <a className="m3-chip m3-chip--interactive" href={directHref}>直达原处 ↗</a>}
          </p>
          <div className="m3-card backtrace-snapshot" ref={anchor}>
            <span className="m3-chip backtrace-tag" data-tone="amber">定位出处</span>
            {hasFormulaMarkup(view.text) ? <FormulaText text={view.text} />
              : <>{view.text.slice(0, view.mark.start)}<mark>{view.text.slice(view.mark.start, view.mark.end)}</mark>{view.text.slice(view.mark.end)}</>}
          </div>
          <div className="m3-card backtrace-box" data-tone={label?.tone ?? 'info'}>
            <h2>当时作答 <span className="m3-chip" data-tone={label?.tone === 'ok' ? 'sage' : label?.tone === 'warn' ? 'amber' : 'neutral'}>{label?.text ?? '当时未交卷'}</span></h2>
            <p>{view.answer?.text ? <>你的当时作答：<FormulaText text={view.answer.text} /></> : view.answer?.state === 'unsubmitted' ? '标记此处时本题尚未交卷' : '结果未知'}</p>
          </div>
        </>
      )}
      <footer className="backtrace-foot"><button type="button" className="tonal-button backtrace-return" onClick={onClose}>{view ? <>返回继续背（<FormulaText text={view.mark.head} />）</> : '返回继续背'}</button></footer>
    </section>
  );
}
