import { useEffect, useRef, useState } from 'react';
import { fetchMemorizeCard, type Occurrence } from './api';
import { answerLabel, sourceLabel } from './answer-label';
import { useVisibleDocument } from '../workbook-presentation';
/** P5 原题回看：只读快照，自动定位标词位置，展示当时作答，一键返回继续背。 */
export function Backtrace({ occurrence, siblings, onSwitch, onClose }: { readonly occurrence: Occurrence; readonly siblings: readonly Occurrence[]; readonly onSwitch: (next: Occurrence) => void; readonly onClose: () => void }) {
  const [live, setLive] = useState<Occurrence | null>(null);
  const [failed, setFailed] = useState(false);
  const anchor = useRef<HTMLElement>(null);
  const foreground = useVisibleDocument();
  useEffect(() => {
    let active = true;
    setLive(null); setFailed(false);
    void fetchMemorizeCard(occurrence.id).then(value => { if (active) setLive(value); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [occurrence.id]);
  useEffect(() => { anchor.current?.scrollIntoView({ block: 'center' }); }, [live]);
  const view = foreground ? (live ?? occurrence) : undefined;
  const label = answerLabel(view?.answer);
  const mark = view?.mark ?? occurrence.mark;
  const text = view?.text ?? '';
  return <section className="backtrace" aria-label="原题回看">
    <header className="backtrace-top">
      <button type="button" className="backtrace-back" onClick={onClose}>‹ 返回继续背</button>
      <span className="backtrace-anchor">{view?.mark?.head ?? occurrence.mark.head}</span>
    </header>
    {siblings.length > 1 && <nav className="backtrace-switch" aria-label="切换出处">
      {siblings.map((item, at) => <button key={item.id} type="button" aria-current={item.id === occurrence.id} onClick={() => onSwitch(item)}>{at + 1}/{siblings.length} {sourceLabel(item)}</button>)}
    </nav>}
    {failed ? <p className="backtrace-missing" role="status">这处原题当前无法回看。来源材料可能已改为仅保存、撤回或永久删除。</p> : null}
    {!failed && view && <>
      <p className="backtrace-meta">{view?.title ?? occurrence.title}{view?.questionTitle ? ` · ${view.questionTitle}` : ''}</p>
      <div className="backtrace-snapshot" ref={anchor as never}>
        <span className="backtrace-tag">标词位置</span>
        {text.slice(0, mark.start)}<mark>{text.slice(mark.start, mark.end)}</mark>{text.slice(mark.end)}
      </div>
      <div className="backtrace-answer" data-tone={label?.tone ?? 'info'}>
        <h2>当时作答 <em className="recite-pill" data-tone={label?.tone ?? 'info'}>{label?.text ?? '当时未交卷'}</em></h2>
        <p>{view?.answer?.text ? `你的当时作答：${view.answer.text}` : view?.answer?.state === 'unsubmitted' ? '标记这个词时本题尚未交卷' : '结果未知'}</p>
      </div>
    </>}
    <footer className="backtrace-foot"><button type="button" className="backtrace-return" onClick={onClose}>返回继续背（{mark.head}）</button></footer>
  </section>;
}
