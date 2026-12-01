import { useEffect, useRef, useState } from 'react';
import { completeMemorize, fetchMemorizeCard, type DeckCard, type Occurrence } from './api';
import { answerLabel, sourceLabel } from './answer-label';
import { Backtrace } from './Backtrace';
import { latestKey } from '../deletion-watermark';
import { useVisibleDocument } from '../workbook-presentation';
type Props = { readonly cards: readonly DeckCard[]; readonly label: string; readonly backHref: string; readonly onExit: () => void; readonly onProgress: (index: number) => void; readonly onComplete?: (card: DeckCard) => Promise<void>; readonly catalogId?: string; readonly revalidateSource?: boolean };
/**
 * P4 统一背诵卡：一条线性路径，打开 → 看原句 →（按需）回看原题 → 读完这句。
 * 队列下标只在这里持有；进入 P5 不卸载本组件，返回时精准回到同一项。
 */
export function ReciteCard({ cards, label, backHref, onExit, onProgress, onComplete, catalogId, revalidateSource }: Props) {
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [trace, setTrace] = useState<Occurrence | null>(null);
  const [revoked, setRevoked] = useState(false);
  const done = useRef(new Set<number>());
  const card = cards[index];
  const foreground = useVisibleDocument();
  useEffect(() => { onProgress(index); }, [index, onProgress]);
  useEffect(() => { setTrace(null); setError(''); }, [index]);
  // 来源撤权/删除、隐藏页再回来或 bfcache 恢复时，关闭回看并重验当前项：读不到就清空原句与作答，fail-closed。
  useEffect(() => { setRevoked(false); }, [index]);
  useEffect(() => {
    let active = true;
    const revalidate = async () => {
      setTrace(null);
      if (!revalidateSource || card?.kind !== 'personal') return;
      try { await fetchMemorizeCard(card.occurrences[0]!.id); if (active) setRevoked(false); }
      catch { if (active) setRevoked(true); }
    };
    const storage = (event: StorageEvent) => { if (event.key === latestKey) void revalidate(); };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) void revalidate(); };
    window.addEventListener('focus', revalidate);
    window.addEventListener(latestKey, revalidate);
    window.addEventListener('storage', storage);
    window.addEventListener('pageshow', onPageShow);
    if (foreground) void revalidate();
    return () => {
      active = false;
      window.removeEventListener('focus', revalidate);
      window.removeEventListener(latestKey, revalidate);
      window.removeEventListener('storage', storage);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [foreground, index, revalidateSource, card?.kind, card?.occurrences[0]?.id]);
  if (!card) return <section className="recite-done" role="status"><h2>本次已读完 {done.current.size} 项</h2><a className="primary-button" href={backHref}>返回{label}</a></section>;
  const occurrences = card.occurrences;
  const primary = occurrences[0];
  const sentence = card.kind === 'catalog' ? card.sentence : primary?.sentence ?? '';
  const head = card.head;
  const at = card.kind === 'catalog' ? card.wordIndex : primary?.wordIndex ?? 0;
  // 高亮范围：内置词书英语高亮词头，语文高亮 1 个易错字；个人卡高亮被标的原句区间。
  const span = card.kind === 'catalog' ? (card.language === 'en' ? card.head.length : 1) : (primary!.mark.end - primary!.mark.start);
  const sourceNote = card.kind === 'catalog' ? '内置词书例句' : primary?.title ? `最近标于《${primary.title}》${primary.questionTitle ? ' · ' + primary.questionTitle : ''}` : '';
  const badge = card.kind === 'catalog'
    ? (occurrences.length ? `内置词书 + ${occurrences.length} 道真题` : (card.language === 'zh' ? '内置背诵 · 暂无关联原题' : '内置词书例句 · 暂无关联原题'))
    : (occurrences.length > 1 ? `在 ${occurrences.length} 处标过 · 合并为 1 项` : (primary?.mark.kind === 'question' ? '在 1 道题里标过' : '阅读标词'));
  const finished = done.current.has(index);
  const total = cards.length;
  const current = card;
  async function advance() {
    if (!current) return;
    setBusy(true); setError('');
    try {
      if (!finished) {
        if (onComplete) await onComplete(current);
        else if (current.kind === 'catalog') await completeMemorize({ kind: 'catalog', id: catalogId!, entryId: current.entryId, day: new Date().toISOString().slice(0, 10) });
        else await completeMemorize({ kind: 'personal', id: primary!.id, day: new Date().toISOString().slice(0, 10) });
      }
      done.current.add(index);
      if (index + 1 >= total) { onExit(); return; }
      setIndex(index + 1);
    } catch { setError('未能记录这次阅读。请重试。'); }
    finally { setBusy(false); }
  }
  const cta = finished ? (index + 1 >= total ? '返回' : '下一项') : total === 1 ? '读完这句' : index + 1 >= total ? '读完这句，完成本次' : `读完这句，下一项 (${index + 1}/${total})`;
  return <section className="recite" data-progress={`${index + 1}/${total}`} data-trace={trace ? 'open' : 'closed'}>
    <header className="recite-top">
      <a href={backHref} className="recite-back" onClick={event => { event.preventDefault(); onExit(); }}>‹ 返回{label}</a>
      <span className="recite-progress">{label} · {index + 1} / {total}</span>
      <i className="recite-bar" style={{ width: `${((index + (finished ? 1 : 0)) / total) * 100}%` }} />
    </header>
    {!foreground ? <p role="status" className="recite-source">正在重新核对来源…</p> : revoked ? <p role="alert" className="recite-error">这处原句当前无法回看。来源可能已改为仅保存、撤回或永久删除。</p> : trace ? <Backtrace occurrence={trace} siblings={occurrences} onSwitch={setTrace} onClose={() => setTrace(null)} /> : <>
      <div className="recite-head">
        <h1 lang={card.language}>{head}</h1>
        {card.definition && <p className="recite-definition">{card.definition}</p>}
        <span className="recite-badge" data-tone={occurrences.length ? 'amber' : 'neutral'}>{badge}</span>
      </div>
      <blockquote className="recite-sentence" lang={card.language}>{sentence.slice(0, at)}<mark>{sentence.slice(at, at + span)}</mark>{sentence.slice(at + span)}</blockquote>
      <p className="recite-source">{sourceNote}</p>
      {occurrences.length > 0 && <div className="recite-sources">
        <h2>{card.language === 'zh' ? '标句出处（点开回看原题）' : '标词出处（点开回看原题）'}</h2>
        <ul>{occurrences.slice(0, 3).map(item => <li key={item.id}><button type="button" className="recite-source" onClick={() => setTrace(item)}>
          <span>{sourceLabel(item)}</span>{answerLabel(item.answer) && <em className="recite-pill" data-tone={answerLabel(item.answer)!.tone}>{answerLabel(item.answer)!.text}</em>}<b>回看 ›</b>
        </button></li>)}</ul>
      </div>}
      {error && <p role="alert" className="recite-error">{error}</p>}
      <footer className="recite-foot"><button type="button" className="primary-button" disabled={busy} onClick={() => void advance()}>{cta}</button></footer>
    </>}
  </section>;
}
