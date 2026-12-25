import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { notifyAuthRequired } from '../api';
import { cloudAudioPlayer } from '../shared/cloud-tts';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { isImeComposing } from '../ui/ime';
import type { CompressionReceiptView, MemorizeCardKind, MemorizeOutcome, SessionCard } from './api';
import { Backtrace } from './Backtrace';
import { FormulaText } from './FormulaText';
import {
  buildCompanionCounterexampleCitation, canRequeue, cardKindMeta, type Cloze, clozeChunks, clozeHint, clozeMatches,
  deterministicShuffle, resolvedCardKind, resolveTask,
  safeSourceContextHref, shouldOfferCompanionCounterexample, summarizeSessionProgress,
} from './session-model';
import type { useMemorizeSession } from './useMemorizeSession';
import './memorize.css';

const ORIGIN_LABEL: Record<SessionCard['origin'], string> = { personal: '个人复习', imported: '导入卡片' };
const MODE_LABEL: Record<string, string> = {
  recognize: '认一认', cloze: '填一填', shadow: '读一读', transfer: '回到原题', recall: '回忆翻卡',
};
const CLOZE_HEADLINE: Record<MemorizeCardKind, string> = {
  formula: '补全关键公式或表达式', concept_pair: '在语境中填出对应概念', fact: '在语境中填出关键要点', vocab: '在句子里填出这个词',
};
const RECOGNIZE_HEADLINE: Record<Exclude<MemorizeCardKind, 'vocab'>, string> = {
  formula: '选出与说明相符的公式', concept_pair: '辨析并选出对应概念', fact: '选出与说明相符的要点',
};
type TaskProps = {
  readonly card: SessionCard; readonly settle: (outcome: MemorizeOutcome) => void;
  readonly resetKey: string; readonly onMistake?: () => void; readonly onAnswered: (outcome?: MemorizeOutcome) => void;
  readonly willRequeue: boolean;
};

// 旧快照里的错题 ID 和晶体依据不是标词，不能拿来请求标词详情。
const occurrenceOf = (card: SessionCard) => !card.dripId && !card.conceptId ? card.backtrace?.[0] : undefined;
const hasSource = (card: SessionCard) => Boolean(occurrenceOf(card) || card.sourceContext);

function usePlainKey(handler: (event: KeyboardEvent) => void) {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e) || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      ref.current(e);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

function useObjectiveKeys(
  canPick: boolean, items: readonly string[], onPick: (v: string) => void,
  canContinue: boolean, onContinue: () => void, autoAdvance: boolean, onAuto: () => void,
) {
  useEffect(() => {
    if (!autoAdvance) return;
    const timer = window.setTimeout(onAuto, 600);
    return () => window.clearTimeout(timer);
  }, [autoAdvance, onAuto]);
  usePlainKey(e => {
    if (canPick && e.key >= '1' && e.key <= '4') {
      const c = items[Number(e.key) - 1];
      if (c) {
        e.preventDefault();
        onPick(c);
      }
    } else if (canContinue && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      onContinue();
    }
  });
}

function MaskedSentence({
  segments, lang, filled,
}: { segments: readonly { readonly blank: boolean; readonly text: string }[]; lang: string; filled: boolean }) {
  return (
    <blockquote className="recite-sentence" lang={lang}>
      {segments.map((seg, at) =>
        seg.blank ? (
          <mark key={at} className="recite-blank" data-filled={filled ? 'yes' : 'no'}>
            {filled ? <FormulaText text={seg.text} /> : '＿'.repeat(Math.max(2, Math.min(8, seg.text.length)))}
          </mark>
        ) : (
          <span key={at}><FormulaText text={seg.text} /></span>
        ),
      )}
    </blockquote>
  );
}

function WrongReveal({
  prefix, answer, lang, phonetic, onNext, willRequeue,
}: { prefix: string; answer: string; lang: string; phonetic?: string | undefined; onNext: () => void; willRequeue: boolean }) {
  return (
    <div className="m3-card recite-reveal" role="status">
      <p>
        {prefix}<b lang={lang}><FormulaText text={answer} /></b>{phonetic ? ` ${phonetic}` : ''}{willRequeue ? '，这张卡稍后再来看一次。' : '。'}
      </p>
      <button type="button" className="primary-button" onClick={onNext}>继续 ›</button>
    </div>
  );
}

function RecallTask({ card, settle, resetKey, onMistake, onAnswered }: TaskProps) {
  const [flipped, setFlipped] = useState(false);
  useEffect(() => setFlipped(false), [resetKey]);
  const reveal = () => {
    if (flipped) return;
    setFlipped(true);
    onAnswered();
  };
  usePlainKey(e => {
    if (!flipped && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      reveal();
    } else if (flipped && e.key === '1') {
      e.preventDefault();
      settle('correct');
    } else if (flipped && e.key === '2') {
      e.preventDefault();
      onMistake?.();
      settle('revealed');
    } else if (flipped && e.key === '3') {
      e.preventDefault();
      onMistake?.();
      settle('incorrect');
    }
  });
  return (
    <div className="recite-recall">
      <div className="m3-card recite-recall-front" lang={card.lang}>
        <FormulaText text={card.head} />
      </div>
      {!flipped ? (
        <div className="recite-recall-prompt">
          <p className="recite-source">先在心里回忆答案，再翻开核对背面。</p>
          <button type="button" className="primary-button recite-recall-flip" onClick={reveal}>查看背面答案</button>
        </div>
      ) : (
        <>
          <div className="m3-card recite-recall-back" role="region" aria-label="背面答案">
            <span className="recite-recall-label">背面答案</span>
            <div className="recite-recall-answer"><FormulaText text={card.gloss} /></div>
            {card.example && <p className="recite-source"><FormulaText text={card.example} /></p>}
          </div>
          <div className="recite-recall-actions" role="group" aria-label="核对回忆结果">
            <button type="button" className="primary-button" onClick={() => settle('correct')}>独立想对了</button>
            <button type="button" className="tonal-button" onClick={() => { onMistake?.(); settle('revealed'); }}>只想起一半</button>
            <button type="button" className="tonal-button" onClick={() => { onMistake?.(); settle('incorrect'); }}>没想起来</button>
          </div>
        </>
      )}
    </div>
  );
}

function RecognizeChoices({ card, settle, resetKey, onMistake, onAnswered, willRequeue }: TaskProps) {
  const [picked, setPicked] = useState<string | null>(null);
  useEffect(() => setPicked(null), [resetKey]);
  const options = useMemo(() => deterministicShuffle([card.head, ...(card.distractors ?? [])].slice(0, 4), card.key), [card]);
  const wrong = picked !== null && picked !== card.head;
  const choose = (option: string) => {
    if (picked) return;
    setPicked(option);
    onAnswered(option === card.head ? 'correct' : 'incorrect');
    if (option !== card.head) onMistake?.();
  };
  useObjectiveKeys(picked === null, options, choose, wrong, () => settle('incorrect'),
    picked === card.head && !hasSource(card), () => settle('correct'));
  return (
    <div className="recite-choices" role="group" aria-label="选出正确的一项">
      {picked !== null && (
        <h3 lang={card.lang}>
          <FormulaText text={card.head} />
          {card.phonetic && <small className="recite-phonetic"> {card.phonetic}</small>}
        </h3>
      )}
      {options.map(option => (
        <button
          key={option} type="button" className="recite-choice" disabled={picked !== null} lang={card.lang}
          data-state={picked === null ? 'idle' : option === card.head ? 'correct' : option === picked ? 'wrong' : 'idle'}
          onClick={() => choose(option)}
        >
          <FormulaText text={option} />
        </button>
      ))}
      {picked === card.head && hasSource(card) && (
        <button type="button" className="primary-button" onClick={() => settle('correct')}>继续 ›</button>
      )}
      {wrong && (
        <WrongReveal
          willRequeue={willRequeue} prefix="正确的是 " answer={card.head} lang={card.lang}
          phonetic={card.phonetic} onNext={() => settle('incorrect')}
        />
      )}
    </div>
  );
}

function ClozeTask({ card, cloze, settle, onMistake, onAnswered, willRequeue }: TaskProps & { cloze: Cloze }) {
  const [keyboard, setKeyboard] = useState(false);
  const [typed, setTyped] = useState('');
  const [status, setStatus] = useState<'idle' | 'correct' | 'wrong'>('idle');
  const chunks = useMemo(() => clozeChunks(card, cloze), [card, cloze]);
  const canChunk = chunks.length >= 4;
  const useKeyboard = keyboard || !canChunk;
  const answer = (value: string) => {
    if (status !== 'idle') return;
    const correct = clozeMatches(cloze.target, value);
    onAnswered(correct ? 'correct' : 'incorrect');
    if (correct) setStatus('correct');
    else {
      setStatus('wrong');
      onMistake?.();
    }
  };
  useObjectiveKeys(
    !useKeyboard && status === 'idle', chunks, answer, status === 'wrong',
    () => settle('incorrect'), status === 'correct' && !hasSource(card), () => settle('correct'),
  );
  return (
    <>
      <MaskedSentence segments={cloze.segments} lang={card.lang} filled={status !== 'idle'} />
      {status === 'correct' ? (
        <div className="m3-card recite-reveal" role="status">
          填对了，继续下一题。
          {hasSource(card) && <button type="button" className="primary-button" onClick={() => settle('correct')}>继续 ›</button>}
        </div>
      ) : (
        <>
          {!useKeyboard ? (
            <div className="recite-chunks" role="group" aria-label="点选词块填空">
              {chunks.map(chunk => (
                <button key={chunk} type="button" className="recite-chunk" lang={card.lang} onClick={() => answer(chunk)}>
                  <FormulaText text={chunk} />
                </button>
              ))}
            </div>
          ) : (
            <form className="recite-typed" onSubmit={(e: FormEvent) => { e.preventDefault(); if (typed.trim()) answer(typed); }}>
              <input
                value={typed} autoFocus lang={card.lang} aria-label="输入填入的内容" autoCapitalize="off" autoCorrect="off"
                onChange={e => setTyped(e.target.value)}
              />
              <button type="submit" className="primary-button">确定</button>
            </form>
          )}
          {status === 'wrong' && (
            <WrongReveal
              willRequeue={willRequeue} prefix="还不是这个。正确的是 " answer={cloze.target}
              lang={card.lang} onNext={() => settle('incorrect')}
            />
          )}
          {canChunk && (
            <button type="button" className="text-button" onClick={() => setKeyboard(!keyboard)}>
              {keyboard ? '换成点选块' : '改用键盘输入'}
            </button>
          )}
        </>
      )}
    </>
  );
}

function ShadowTask({ card, cloze, settle, resetKey, onMistake, onAnswered, willRequeue }: TaskProps & { cloze: Cloze | undefined }) {
  const [played, setPlayed] = useState(false);
  const [ttsUnavailable, setTtsUnavailable] = useState(false);
  const [ttsStatus, setTtsStatus] = useState('没有原声音频时，可使用云端语音示范。');
  const [checked, setChecked] = useState(false);
  const audioRef = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    setPlayed(false);
    setChecked(false);
    setTtsUnavailable(false);
    setTtsStatus('没有原声音频时，可使用云端语音示范。');
    cloudAudioPlayer.stop();
  }, [resetKey]);
  const hasAudio = Boolean(card.audioKey && card.deckId);
  async function play() {
    if (hasAudio && audioRef.current) {
      void audioRef.current.play().then(
        () => setPlayed(true),
        () => { setTtsUnavailable(true); setPlayed(true); },
      );
      return;
    }
    cloudAudioPlayer.stop();
    setTtsStatus('正在准备云端语音…');
    const result = await cloudAudioPlayer.play(card.head + (card.example ? '. ' + card.example : ''));
    setPlayed(true);
    if (result.ok) setTtsStatus(result.fromCache ? '已缓存离线可播。' : '正在播放云端语音示范。');
    else {
      setTtsUnavailable(true);
      setTtsStatus(result.message);
    }
  }
  usePlainKey(e => {
    if (e.key.toLowerCase() === 'r') {
      e.preventDefault();
      void play();
    }
  });
  const shared = { card, settle, resetKey, ...(onMistake ? { onMistake } : {}), onAnswered, willRequeue };
  return (
    <>
      <div className="recite-shadow">
        {hasAudio && (
          <audio ref={audioRef} preload="auto" src={`/api/memorize/decks/${encodeURIComponent(card.deckId ?? '')}/media/${encodeURIComponent(card.audioKey ?? '')}`} />
        )}
        <button type="button" className="tonal-button recite-play" aria-label={hasAudio ? '播放原声' : '播放云端语音示范'} onClick={() => void play()}>
          <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z" /></svg>
          <span>{played ? '再听一遍' : '播放原声'}</span>
        </button>
        {!hasAudio && <p className="recite-source">{ttsStatus}</p>}
        <p className="recite-source">跟读方法：先听一遍 → 看着词跟读两遍 → 不看词复述一遍。</p>
      </div>
      {!checked ? (
        <button type="button" className="tonal-button" disabled={!played && (hasAudio || !ttsUnavailable)} onClick={() => setChecked(true)}>
          {!played && ttsUnavailable ? '默读好了，做小检查' : '听完跟读了，做小检查'}
        </button>
      ) : !cloze ? (
        <RecognizeChoices {...shared} />
      ) : (
        <ClozeTask key={resetKey} {...shared} cloze={cloze} />
      )}
    </>
  );
}

function CompressionReceiptCard({ receipt }: { readonly receipt: CompressionReceiptView }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="recite-compression-receipt" data-open={open ? 'yes' : 'no'}>
      <button type="button" className="text-button recite-compression-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        {open ? '▾ ' : '▸ '}{receipt.headline}
      </button>
      {open && (
        <ul>
          {receipt.points.map(point => (
            <li key={point.prereqConceptId}>{point.label}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function EncounterSummary({ session }: { session: ReturnType<typeof useMemorizeSession> }) {
  const { reports = [], retrying, retryReports, reload } = session;
  if (!reports.length) return null;
  const count = (status: string) => reports.filter(report => report.status === status).length;
  const sending = count('sending');
  const queued = count('queued');
  const login = count('login');
  const confirmed = count('confirmed');
  const unverified = count('unverified') + count('missing');
  const failed = reports.length - sending - queued - login - confirmed - unverified;
  const expired = count('expired');
  return (
    <div role="status">
      <p className="recite-reports">
        {sending > 0 && <span data-status="sending">发送中 {sending}</span>}
        {queued + login > 0 && <span data-status="queued">本机待发 {queued + login}</span>}
        {confirmed > 0 && <span data-status="confirmed">已确认 {confirmed}</span>}
        {unverified > 0 && <span data-status="unverified">待核实 {unverified}</span>}
        {failed > 0 && <span data-status="failed" className="recite-error">未记入 {failed}</span>}
      </p>
      {unverified > 0 && (
        <button type="button" className="text-button" onClick={session.recheck}>重新核实</button>
      )}
      {count('unsaved') > 0 && <p>本机未能保存，请检查浏览器存储权限。</p>}
      {count('discarded') > 0 && <p>已丢弃待发记录。</p>}
      {count('unverified') > 0 && <p>暂时读不到本机记录。</p>}
      {count('missing') > 0 && <p>没有找到待发记录，暂时无法确认结果。</p>}
      {count('rejected') > 0 && <p>有作答未被接受，请核对卡片后重新练习。</p>}
      {expired > 0 && <p>原卡片或记录已过期，请获取最新卡片。</p>}
      {login > 0 && <button type="button" className="text-button" onClick={() => notifyAuthRequired()}>登录后同步</button>}
      {queued > 0 && login === 0 && !session.online && <p>联网后会自动同步。</p>}
      {queued > 0 && !login && session.online && session.retryNotice && <p role="alert">{session.retryNotice}</p>}
      {queued > 0 && login === 0 && session.online && (
        <button type="button" className="text-button" disabled={retrying} onClick={retryReports}>
          {retrying ? '正在同步…' : '重试发送'}
        </button>
      )}
      {failed > 0 && session.done && <button type="button" className="text-button" onClick={reload}>重新取卡</button>}
    </div>
  );
}

export function SessionStage({
  session, onExit, fromHref, onNavigate,
}: {
  readonly session: ReturnType<typeof useMemorizeSession>; readonly onExit: () => void;
  readonly fromHref: string; readonly onNavigate?: ((href: string) => void) | undefined;
}) {
  const { card, cards, index, progress, done, load, settle } = session;
  const [trace, setTrace] = useState<SessionCard | null>(null);
  const [hintFor, setHintFor] = useState<SessionCard | null>(null);
  const [struggled, setStruggled] = useState(false);
  const [answered, setAnswered] = useState(false);
  const resetKey = card ? `${card.key}@${index}` : 'empty';
  useEffect(() => {
    setTrace(null);
    setHintFor(null);
    setStruggled(false);
    setAnswered(false);
  }, [resetKey]);
  const entry = card ? progress.get(card.key) : undefined;
  // 已使用帮助影响计分，展开状态只属于本次正在查看的卡片。
  const hintOpen = hintFor === card;
  const recovered = !answered ? entry?.pending : undefined;
  const task = useMemo(() => card && resolveTask(card), [card]);
  const mode = task?.mode;
  const kind = card ? resolvedCardKind(card) : 'vocab';
  const hintText = !card ? ''
    : mode === 'recall' ? (card.cloze?.hint ?? card.example ?? '')
      : mode === 'recognize'
        ? kind !== 'vocab' ? (card.cloze?.hint ?? card.example ?? '')
          : card.lang === 'zh' ? `第一个字是「${card.head[0] ?? ''}」` : `首字母 ${card.head[0] ?? ''} · 共 ${card.head.length} 个字母`
        : task?.cloze ? clozeHint(card, task.cloze.target) : card.gloss;
  const correcting = task?.cloze && entry?.pending?.outcome === 'incorrect';
  const showHint = hintText && (correcting || (!answered && !entry?.pending));
  const canHint = showHint && !hintOpen;
  const openHint = () => {
    if (canHint && card && session.useHint()) setHintFor(card);
  };
  usePlainKey(e => {
    if (recovered && !done && (e.key === 'Enter' || e.key === ' ') && e.target === document.body) {
      e.preventDefault();
      settle(recovered.outcome);
    }
    if (!done && canHint && e.key.toLowerCase() === 'h') {
      e.preventDefault();
      openHint();
    }
  });
  const backLabel = fromHref.includes('today') ? '返回今天' : '返回记忆库';
  if (load.state === 'loading') return <p role="status" className="recite-status">正在准备今天的记忆卡…</p>;
  if (load.state !== 'ready' || !cards.length || done) {
    const isErr = load.state === 'error';
    const expired = load.state === 'expired';
    const interrupted = Boolean(session.interruption && !isErr && !expired);
    const title = expired ? '删除记录已更新，请重新取卡'
      : isErr ? '暂时读不到记忆队列'
        : interrupted ? '原待巩固卡片已中断恢复'
          : done && (cards.length || session.reports?.length) ? '这一组完成了' : '暂时没有可复习的内容';
    return (
      <section className="recite-done" role={isErr || expired || interrupted ? 'alert' : 'status'}>
        <h2>{title}</h2>
        {isErr ? (
          <p className="recite-error">本机服务或网络暂时没有响应，可以重试加载或先返回。</p>
        ) : (
          <>
            {interrupted && <p className="recite-error">{session.interruption!.message}</p>}
            <EncounterSummary session={session} />
          </>
        )}
        {done && session.compressionReceipt && <CompressionReceiptCard receipt={session.compressionReceipt} />}
        {done && session.compressionFallback && <p>{session.compressionFallback}</p>}
        <div className="recite-error-actions" style={{ justifyContent: 'center' }}>
          {(isErr || expired || interrupted) && (
            <button type="button" className="primary-button" onClick={session.reload}>
              {expired || interrupted ? '重新取卡' : '重试'}
            </button>
          )}
          <a
            className={isErr || expired || interrupted ? 'tonal-button' : 'primary-button'}
            href={fromHref} onClick={e => { e.preventDefault(); onExit(); }}
          >
            {backLabel}
          </a>
        </div>
      </section>
    );
  }
  if (!card || !task || !mode) return null;
  const kindMeta = cardKindMeta(kind);
  const contextHref = safeSourceContextHref(card.sourceContext);
  const occurrenceId = occurrenceOf(card);
  const sourceLabel = session.source?.kind === 'today' ? '今日一组' : session.source?.label ?? '记忆';
  const headline = mode === 'recall' ? '正面提问 · 翻卡核对背面'
    : mode === 'cloze' || mode === 'transfer' ? CLOZE_HEADLINE[kind]
      : mode === 'shadow' ? '听一听，跟读这个词'
        : kind === 'vocab' ? `选出与释义相符的${card.lang === 'zh' ? '词句' : '单词'}` : RECOGNIZE_HEADLINE[kind];
  const showCompanion = shouldOfferCompanionCounterexample(card, {
    wrong: struggled || entry?.pending?.outcome === 'incorrect' || entry?.outcome === 'incorrect',
    revealed: entry?.outcome === 'revealed',
  });
  const taskCallbacks = {
    willRequeue: entry?.pending?.outcome !== 'correct' && canRequeue(cards, progress, index),
    onMistake: () => setStruggled(true),
    onAnswered: (outcome?: MemorizeOutcome) => {
      if (mode === 'shadow') session.useHint();
      if (outcome) session.judge(outcome);
      setAnswered(true);
    },
  };
  const progressView = summarizeSessionProgress(cards, progress, index);

  return (
    <section className="recite" aria-label="记忆会话">
      <header className="recite-top recite-top--compact">
        <span className="recite-progress">{sourceLabel} · {progressView.label}</span>
        <i className="recite-bar" style={{ width: `${progressView.percent}%` }} />
      </header>
      <div className="recite-main">
        <div className="recite-head">
          <div className="recite-meta-row">
            <span className="m3-chip" data-tone={kindMeta.tone === 'accent' ? 'sage' : kindMeta.tone}>{kindMeta.text}</span>
            <span className="m3-chip" data-tone={card.origin === 'personal' ? 'amber' : 'neutral'}>
              {ORIGIN_LABEL[card.origin]} · {MODE_LABEL[mode]}
            </span>
            {progressView.isRevisit && <span className="m3-chip" data-tone="amber">回队巩固</span>}
            {(card.lapseStreak ?? 0) >= 2 && <span className="m3-chip" data-tone="amber">易混反复 ×{card.lapseStreak}</span>}
            {(answered || entry?.pending) && !occurrenceId && card.sourceContext && (contextHref ? (
              <a
                className="m3-chip m3-chip--interactive" href={contextHref}
                onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate(contextHref); } }}
              >
                出处：{card.sourceContext.label} ↗
              </a>
            ) : <span className="m3-chip">出处：{card.sourceContext.label}</span>)}
          </div>
          {mode === 'shadow' && (
            <h1 lang={card.lang}>
              <FormulaText text={card.head} />
              {card.phonetic && <small className="recite-phonetic"> {card.phonetic}</small>}
            </h1>
          )}
          {task.mode === 'recognize' && (
            <div className="recite-definition"><FormulaText text={entry?.pending ? card.gloss : task.gloss} /></div>
          )}
          <h2 className="recite-task">{headline}</h2>
        </div>
        {session.interruption && (
          <p className="recite-error" role="alert">{session.interruption.message}</p>
        )}
        {recovered ? (
          <>
            {task.cloze && <MaskedSentence segments={task.cloze.segments} lang={card.lang} filled />}
            {!task.cloze && task.mode === 'recognize' && !!task.example.length && (
              <MaskedSentence segments={task.example} lang={card.lang} filled />
            )}
            {!task.cloze && mode === 'recall' && (
              <div className="m3-card recite-recall-front" lang={card.lang}>
                <FormulaText text={card.head} />
              </div>
            )}
            {!task.cloze && (mode === 'shadow' || mode === 'recall') && card.example && (
              <blockquote className="recite-sentence" lang={card.lang}><FormulaText text={card.example} /></blockquote>
            )}
            <div className="recite-reveal m3-card" role="status">
              <p>
                {recovered.outcome === 'correct' ? '上次已答对。' : '上次未答对。'}答案是{' '}
                <b lang={card.lang}><FormulaText text={task.cloze?.target ?? card.head} /></b>
                {card.phonetic ? ` ${card.phonetic}` : ''}。
                {taskCallbacks.willRequeue && '这张卡稍后再来看一次。'}
              </p>
              <button type="button" className="primary-button" onClick={() => settle(recovered.outcome)}>继续 ›</button>
              {recovered.outcome === 'incorrect' && (task.cloze || task.mode === 'recognize') && (
                <button type="button" className="text-button" onClick={() => setAnswered(true)}>
                  {task.cloze ? '再填一次' : '再选一次'}
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            {mode === 'recall' && <RecallTask card={card} settle={settle} resetKey={resetKey} {...taskCallbacks} />}
            {task.mode === 'recognize' && (
              <>
                {!!task.example.length && <MaskedSentence segments={task.example} lang={card.lang} filled={false} />}
                <RecognizeChoices card={card} settle={settle} resetKey={resetKey} {...taskCallbacks} />
              </>
            )}
            {task.cloze && mode !== 'shadow' && (
              <ClozeTask key={resetKey} card={card} cloze={task.cloze} settle={settle} resetKey={resetKey} {...taskCallbacks} />
            )}
            {mode === 'shadow' && <ShadowTask card={card} cloze={task.cloze} settle={settle} resetKey={resetKey} {...taskCallbacks} />}
          </>
        )}
        {occurrenceId && (trace === card ? (
          <Backtrace occurrenceId={occurrenceId} onClose={() => setTrace(null)} />
        ) : (
          <button type="button" className="text-button recite-trace" onClick={() => {
            if (answered || entry?.pending || session.useHint()) setTrace(card);
          }}>
            {answered || entry?.pending ? '查看原题出处 ›' : '查看原题出处（计为提示）'}
          </button>
        ))}
        {task.mode === 'recognize' && entry?.pending && !task.example.length && card.example && (
          <blockquote className="recite-sentence" lang={card.lang}><FormulaText text={card.example} /></blockquote>
        )}
        {showCompanion && (
          <div className="recite-companion-row">
            <button type="button" className="tonal-button" onClick={() => citeToCompanionDrawer(buildCompanionCounterexampleCitation(card))}>
              用反例讲清它 · 问同伴
            </button>
          </div>
        )}
        {canHint && (
          <button
            type="button" className="text-button recite-hint" onClick={openHint}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); }}
          >
            看提示
          </button>
        )}
        {hintOpen && showHint && (
          <p className="recite-hint-text" role="status">提示：<FormulaText text={hintText} /></p>
        )}
        {session.stoppingLine?.stopRecommended && (
          <p role="status" className="recite-hint-text">
            {session.stoppingLine.headline} <button type="button" className="text-button" onClick={onExit}>先收尾休息</button>
          </p>
        )}
        <EncounterSummary session={session} />
      </div>
    </section>
  );
}
