import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { formatLearnerError } from '../api';
import { latestKey } from '../deletion-watermark';
import { Icon } from '../icons';
import { useResource } from '../workspace';
import { markVocabCue, vocabCuePath, type VocabCueReading, type VocabCueWord } from './vocab-cue';
import { firstWordIndex, isVocabText, rovingWordStop, tokenizeVocabText } from './vocab-cue-text';

type Navigate = ((href: string) => void) | undefined;

function StuckContext({ word, onNavigate }: { readonly word: VocabCueWord; readonly onNavigate: Navigate }) {
  const [open, setOpen] = useState(false);
  const href = `/materials/saved/${encodeURIComponent(word.materialId)}`;
  return (
    <span className="vc-context">
      <button type="button" className="m3-chip m3-chip--interactive" data-tone="amber" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        {word.word}
        <Icon name="chevron" />
      </button>
      {open && (
        <span className="vc-context-body" role="note" aria-label={`${word.word} 的原句`}>
          <q>{word.sentence}</q>
          <a className="vc-context-source" href={href} onClick={e => { e.preventDefault(); onNavigate?.(href); }}>
            来自《{word.title}》
          </a>
        </span>
      )}
    </span>
  );
}

function Summary({ reading, onNavigate }: { readonly reading: VocabCueReading; readonly onNavigate: Navigate }) {
  if (reading.kind === 'insufficient') {
    return <p className="vc-empty">{reading.reason === '这份材料里还没有你的词汇记录。' ? '尚无词汇记录，阅读中点按生词即可积累。' : reading.reason}</p>;
  }
  const stuck = reading.words.filter(w => w.state === 'stuck');
  return (
    <>
      <p className="vc-counts" aria-label="词汇统计">
        <span><strong>{reading.uniqueWords}</strong> 个词</span>
        <span className="vc-count-known">认识 {reading.summary.known}</span>
        <span className="vc-count-stuck">卡读 {reading.summary.stuck}</span>
        <span>未知 {reading.summary.unknown}</span>
      </p>
      {stuck.length > 0 && (
        <div className="vc-stuck" role="group" aria-label="卡读的词，点击查看原句">
          {stuck.map(word => <StuckContext key={word.word} word={word} onNavigate={onNavigate} />)}
        </div>
      )}
    </>
  );
}

export function VocabCuePanel({ materialId, text, fallback, onNavigate }: {
  readonly materialId: string;
  readonly text: string;
  readonly fallback: ReactNode;
  readonly onNavigate: Navigate;
}) {
  const cue = useResource<VocabCueReading>(vocabCuePath(materialId));
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const interactive = isVocabText(text);
  const tokens = useMemo(() => (interactive ? tokenizeVocabText(text) : []), [text, interactive]);
  const [stopIndex, setStopIndex] = useState(() => firstWordIndex(tokens));
  const wordRefs = useRef(new Map<number, HTMLButtonElement>());
  const reloadRef = useRef(cue.reload);
  reloadRef.current = cue.reload;
  const reading = cue.data;

  const states = useMemo(() => {
    const map = new Map<string, VocabCueWord>();
    if (reading?.kind === 'evidence') for (const w of reading.words) map.set(w.word, w);
    return map;
  }, [reading]);

  useEffect(() => {
    setSelected(null);
    setError('');
    setStopIndex(firstWordIndex(tokenizeVocabText(text)));
  }, [materialId]);

  useEffect(() => {
    const reload = () => reloadRef.current();
    window.addEventListener(latestKey, reload);
    window.addEventListener('focus', reload);
    return () => { window.removeEventListener(latestKey, reload); window.removeEventListener('focus', reload); };
  }, [materialId]);

  if (!interactive) return <>{fallback}</>;
  const stop = tokens[stopIndex]?.kind === 'word' ? stopIndex : firstWordIndex(tokens);
  const selectedToken = selected === null ? undefined : tokens[selected];
  const chosen = selectedToken?.kind === 'word' ? states.get(selectedToken.word) : undefined;
  const rev = reading?.materialRev;
  const storageOnly = reading?.kind === 'insufficient' && reading.reason.includes('仅保存');
  const canMark = rev !== undefined && !storageOnly;

  function onTextKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') { setSelected(null); return; }
    const next = rovingWordStop(tokens, stop, event.key);
    if (next === null) return;
    event.preventDefault();
    setStopIndex(next);
    wordRefs.current.get(next)?.focus();
  }

  async function mark(state: 'known' | 'stuck' | 'cleared') {
    if (!selectedToken || selectedToken.kind !== 'word' || rev === undefined || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await markVocabCue({
        materialId, materialRev: rev, word: selectedToken.word, state,
        ...(state === 'cleared' ? {} : { offset: selectedToken.index }),
      });
      if (result.reading) cue.replace(result.reading);
      else cue.reload();
      if (state === 'cleared') setSelected(null);
    } catch (failure) {
      setError(formatLearnerError(failure, '这次标记没有保存，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="vc-panel" aria-label="选读提示">
      <header className="vc-head">
        <h2>选读提示</h2>
        {cue.error
          ? <p className="vc-empty" role="alert">暂时无法读取词汇记录。<button type="button" className="text-button" onClick={cue.reload}>重试</button></p>
          : reading ? <Summary reading={reading} onNavigate={onNavigate} /> : <p className="vc-empty">正在读取词汇记录…</p>}
      </header>
      <div className="vc-text" role="group" aria-label="材料正文，点按或用方向键选择英文单词" onKeyDown={onTextKey}>
        {tokens.map((token, index) => token.kind === 'text' ? token.raw : canMark ? (
          <button
            type="button" key={`${token.word}-${index}`} className="vc-word"
            data-state={states.get(token.word)?.state ?? 'unknown'}
            tabIndex={index === stop ? 0 : -1} aria-pressed={selected === index}
            ref={node => { if (node) wordRefs.current.set(index, node); else wordRefs.current.delete(index); }}
            onFocus={() => setStopIndex(index)}
            onClick={() => setSelected(selected === index ? null : index)}
          >
            {token.raw}
          </button>
        ) : (
          <span key={`${token.word}-${index}`} className="vc-word vc-word-static" data-state={states.get(token.word)?.state ?? 'unknown'}>{token.raw}</span>
        ))}
      </div>
      <div className="vc-bar" role="group" aria-label="词汇标记" data-active={selected !== null}>
        {!canMark ? (
          <span className="vc-bar-hint">
            {storageOnly ? (
              <>
                这份材料仅保存，获准学习后才能标记词汇。{' '}
                <a className="vc-link" href="/me?section=data" onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate('/me?section=data'); } }}>去授权用于学习</a>
              </>
            ) : cue.error ? '暂时无法读取这份材料的用途，请稍后重试。' : '正在读取材料用途…'}
          </span>
        ) : selected === null ? (
          <span className="vc-bar-hint">点按或用方向键选中正文里的词，标记「认识」或「卡住」。</span>
        ) : (
          <>
            <span className="vc-bar-word">
              {chosen?.state === 'known' ? '已标记认识' : chosen?.state === 'stuck' ? '已标记卡读' : '尚未标记'} · <strong>{selectedToken?.kind === 'word' ? selectedToken.word : ''}</strong>
            </span>
            {chosen?.state !== 'known' && <button type="button" className="m3-btn m3-btn--tonal m3-btn--sm" disabled={busy} onClick={() => void mark('known')}>认识</button>}
            {chosen?.state !== 'stuck' && <button type="button" className="m3-btn m3-btn--sm vc-btn-stuck" disabled={busy} onClick={() => void mark('stuck')}>卡住</button>}
            {chosen && <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm" disabled={busy} onClick={() => void mark('cleared')}>撤回标记</button>}
            <button type="button" className="m3-btn m3-btn--text m3-btn--sm" disabled={busy} onClick={() => setSelected(null)}>取消</button>
          </>
        )}
        {error && <p className="vc-error" role="alert">{error}</p>}
      </div>
    </section>
  );
}

export function VocabCueListHint({ reading }: { readonly reading: VocabCueReading | undefined }) {
  if (!reading || reading.kind !== 'evidence') return null;
  return (
    <span className="vc-list-hint" aria-label="词汇统计">
      <span className="vc-count-known">认识 {reading.summary.known}</span>
      <span className="vc-count-stuck">卡读 {reading.summary.stuck}</span>
      <span>未知 {reading.summary.unknown}</span>
    </span>
  );
}
