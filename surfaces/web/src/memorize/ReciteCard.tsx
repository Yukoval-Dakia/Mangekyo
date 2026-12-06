import { useState } from 'react';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { sourceLabel } from './answer-label';
import type { PersonalCard } from './api';
import { FormulaText, hasFormulaMarkup } from './FormulaText';
import { buildCompanionCounterexampleCitation, cardKindMeta, occurrenceSourceHref, safeSourceContextHref, shouldOfferCompanionCounterexample } from './session-model';

export function ReciteCard({ cards, label, backHref, onExit, onComplete }: {
  readonly cards: readonly PersonalCard[]; readonly label: string; readonly backHref: string;
  readonly onExit: () => void; readonly onComplete: (card: PersonalCard) => Promise<void>; readonly day?: string;
}) {
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const card = cards[index];
  if (!card) return null;

  const primary = card.occurrences[0];
  const sentence = primary?.sentence ?? '';
  const head = primary?.mark.head;
  const at = primary?.wordIndex ?? 0;
  const span = primary ? primary.mark.end - primary.mark.start : 0;
  const sourceNote = primary?.title ? `最近标于《${primary.title}》${primary.questionTitle ? ' · ' + primary.questionTitle : ''}` : '';
  const badge = card.occurrences.length > 1 ? `在 ${card.occurrences.length} 处标过 · 合并为 1 项` : primary?.mark.kind === 'question' ? '在 1 道题里标过' : '阅读标词';
  const kindMeta = cardKindMeta(card.cardKind);
  const contextLabel = card.sourceContext?.label ?? (primary ? sourceLabel(primary) : undefined);
  const contextHref = safeSourceContextHref(card.sourceContext) ?? occurrenceSourceHref(primary);
  const showCompanion = shouldOfferCompanionCounterexample(card, { wrong: primary?.answer?.state === 'incorrect' });
  const total = cards.length;
  const cta = total === 1 ? '读完这句' : index + 1 >= total ? '读完这句，完成本次' : `读完这句，下一项 (${index + 1}/${total})`;

  async function advance() {
    if (!card || !primary) return;
    setBusy(true); setError('');
    try {
      await onComplete(card);
      if (index + 1 >= total) { onExit(); return; }
      setIndex(index + 1);
    } catch (failure) {
      setError(failure instanceof Error && failure.message ? failure.message : '未能记录这次阅读。请重试。');
    } finally { setBusy(false); }
  }

  return (
    <section className="recite" data-progress={`${index + 1}/${total}`}>
      <header className="recite-top">
        <a href={backHref} className="tonal-button recite-back" onClick={e => { e.preventDefault(); onExit(); }}>‹ 返回{label}</a>
        <span className="recite-progress">{label} · {index + 1} / {total}</span>
        <i className="recite-bar" style={{ width: `${(index / total) * 100}%` }} />
      </header>
      <div className="recite-head">
        <div className="recite-meta-row">
          <span className="m3-chip" data-tone={kindMeta.tone === 'accent' ? 'sage' : kindMeta.tone}>{kindMeta.text}</span>
          <span className="m3-chip" data-tone={card.occurrences.length ? 'amber' : 'neutral'}>{badge}</span>
          {contextLabel && (contextHref ? <a className="m3-chip m3-chip--interactive" href={contextHref}>出处：{contextLabel} ↗</a> : <span className="m3-chip">出处：{contextLabel}</span>)}
        </div>
        <h1 lang={card.language}>{head ? <FormulaText text={head} /> : null}</h1>
        {card.definition && <div className="recite-definition"><FormulaText text={card.definition} /></div>}
      </div>
      <blockquote className="recite-sentence" lang={card.language}>
        {hasFormulaMarkup(sentence) ? <FormulaText text={sentence} />
          : <>{sentence.slice(0, at)}<mark>{sentence.slice(at, at + span)}</mark>{sentence.slice(at + span)}</>}
      </blockquote>
      <p className="recite-source">{sourceNote}</p>
      {showCompanion && head && (
        <div className="recite-companion-row">
          <button type="button" className="tonal-button" onClick={() => citeToCompanionDrawer(buildCompanionCounterexampleCitation({
            head, gloss: card.definition, example: sentence, kind: card.cardKind,
            sourceContext: contextLabel ? { label: contextLabel, ...(contextHref ? { href: contextHref } : {}) } : undefined,
            lapseStreak: card.lapseStreak,
          }))}>用反例讲清它 · 问同伴</button>
        </div>
      )}
      {error && <p role="alert" className="recite-error">{error}</p>}
      <footer className="recite-foot"><button type="button" className="primary-button" disabled={busy} onClick={() => void advance()}>{cta}</button></footer>
    </section>
  );
}
