import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fetchMemorizeCard, type Occurrence } from './api';
import { answerLabel, sourceLabel } from './answer-label';
import { FormulaText, hasFormulaMarkup } from './FormulaText';
import { occurrenceSourceHref } from './session-model';
import { useVisibleDocument } from '../workbook-presentation';
import { subscribeSourceRechecks } from './source-rechecks';
/**
 * P5 原题回看：只读快照，自动定位标词位置，展示当时作答，一键返回继续背。
 * fail-closed：每次重验前清空 live，绝不回落渲染旧 occurrence 的原句/标题/作答；
 * 仅当 GET /api/memorize/card 返回最新有效结果且 foreground===true 时才渲染。
 */
export function Backtrace({ occurrenceId, siblings, onSwitch, onClose }: { readonly occurrenceId: string; readonly siblings: readonly Occurrence[]; readonly onSwitch: (id: string) => void; readonly onClose: () => void }) {
  const [live, setLive] = useState<Occurrence | null>(null);
  const [failed, setFailed] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const foreground = useVisibleDocument();
  useLayoutEffect(() => {
    let request: AbortController | undefined;
    const revalidate = () => {
      request?.abort();
      setLive(null);
      setFailed(false);
      if (!foreground) return;
      const { signal } = request = new AbortController();
      void fetchMemorizeCard(occurrenceId, signal).then(
        value => { if (!signal.aborted) setLive(value); },
        () => { if (!signal.aborted) setFailed(true); },
      );
    };
    const unsubscribe = subscribeSourceRechecks(revalidate);
    revalidate();
    return () => {
      request?.abort();
      unsubscribe();
    };
  }, [occurrenceId, foreground]);
  useEffect(() => { anchor.current?.scrollIntoView({ block: 'center' }); }, [live]);
  const view = foreground && live?.id === occurrenceId ? live : null;
  const label = answerLabel(view?.answer);
  const directHref = occurrenceSourceHref(view ?? undefined);
  return <section className="backtrace" aria-label="原题回看">
    <header className="backtrace-top">
      <button type="button" className="backtrace-back" onClick={onClose}>‹ 返回继续背</button>
      {view && <span className="backtrace-anchor"><FormulaText text={view.mark.head} /></span>}
    </header>
    {view && siblings.length > 1 && <nav className="backtrace-switch" aria-label="切换出处">
      {siblings.map((item, at) => <button key={item.id} type="button" aria-current={item.id === occurrenceId} onClick={() => onSwitch(item.id)}>{at + 1}/{siblings.length} {sourceLabel(item)}</button>)}
    </nav>}
    {failed ? <p className="backtrace-missing" role="status">这处原题当前无法回看。来源材料可能已改为仅保存、撤回或永久删除。</p> : null}
    {!failed && view && <>
      <p className="backtrace-meta">
        <span>{view.title}{view.questionTitle ? ` · ${view.questionTitle}` : ''}</span>
        {directHref && <a className="recite-context-link backtrace-link" href={directHref}>直达原处 ↗</a>}
      </p>
      <div className="backtrace-snapshot" ref={anchor}>
        <span className="backtrace-tag">定位出处</span>
        {hasFormulaMarkup(view.text)
          ? <FormulaText text={view.text} />
          : <>{view.text.slice(0, view.mark.start)}<mark>{view.text.slice(view.mark.start, view.mark.end)}</mark>{view.text.slice(view.mark.end)}</>}
      </div>
      <div className="backtrace-answer" data-tone={label?.tone ?? 'info'}>
        <h2>当时作答 <em className="recite-pill" data-tone={label?.tone ?? 'info'}>{label?.text ?? '当时未交卷'}</em></h2>
        <p>{view.answer?.text ? <>你的当时作答：<FormulaText text={view.answer.text} /></> : view.answer?.state === 'unsubmitted' ? '标记此处时本题尚未交卷' : '结果未知'}</p>
      </div>
    </>}
    <footer className="backtrace-foot"><button type="button" className="backtrace-return" onClick={onClose}>{view ? <>返回继续背（<FormulaText text={view.mark.head} />）</> : '返回继续背'}</button></footer>
  </section>;
}
