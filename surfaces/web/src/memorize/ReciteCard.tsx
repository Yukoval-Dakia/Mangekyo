import { useLayoutEffect, useState } from 'react';
import { completeMemorize, fetchMemorizeCard, type DeckCard, type Occurrence } from './api';
import { answerLabel, sourceLabel } from './answer-label';
import { Backtrace } from './Backtrace';
import { FormulaText, hasFormulaMarkup } from './FormulaText';
import {
  buildCompanionCounterexampleCitation, cardKindMeta, occurrenceSourceHref,
  safeSourceContextHref, shouldOfferCompanionCounterexample,
} from './session-model';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { useVisibleDocument } from '../workbook-presentation';
import { subscribeSourceRechecks } from './source-rechecks';
type Props = { readonly cards: readonly DeckCard[]; readonly label: string; readonly backHref: string; readonly onExit: () => void; readonly onComplete?: (card: DeckCard) => Promise<void>; readonly catalogId?: string; readonly day: string };
/**
 * P4 统一背诵卡：一条线性路径，打开 → 看原句 →（按需）回看原题 → 读完这句。
 * 桌面 ≥1024px 打开回看时左背诵卡 + 右原题真分屏；移动端回看覆盖展示。
 */
export function ReciteCard({ cards, label, backHref, onExit, onComplete, catalogId, day }: Props) {
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [trace, setTrace] = useState<string | null>(null);
  const [liveOccurrences, setLiveOccurrences] = useState<readonly Occurrence[] | null>(null);
  const card = cards[index];
  const foreground = useVisibleDocument();
  const revalidateSource = onComplete === undefined;
  useLayoutEffect(() => {
    if (!revalidateSource || !card) return;
    let request: AbortController | undefined;
    const revalidate = async () => {
      request?.abort();
      setTrace(null);
      setLiveOccurrences(null);
      if (!foreground) return;
      const { signal } = request = new AbortController();
      const results = await Promise.all(card.occurrences.map(async item => {
        try { return await fetchMemorizeCard(item.id, signal); } catch { return null; }
      }));
      if (!signal.aborted) setLiveOccurrences(results.filter(value => value !== null));
    };
    const unsubscribe = subscribeSourceRechecks(() => void revalidate());
    void revalidate();
    return () => {
      request?.abort();
      unsubscribe();
    };
  }, [foreground, revalidateSource, card]);
  if (!card) return null;
  const occurrences = revalidateSource ? liveOccurrences ?? [] : card.occurrences;
  const pending = !foreground || (card.kind === 'personal' && revalidateSource && liveOccurrences === null);
  const revoked = card.kind === 'personal' && !pending && occurrences.length === 0;
  const primary = occurrences[0];
  const sentence = card.kind === 'catalog' ? card.sentence : primary?.sentence ?? '';
  const head = card.kind === 'catalog' ? card.head : primary?.mark.head;
  const at = card.kind === 'catalog' ? card.wordIndex : primary?.wordIndex ?? 0;
  const span = card.kind === 'catalog' ? (card.language === 'en' ? card.head.length : 1) : (primary ? primary.mark.end - primary.mark.start : 0);
  const sourceNote = card.kind === 'catalog'
    ? (card.language === 'zh' ? `${card.work ?? '古诗文'}${card.author ? ` · ${card.author}` : ''}` : '内置词书例句')
    : primary?.title ? `最近标于《${primary.title}》${primary.questionTitle ? ' · ' + primary.questionTitle : ''}` : '';
  const badge = card.kind === 'catalog'
    ? (occurrences.length ? `内置词书 + ${occurrences.length} 道真题` : (card.language === 'zh' ? '内置背诵 · 暂无关联原题' : '内置词书例句 · 暂无关联原题'))
    : (occurrences.length > 1 ? `在 ${occurrences.length} 处标过 · 合并为 1 项` : (primary?.mark.kind === 'question' ? '在 1 道题里标过' : '阅读标词'));
  const total = cards.length;
  async function advance() {
    if (!card || (card.kind === 'personal' && !primary)) return;
    setBusy(true); setError('');
    try {
      if (onComplete) await onComplete(card);
      else if (card.kind === 'catalog' && catalogId) await completeMemorize({ kind: 'catalog', id: catalogId, day, entryId: card.entryId });
      else if (primary) await completeMemorize({ kind: 'personal', id: primary.id, day });
      if (index + 1 >= total) { onExit(); return; }
      setIndex(index + 1);
    } catch (failure) {
      // 吞错会掩盖失败：只在原地展示错误，绝不跳页。
      setError(failure instanceof Error && failure.message ? failure.message : '未能记录这次阅读。请重试。');
    } finally { setBusy(false); }
  }
  const cta = total === 1 ? '读完这句' : index + 1 >= total ? '读完这句，完成本次' : `读完这句，下一项 (${index + 1}/${total})`;
  const kindMeta = cardKindMeta(card.cardKind);
  const contextLabel = card.sourceContext?.label ?? (primary ? sourceLabel(primary) : undefined);
  const contextHref = safeSourceContextHref(card.sourceContext) ?? occurrenceSourceHref(primary);
  const showCompanion = shouldOfferCompanionCounterexample(card, { wrong: primary?.answer?.state === 'incorrect' });
  const body = <>
    <div className="recite-head">
      <div className="recite-meta-row">
        <span className="recite-badge recite-kind" data-tone={kindMeta.tone}>{kindMeta.text}</span>
        <span className="recite-badge" data-tone={occurrences.length ? 'amber' : 'neutral'}>{badge}</span>
        {contextLabel && (contextHref
          ? <a className="recite-context-link" href={contextHref}>出处：{contextLabel} ↗</a>
          : <span className="recite-context-chip">出处：{contextLabel}</span>)}
      </div>
      <h1 lang={card.language}>{head ? <FormulaText text={head} /> : null}</h1>
      {card.definition && <div className="recite-definition"><FormulaText text={card.definition} /></div>}
    </div>
    <blockquote className="recite-sentence" lang={card.language}>
      {hasFormulaMarkup(sentence)
        ? <FormulaText text={sentence} />
        : card.kind === 'catalog' && card.language === 'zh' && card.miss?.length
          ? [...sentence].map((char, index) => card.miss!.includes(index) ? <mark key={index}>{char}</mark> : <span key={index}>{char}</span>)
          : <>{sentence.slice(0, at)}<mark>{sentence.slice(at, at + span)}</mark>{sentence.slice(at + span)}</>}
    </blockquote>
    <p className="recite-source">{sourceNote}</p>
    {showCompanion && head && <div className="recite-companion-row">
      <button type="button" className="recite-ask-companion" onClick={() => citeToCompanionDrawer(buildCompanionCounterexampleCitation({
        head, gloss: card.definition, example: sentence, kind: card.cardKind,
        sourceContext: contextLabel ? { label: contextLabel, ...(contextHref ? { href: contextHref } : {}) } : undefined,
        lapseStreak: card.lapseStreak,
      }))}>用反例讲清它 · 问同伴</button>
    </div>}
    {revalidateSource && occurrences.length > 0 && <div className="recite-sources">
      <h2>{card.language === 'zh' ? '标句出处（点开回看原题）' : '标词出处（点开回看原题）'}</h2>
      <ul>{occurrences.slice(0, 3).map(item => <li key={item.id}><button type="button" className="recite-source" onClick={() => setTrace(item.id)}>
        <span>{sourceLabel(item)}</span>{answerLabel(item.answer) && <em className="recite-pill" data-tone={answerLabel(item.answer)!.tone}>{answerLabel(item.answer)!.text}</em>}<b>回看 ›</b>
      </button></li>)}</ul>
    </div>}
    {error && <p role="alert" className="recite-error">{error}</p>}
    <footer className="recite-foot"><button type="button" className="primary-button" disabled={busy} onClick={() => void advance()}>{cta}</button></footer>
  </>;
  return <section className="recite" data-progress={`${index + 1}/${total}`} data-trace={trace ? 'open' : 'closed'}>
    <header className="recite-top">
      <a href={backHref} className="recite-back" onClick={event => { event.preventDefault(); onExit(); }}>‹ 返回{label}</a>
      <span className="recite-progress">{label} · {index + 1} / {total}</span>
      <i className="recite-bar" style={{ width: `${(index / total) * 100}%` }} />
    </header>
    {pending ? <p role="status" className="recite-source">正在重新核对来源…</p> : revoked ? <p role="alert" className="recite-error">这处原句当前无法回看。来源可能已改为仅保存、撤回或永久删除。</p> : trace ? <>
      <div className="recite-main">{body}</div>
      <Backtrace occurrenceId={trace} siblings={occurrences} onSwitch={setTrace} onClose={() => setTrace(null)} />
    </> : body}
  </section>;
}
