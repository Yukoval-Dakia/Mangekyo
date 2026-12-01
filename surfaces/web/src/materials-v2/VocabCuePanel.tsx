import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { latestKey } from '../deletion-watermark';
import { Icon } from '../icons';
import { useResource } from '../workspace';
import { markVocabCue, vocabCuePath, type VocabCueReading, type VocabCueWord } from './vocab-cue';
import { firstWordIndex, isVocabText, rovingWordStop, tokenizeVocabText } from './vocab-cue-text';

type MarkedWord = VocabCueWord & { readonly key: string };
type Navigate = ((href: string) => void) | undefined;

function StuckContext({ word, onNavigate }: { readonly word: VocabCueWord; readonly onNavigate: Navigate }) {
  const [open, setOpen] = useState(false);
  return (
    <span className="vc-context">
      <button type="button" className="vc-chip vc-chip-stuck" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {word.word}
        <Icon name="chevron" />
      </button>
      {open && (
        <span className="vc-context-body" role="note" aria-label={`${word.word} 的原句`}>
          <q>{word.sentence}</q>
          <a className="vc-context-source" href={`/materials/saved/${encodeURIComponent(word.materialId)}`}
            onClick={event => { event.preventDefault(); onNavigate?.(`/materials/saved/${encodeURIComponent(word.materialId)}`); }}>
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
  const stuck = reading.words.filter(word => word.state === 'stuck');
  return (
    <>
      <p className="vc-counts" aria-label="词汇统计">
        <span><strong>{reading.uniqueWords}</strong> 个词</span>
        <span className="vc-count vc-count-known">认识 {reading.summary.known}</span>
        <span className="vc-count vc-count-stuck">卡读 {reading.summary.stuck}</span>
        <span className="vc-count vc-count-unknown">未知 {reading.summary.unknown}</span>
      </p>
      {stuck.length > 0 && (
        <div className="vc-stuck" role="group" aria-label="卡读的词，点击查看原句">
          {stuck.map(word => <StuckContext key={word.word} word={word} onNavigate={onNavigate} />)}
        </div>
      )}
    </>
  );
}

/**
 * 阅读内标记：点选正文里的词，在底部的操作条上标记认识 / 卡住或撤回；
 * 顶部只显示去重后的计数，卡读词可展开回看此前的原句。
 */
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
  const tokens = useMemo(() => interactive ? tokenizeVocabText(text) : [], [text, interactive]);
  const [stopIndex, setStopIndex] = useState(() => firstWordIndex(tokens));
  const wordRefs = useRef(new Map<number, HTMLButtonElement>());
  const reading = cue.data;
  const reloadRef = useRef(cue.reload);
  reloadRef.current = cue.reload;
  const states = useMemo(() => {
    const map = new Map<string, MarkedWord>();
    if (reading?.kind === 'evidence') for (const word of reading.words) map.set(word.word, { ...word, key: word.word });
    return map;
  }, [reading]);
  useEffect(() => { setSelected(null); setError(''); setStopIndex(firstWordIndex(tokenizeVocabText(text))); }, [materialId]);
  // 用途或删除水位变化时重新读取：撤权后不再显示旧证据，重新授权后不再命中旧空缓存。
  useEffect(() => {
    const reload = () => reloadRef.current();
    window.addEventListener(latestKey, reload);
    window.addEventListener('focus', reload);
    return () => { window.removeEventListener(latestKey, reload); window.removeEventListener('focus', reload); };
  }, [materialId]);
  if (!interactive) return <>{fallback}</>;
  // 正文只有一个 Tab 站点；方向键在词之间移动，Enter / Space 走按钮原生的点击。
  const stop = tokens[stopIndex]?.kind === 'word' ? stopIndex : firstWordIndex(tokens);
  const chosen = selected === null ? undefined : states.get(tokens[selected]?.kind === 'word' ? tokens[selected].word : '');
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
    const token = selected === null ? undefined : tokens[selected];
    if (!token || token.kind !== 'word' || rev === undefined || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await markVocabCue({
        materialId, materialRev: rev, word: token.word, state,
        ...(state === 'cleared' ? {} : { offset: token.index }),
      });
      if (result.reading) cue.replace(result.reading);
      else cue.reload();
      if (state === 'cleared') setSelected(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '这次标记没有保存，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="vc-panel" aria-label="选读提示">
      <header className="vc-head">
        <h2>选读提示</h2>
        {cue.error ? <p className="vc-empty" role="alert">暂时无法读取词汇记录。<button type="button" className="text-button" onClick={cue.reload}>重试</button></p>
          : reading ? <Summary reading={reading} onNavigate={onNavigate} /> : <p className="vc-empty">正在读取词汇记录…</p>}
      </header>
      <div className="vc-text" role="group" aria-label="材料正文，点按或用方向键选择英文单词" onKeyDown={onTextKey}>
        {tokens.map((token, index) => token.kind === 'text' ? token.raw : (canMark ? (
          <button type="button" key={`${token.word}-${index}`} className="vc-word" data-state={states.get(token.word)?.state ?? 'unknown'}
            tabIndex={index === stop ? 0 : -1} aria-pressed={selected === index}
            ref={node => { if (node) wordRefs.current.set(index, node); else wordRefs.current.delete(index); }}
            onFocus={() => setStopIndex(index)}
            onClick={() => setSelected(selected === index ? null : index)}>
            {token.raw}
          </button>
        ) : (
          <span key={`${token.word}-${index}`} className="vc-word vc-word-static" data-state={states.get(token.word)?.state ?? 'unknown'}>{token.raw}</span>
        )))}
      </div>
      <div className="vc-bar" role="group" aria-label="词汇标记" data-active={selected !== null}>
        {!canMark ? <span className="vc-bar-hint">{storageOnly ? <>这份材料仅保存，获准学习后才能标记词汇。 <a className="vc-link" href="/me?section=data" onClick={event => { if (!onNavigate) return; event.preventDefault(); onNavigate('/me?section=data'); }}>去授权用于学习</a></> : cue.error ? '暂时无法读取这份材料的用途，请稍后重试。' : '正在读取材料用途…'}</span>
          : selected === null ? <span className="vc-bar-hint">点按或用方向键选中正文里的词，标记「认识」或「卡住」。</span> : (
          <>
            <span className="vc-bar-word">{chosen?.state === 'known' ? '已标记认识' : chosen?.state === 'stuck' ? '已标记卡读' : '尚未标记'} · <strong>{tokens[selected]?.kind === 'word' ? tokens[selected].word : ''}</strong></span>
            {chosen?.state !== 'known' && <button type="button" className="vc-action vc-action-known" disabled={busy} onClick={() => mark('known')}>认识</button>}
            {chosen?.state !== 'stuck' && <button type="button" className="vc-action vc-action-stuck" disabled={busy} onClick={() => mark('stuck')}>卡住</button>}
            {chosen && <button type="button" className="vc-action vc-action-clear" disabled={busy} onClick={() => mark('cleared')}>撤回标记</button>}
            <button type="button" className="vc-action vc-action-cancel" disabled={busy} onClick={() => setSelected(null)}>取消</button>
          </>
        )}
        {error && <p className="vc-error" role="alert">{error}</p>}
      </div>
    </section>
  );
}

/** 列表里的轻量选读提示：只在已有本人词汇证据时出现。 */
export function VocabCueListHint({ reading }: { readonly reading: VocabCueReading | undefined }) {
  if (!reading || reading.kind !== 'evidence') return null;
  return (
    <span className="vc-list-hint" aria-label="词汇统计">
      <span className="vc-count vc-count-known">认识 {reading.summary.known}</span>
      <span className="vc-count vc-count-stuck">卡读 {reading.summary.stuck}</span>
      <span className="vc-count vc-count-unknown">未知 {reading.summary.unknown}</span>
    </span>
  );
}
