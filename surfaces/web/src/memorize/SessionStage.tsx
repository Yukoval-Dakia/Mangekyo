import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { MemorizeOutcome, SessionCard } from './api';
import type { useMemorizeSession } from './useMemorizeSession';
import {
  buildCompanionCounterexampleCitation, cardKindMeta, clozeChunks, clozeMatches, clozeSegments,
  effectiveMode, maskedRecognitionExample, safeSourceContextHref, shouldOfferCompanionCounterexample,
} from './session-model';
import { Backtrace } from './Backtrace';
import { FormulaText } from './FormulaText';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { isImeComposing } from '../ui/ime';
import './memorize.css';

const originLabel: Record<SessionCard['origin'], string> = { personal: '个人复习', imported: '导入卡片', catalog: '内置起步' };
const modeLabel: Record<string, string> = { recognize: '认一认', cloze: '填一填', shadow: '读一读', transfer: '回到原题' };

function usePlainKey(handler: (event: KeyboardEvent) => void) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event) || event.ctrlKey || event.metaKey || event.altKey) return;
      const t = event.target instanceof HTMLElement ? event.target : null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      ref.current(event);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

function useTts() {
  return useMemo(() => (text: string, lang: 'en' | 'zh') => {
    if (typeof speechSynthesis === 'undefined') return false;
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = lang === 'zh' ? 'zh-CN' : 'en-US';
    speechSynthesis.speak(utterance);
    return true;
  }, []);
}

function mediaUrl(card: SessionCard): string {
  return `/api/memorize/decks/${encodeURIComponent(card.deckId ?? '')}/media/${encodeURIComponent(card.audioKey ?? '')}`;
}

/* 客观四选一：答错先揭示正确答案并标复检，答对短暂确认后前进。绝无自评。 */
function RecognizeChoices({ card, settle, resetKey, onMistake }: { readonly card: SessionCard; readonly settle: (outcome: MemorizeOutcome) => void; readonly resetKey: string; readonly onMistake?: () => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  useEffect(() => { setPicked(null); setRevealed(false); }, [resetKey]);
  const options = useMemo(() => {
    const pool = [card.head, ...(card.distractors ?? [])].slice(0, 4);
    let seed = 0;
    for (const char of card.key) seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
    return pool.map((word, at) => ({ word, order: (seed + at * 2654435761) >>> 0 })).sort((a, b) => a.order - b.order).map(item => item.word);
  }, [card]);
  useEffect(() => {
    if (!picked || picked !== card.head) return;
    const timer = window.setTimeout(() => settle('correct'), 600);
    return () => window.clearTimeout(timer);
  }, [picked, card.head, settle]);
  function choose(option: string) {
    if (picked) return;
    setPicked(option);
    if (option !== card.head) { setRevealed(true); onMistake?.(); }
  }
  usePlainKey(event => {
    if (!picked && event.key >= '1' && event.key <= '4') {
      const option = options[Number(event.key) - 1];
      if (option) { event.preventDefault(); choose(option); }
    } else if (revealed && picked !== card.head && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault(); settle('incorrect');
    }
  });
  const answered = picked !== null;
  return <div className="recite-choices" role="group" aria-label="选出正确的一项">
    {answered && <h3 lang={card.lang}><FormulaText text={card.head} />{card.phonetic && <small className="recite-phonetic"> {card.phonetic}</small>}</h3>}
    {options.map(option => {
      const state = !answered ? 'idle' : option === card.head ? 'correct' : option === picked ? 'wrong' : 'idle';
      return <button key={option} type="button" className="recite-choice" data-state={state} disabled={answered}
        lang={card.lang} onClick={() => choose(option)}><FormulaText text={option} /></button>;
    })}
    {revealed && picked !== card.head && <div className="recite-reveal" role="status">
      <p>正确的是 <b lang={card.lang}><FormulaText text={card.head} /></b>{card.phonetic ? ` ${card.phonetic}` : ''}，这张卡稍后再来看一次。</p>
      <button type="button" className="primary-button" onClick={() => settle('incorrect')}>继续 ›</button>
    </div>}
  </div>;
}

function ClozeTask({ card, settle, resetKey, onMistake }: { readonly card: SessionCard; readonly settle: (outcome: MemorizeOutcome) => void; readonly resetKey: string; readonly onMistake?: () => void }) {
  const [keyboard, setKeyboard] = useState(false);
  const [typed, setTyped] = useState('');
  const [wrong, setWrong] = useState(false);
  const [given, setGiven] = useState(false);
  useEffect(() => { setKeyboard(false); setTyped(''); setWrong(false); setGiven(false); }, [resetKey]);
  const chunks = useMemo(() => clozeChunks(card), [card]);
  const segments = useMemo(() => clozeSegments(card), [card]);
  const target = card.cloze?.target ?? card.head;
  useEffect(() => {
    if (!given) return;
    const timer = window.setTimeout(() => settle('correct'), 600);
    return () => window.clearTimeout(timer);
  }, [given, settle]);
  function answer(value: string) {
    if (given || wrong) return;
    if (clozeMatches(card, value)) setGiven(true);
    else { setWrong(true); onMistake?.(); }
  }
  function submitTyped(event: FormEvent) {
    event.preventDefault();
    if (typed.trim()) answer(typed);
  }
  usePlainKey(event => {
    if (!keyboard && !given && !wrong && event.key >= '1' && event.key <= '4') {
      const chunk = chunks[Number(event.key) - 1];
      if (chunk) { event.preventDefault(); answer(chunk); }
    } else if (wrong && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault(); settle('incorrect');
    }
  });
  return <>
    <blockquote className="recite-sentence" lang={card.lang}>
      {segments.map((segment, at) => segment.blank
        ? <mark key={at} className="recite-blank" data-filled={given || wrong ? 'yes' : 'no'}>{given || wrong ? <FormulaText text={segment.text} /> : '＿'.repeat(Math.max(2, Math.min(8, segment.text.length)))}</mark>
        : <span key={at}><FormulaText text={segment.text} /></span>)}
    </blockquote>
    {card.cloze?.hint && <p className="recite-source">提示：<FormulaText text={card.cloze.hint} /></p>}
    {given ? <p className="recite-reveal" role="status">填对了，继续下一题。</p> : <>
      {!keyboard ? <div className="recite-chunks" role="group" aria-label="点选词块填空">
        {chunks.map(chunk => <button key={chunk} type="button" className="recite-chunk" lang={card.lang} onClick={() => answer(chunk)}><FormulaText text={chunk} /></button>)}
      </div> : <form className="recite-typed" onSubmit={submitTyped}>
        <input value={typed} onChange={event => { setTyped(event.target.value); setWrong(false); }} autoFocus lang={card.lang} aria-label="输入填入的内容" autoCapitalize="off" autoCorrect="off" />
        <button type="submit" className="primary-button">确定</button>
      </form>}
      {wrong && <div className="recite-reveal" role="status">
        <p>还不是这个。正确的是 <b lang={card.lang}><FormulaText text={target} /></b>，这张卡稍后再来看一次。</p>
        <button type="button" className="primary-button" onClick={() => settle('incorrect')}>继续 ›</button>
      </div>}
      <button type="button" className="text-button" onClick={() => { setKeyboard(!keyboard); setWrong(false); }}>{keyboard ? '换成点选块' : '改用键盘输入'}</button>
    </>}
  </>;
}

function ShadowTask({ card, settle, resetKey, onMistake }: { readonly card: SessionCard; readonly settle: (outcome: MemorizeOutcome) => void; readonly resetKey: string; readonly onMistake?: () => void }) {
  const speak = useTts();
  const [played, setPlayed] = useState(false);
  const [ttsUnavailable, setTtsUnavailable] = useState(() => typeof speechSynthesis === 'undefined');
  const [checked, setChecked] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    setPlayed(false);
    setChecked(false);
    setTtsUnavailable(typeof speechSynthesis === 'undefined');
  }, [resetKey]);
  const hasAudio = Boolean(card.audioKey && card.deckId);
  const canProceed = played || (!hasAudio && ttsUnavailable);
  function play() {
    if (hasAudio && audioRef.current) {
      void audioRef.current.play().then(
        () => setPlayed(true),
        () => {
          setTtsUnavailable(true);
          setPlayed(true);
        },
      );
    } else if (speak(card.head + (card.example ? '. ' + card.example : ''), card.lang)) {
      setPlayed(true);
    } else {
      setTtsUnavailable(true);
      setPlayed(true);
    }
  }
  usePlainKey(event => {
    if (event.key.toLowerCase() === 'r') { event.preventDefault(); play(); }
  });
  return <>
    <div className="recite-shadow">
      {hasAudio && <audio ref={audioRef} src={mediaUrl(card)} preload="auto" />}
      <button type="button" className="recite-play" aria-label="播放原声" onClick={play}>
        <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z" /></svg>
        <span>{played ? '再听一遍' : '播放原声'}</span>
      </button>
      {!hasAudio && (
        <p className="recite-source">
          {ttsUnavailable ? '当前设备暂不支持语音朗读，可直接默读后继续小检查。' : '没有原声音频，已用本机语音合成示范。'}
        </p>
      )}
      <p className="recite-source">跟读方法：先听一遍 → 看着词跟读两遍 → 不看词复述一遍。</p>
    </div>
    {!checked ? (
      <button type="button" className="tonal-button" disabled={!canProceed} onClick={() => setChecked(true)}>
        {!played && ttsUnavailable ? '默读好了，做小检查' : '听完跟读了，做小检查'}
      </button>
    )
      : card.distractors && card.distractors.length >= 3
        ? <RecognizeChoices card={card} settle={settle} resetKey={resetKey} {...(onMistake ? { onMistake } : {})} />
        : <ClozeTask card={card} settle={settle} resetKey={resetKey} {...(onMistake ? { onMistake } : {})} />}
  </>;
}

/* 专注舞台：header/进度 + 四种客观交互态。零自评按钮。 */
export function SessionStage({ session, onExit, fromHref, onNavigate }: {
  readonly session: ReturnType<typeof useMemorizeSession>;
  readonly onExit: () => void;
  readonly fromHref: string;
  readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  const { card, cards, index, progress, done, load, reportError, settle } = session;
  const [trace, setTrace] = useState<string | null>(null);
  const [hintOpen, setHintOpen] = useState(false);
  const [struggled, setStruggled] = useState(false);
  const resetKey = card ? `${card.key}@${index}` : 'empty';
  useEffect(() => { setTrace(null); setHintOpen(false); setStruggled(false); }, [resetKey]);
  const entry = card ? progress.get(card.key) : undefined;
  const hintUsed = entry?.hintUsed ?? false;
  usePlainKey(event => {
    if (card?.gloss && !done && !hintOpen && !hintUsed && event.key.toLowerCase() === 'h') {
      event.preventDefault(); session.useHint(); setHintOpen(true);
    }
  });
  if (load.state === 'loading') return <p role="status" className="recite-status">正在准备今天的记忆卡…</p>;
  if (load.state === 'error') return (
    <section className="recite-done" role="alert">
      <h2>暂时读不到记忆队列</h2>
      <p className="recite-error">本机服务或网络暂时没有响应，可以重试加载或先返回。</p>
      <div className="recite-error-actions">
        <button type="button" className="primary-button" onClick={session.reload}>重试</button>
        <a className="tonal-button" href={fromHref} onClick={event => { event.preventDefault(); onExit(); }}>
          {fromHref.includes('today') ? '返回今天' : '返回记忆库'}
        </a>
      </div>
    </section>
  );
  if (!cards.length || done) return <section className="recite-done" role="status">
    <h2>{done ? '这一组完成了' : '暂时没有可复习的内容'}</h2>
    {done && reportError === '' && <p>今天的记录已保存，后续会按掌握节奏再安排。</p>}
    {done && reportError && <p role="alert" className="recite-error">{reportError} <button type="button" className="text-button" onClick={session.retryReports}>重试保存</button></p>}
    <a className="primary-button" href={fromHref} onClick={event => { event.preventDefault(); onExit(); }}>{fromHref.includes('today') ? '返回今天' : '返回记忆库'}</a>
  </section>;
  if (!card) return null;
  const mode = effectiveMode(card);
  const kindMeta = cardKindMeta(card.kind);
  const contextHref = safeSourceContextHref(card.sourceContext);
  const headline = mode === 'cloze' || mode === 'transfer'
    ? (card.kind === 'formula' ? '补全关键公式或表达式' : card.kind === 'concept_pair' ? '在语境中填出对应概念' : card.kind === 'fact' ? '在语境中填出关键要点' : '在句子里填出这个词')
    : mode === 'shadow'
      ? '听一听，跟读这个词'
      : (card.kind === 'formula' ? '选出与说明相符的公式' : card.kind === 'concept_pair' ? '辨析并选出对应概念' : card.kind === 'fact' ? '选出与说明相符的要点' : `选出与释义相符的${card.lang === 'zh' ? '词句' : '单词'}`);
  const progressText = `${index + 1} / ${cards.length}`;
  const hintText = mode === 'recognize'
    ? (card.kind && card.kind !== 'vocab' ? (card.cloze?.hint ?? card.example ?? '') : (card.lang === 'zh' ? `第一个字是「${card.head[0] ?? ''}」` : `首字母 ${card.head[0] ?? ''} · 共 ${card.head.length} 个字母`))
    : card.gloss;
  const showCompanion = shouldOfferCompanionCounterexample(card, {
    wrong: struggled || entry?.outcome === 'incorrect',
    revealed: entry?.outcome === 'revealed',
  });
  return <section className="recite" aria-label="记忆会话">
    <header className="recite-top">
      <a href={fromHref} className="recite-back" onClick={event => { event.preventDefault(); onExit(); }}>‹ 退出本组</a>
      <span className="recite-progress">{session.source?.label ?? '记忆'} · {progressText}</span>
      <i className="recite-bar" style={{ width: `${(index / cards.length) * 100}%` }} />
    </header>
    <div className="recite-main">
      <div className="recite-head">
        <div className="recite-meta-row">
          <span className="recite-badge recite-kind" data-tone={kindMeta.tone}>{kindMeta.text}</span>
          <span className="recite-badge" data-tone={card.origin === 'personal' ? 'amber' : 'neutral'}>{originLabel[card.origin]} · {modeLabel[mode]}</span>
          {(card.lapseStreak ?? 0) >= 2 && <span className="recite-badge" data-tone="amber">易混反复 ×{card.lapseStreak}</span>}
          {card.sourceContext && (contextHref
            ? <a className="recite-context-link" href={contextHref} onClick={event => { if (onNavigate) { event.preventDefault(); onNavigate(contextHref); } }}>出处：{card.sourceContext.label} ↗</a>
            : <span className="recite-context-chip">出处：{card.sourceContext.label}</span>)}
        </div>
        {mode !== 'cloze' && mode !== 'transfer' && mode !== 'recognize' && <h1 lang={card.lang}><FormulaText text={card.head} />{card.phonetic && <small className="recite-phonetic"> {card.phonetic}</small>}</h1>}
        {mode === 'recognize' && <div className="recite-definition"><FormulaText text={card.gloss} /></div>}
        <h2 className="recite-task">{headline}</h2>
      </div>
      {mode === 'recognize' && <>
        {card.example && <blockquote className="recite-sentence" lang={card.lang}>
          {maskedRecognitionExample(card).map((segment, at) => segment.blank
            ? <mark key={at} className="recite-blank">{'＿'.repeat(Math.max(2, Math.min(8, segment.text.length)))}</mark>
            : <span key={at}><FormulaText text={segment.text} /></span>)}
        </blockquote>}
        <RecognizeChoices card={card} settle={settle} resetKey={resetKey} onMistake={() => setStruggled(true)} />
      </>}
      {mode === 'cloze' && <ClozeTask card={card} settle={settle} resetKey={resetKey} onMistake={() => setStruggled(true)} />}
      {mode === 'shadow' && <ShadowTask card={card} settle={settle} resetKey={resetKey} onMistake={() => setStruggled(true)} />}
      {mode === 'transfer' && <>
        <ClozeTask card={card} settle={settle} resetKey={resetKey} onMistake={() => setStruggled(true)} />
        {card.backtrace && card.backtrace.length > 0 && <>
          <button type="button" className="text-button" onClick={() => setTrace(card.backtrace![0]!)}>查看原题出处 ›</button>
          {trace && <Backtrace occurrenceId={trace} siblings={[]} onSwitch={setTrace} onClose={() => setTrace(null)} />}
        </>}
      </>}
      {showCompanion && <div className="recite-companion-row">
        <button type="button" className="recite-ask-companion" onClick={() => citeToCompanionDrawer(buildCompanionCounterexampleCitation(card))}>
          用反例讲清它 · 问同伴
        </button>
      </div>}
      {hintText && !hintOpen && !hintUsed && <button type="button" className="text-button recite-hint" onClick={() => { session.useHint(); setHintOpen(true); }}>看提示</button>}
      {(hintOpen || hintUsed) && hintText && <p className="recite-hint-text" role="note">提示：<FormulaText text={hintText} /></p>}
      {session.stoppingLine?.stopRecommended && <p role="status" className="recite-hint-text">
        {session.stoppingLine.headline}{' '}
        <button type="button" className="text-button" onClick={onExit}>先收尾休息</button>
      </p>}
      {reportError && <p role="alert" className="recite-error">{reportError} <button type="button" className="text-button" onClick={session.retryReports}>重试保存</button></p>}
    </div>
  </section>;
}
