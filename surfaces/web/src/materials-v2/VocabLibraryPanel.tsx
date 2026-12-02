import { useEffect, useRef, useState, type DragEvent } from 'react';
import { eraseVocabDeck, fetchMemorize, patchVocabDeck, type MemorizeDeckSummary, type Overview } from '../memorize/api';
import { AnkiImportDialog } from '../memorize/AnkiImportDialog';
import { FormulaText } from '../memorize/FormulaText';
import { cardKindMeta } from '../memorize/session-model';
import '../memorize/memorize.css';

/* 记忆微卡与词书 tab：①来自错题与教材的记忆微卡 ②我的导入词书与卡片包 ③内置起步记忆包。
   三点菜单：加入/暂停今日任务、用途说明（静态文案）、整包删除（二次确认）。 */

function startSession(onNavigate: ((href: string) => void) | undefined, href: string) {
  return (event: React.MouseEvent) => {
    if (!onNavigate) return;
    event.preventDefault();
    onNavigate(href);
  };
}

function PersonalBlock({ overview, onNavigate }: { readonly overview: Overview; readonly onNavigate?: ((href: string) => void) | undefined }) {
  const personal = overview.personal;
  const personalHref = '/memorize/session?deck=personal&from=/materials?tab=memorize';
  return <section className="vocab-block" aria-label="来自错题与教材的记忆微卡">
    <h3>来自错题与教材的记忆微卡{personal.length ? ` · ${personal.length} 项` : ''}</h3>
    <p className="vocab-block-note">自动汇集做题错题、活教材要点与阅读标词，词汇、公式和易混对会保留原出处，按掌握节奏自然融入今日复习。</p>
    {personal.length ? <>
      <a className="primary-button vocab-start" href={personalHref} onClick={startSession(onNavigate, personalHref)}>开始今日一组</a>
      <ul className="memorize-list">{personal.slice(0, 6).map(card => {
        const meta = cardKindMeta(card.cardKind);
        return <li key={card.key}>
          <span lang={card.language}><span className="recite-badge" data-tone={meta.tone}>{meta.text}</span> <FormulaText text={card.head} /></span>
          <em>{card.sourceContext?.label ?? (card.occurrences.length > 1 ? `${card.occurrences.length} 处出处` : card.occurrences[0]?.mark.kind === 'question' ? '来自错题 / 试卷' : '来自阅读')}</em>
        </li>;
      })}</ul>
    </> : <div className="memorize-empty">
      <p className="vocab-block-note">做题时的错题要点、教材里的公式概念，以及阅读时点「标词 / 标句」留下的词条，都会自动汇入这里并附带原出处。</p>
      <a className="tonal-button vocab-start" href={personalHref} onClick={startSession(onNavigate, personalHref)}>打开记忆微卡复习</a>
    </div>}
  </section>;
}

function DeckMenu({ deck, onChanged, onError }: { readonly deck: MemorizeDeckSummary; readonly onChanged: () => void; readonly onError: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) { setOpen(false); setConfirming(false); }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);
  async function toggleEnabled() {
    if (busy) return;
    setBusy(true);
    try {
      await patchVocabDeck(deck.id, { expectedRev: deck.rev ?? 1, enabled: !deck.enabled });
      onChanged();
    } catch { onError('这次调整没有保存。请刷新后重试。'); }
    finally { setBusy(false); setOpen(false); }
  }
  async function erase() {
    if (busy) return;
    if (!confirming) { setConfirming(true); return; }
    setBusy(true);
    try {
      await eraseVocabDeck(deck.id, { expectedRev: deck.rev ?? 1 });
      onChanged();
    } catch { onError('删除没有完成。请刷新后重试。'); setConfirming(false); }
    finally { setBusy(false); setOpen(false); }
  }
  return <div className="vocab-menu-wrap" ref={wrapRef}>
    <button type="button" className="vocab-menu-button" aria-haspopup="dialog" aria-expanded={open} aria-label={`${deck.title} 的更多操作`} onClick={() => { setOpen(!open); setConfirming(false); }}>
      <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="12" cy="19" r="1.8" /></svg>
    </button>
    {open && <div className="vocab-menu-pop" role="dialog" aria-label="词书操作">
      <button type="button" role="option" aria-selected={deck.enabled} disabled={busy} onClick={() => void toggleEnabled()}>
        {deck.enabled ? '暂停今日任务编排' : '加入今日任务编排'}
      </button>
      <p className="vocab-menu-note">用途说明：这本词书只用于你这台设备上的背诵编排与作答记录；整包删除后词条、媒体与学习进度一并清除，不可恢复。</p>
      <button type="button" className="vocab-danger" disabled={busy} onClick={() => void erase()}>
        {confirming ? '再点一次确认整包删除' : '整包删除这本词书'}
      </button>
    </div>}
  </div>;
}

function DeckCard({ deck, onNavigate, onChanged, onError }: { readonly deck: MemorizeDeckSummary; readonly onNavigate?: ((href: string) => void) | undefined; readonly onChanged: () => void; readonly onError: (message: string) => void }) {
  const percent = deck.entryCount > 0 ? Math.min(100, Math.round((deck.learned / deck.entryCount) * 100)) : 0;
  const href = `/memorize/session?deck=${encodeURIComponent(deck.id)}&from=/materials?tab=memorize`;
  return <article className="vocab-deck" data-paused={!deck.enabled}>
    <header className="vocab-deck-head">
      <span className="recite-badge" data-tone="neutral">{deck.lang === 'zh' ? '中文' : '英语'}</span>
      {deck.hasAudio && <span className="recite-badge" data-tone="neutral">含音频</span>}
      {!deck.enabled && <span className="recite-badge" data-tone="amber">已暂停编排</span>}
      <DeckMenu deck={deck} onChanged={onChanged} onError={onError} />
    </header>
    <h4>{deck.title}</h4>
    <p className="vocab-deck-meta">{deck.entryCount} 词{deck.hasExamples ? ' · 含例句' : ''}{deck.mediaCount > 0 ? ` · 媒体 ${deck.mediaCount}` : ''}</p>
    <div className="vocab-progress" role="progressbar" aria-valuemin={0} aria-valuemax={deck.entryCount} aria-valuenow={deck.learned} aria-label="已在语境认出进度">
      <i style={{ width: `${percent}%` }} />
    </div>
    <p className="vocab-deck-meta">已在语境认出 {deck.learned}/{deck.entryCount}</p>
    <a className="tonal-button vocab-start" href={href} onClick={startSession(onNavigate, href)}>开始今日一组</a>
  </article>;
}

export function VocabLibraryPanel({ onNavigate }: { readonly onNavigate?: ((href: string) => void) | undefined }) {
  const [overview, setOverview] = useState<Overview>();
  const [failed, setFailed] = useState(false);
  const [importing, setImporting] = useState(false);
  const [dropped, setDropped] = useState<File | undefined>();
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState('');
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    void fetchMemorize('/memorize/overview', controller.signal).then(value => {
      if (!controller.signal.aborted) setOverview(value);
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [tick]);

  function reload() { setTick(value => value + 1); }

  function onDropFile(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) { setDropped(file); setImporting(true); }
  }

  const decks = overview?.decks ?? [];

  return <div className="vocab-library">
    <div className="vocab-library-head">
      <div>
        <h2>记忆微卡与词书</h2>
        <p className="vocab-block-note">来自错题与教材的记忆微卡、导入词书和内置起步包在这里统一管理，实战做对后也会自动减少重复复习。</p>
      </div>
      <button type="button" className="primary-button" onClick={() => setImporting(true)}>+ 导入词书</button>
    </div>
    <p className="vocab-block-note">支持导入 .apkg / .tsv / .csv / .txt 词书与卡片包</p>

    {failed ? <p role="alert">暂时读不到记忆库。请刷新重试。</p> : !overview ? <p role="status">正在读取…</p> : <>
      <PersonalBlock overview={overview} onNavigate={onNavigate} />

      <section className="vocab-block" aria-label="我的导入词书与卡片包">
        <h3>我的导入词书与卡片包{decks.length ? ` · ${decks.length} 本` : ''}</h3>
        {decks.length === 0 && <div className="vocab-drop vocab-drop--library" data-dragging={dragging}
          onDragOver={event => { event.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDropFile}
          role="button" tabIndex={0}
          onClick={() => setImporting(true)}
          onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setImporting(true); } }}>
          <strong>还没有导入的词书或卡片包</strong>
          <span>把 .apkg / .tsv / .csv / .txt 拖到这里，或点击开始导入</span>
        </div>}
        {decks.length > 0 && <div className="vocab-deck-grid">
          {decks.map(deck => <DeckCard key={deck.id} deck={deck} onNavigate={onNavigate} onChanged={reload} onError={setNotice} />)}
        </div>}
        {notice && <p role="alert" className="recite-error">{notice}</p>}
      </section>

      <section className="vocab-block" aria-label="内置起步记忆包">
        <h3>内置起步记忆包</h3>
        {overview.catalogs.map(catalog => <article className="memorize-catalog" key={catalog.id}>
          <span className="recite-badge" data-tone="neutral">{catalog.language === 'en' ? '内置英语' : '内置古诗文'}</span>
          <h4>{catalog.title}</h4>
          <p className="vocab-deck-meta">已读 {catalog.progress.totalRead} / {catalog.progress.total}{catalog.language === 'en' ? ' · 含例句高频词' : ' · 公版名句与易错字'}</p>
          <a className="tonal-button vocab-start" href={`/memorize/session?deck=${encodeURIComponent(catalog.id)}&from=/materials?tab=memorize`} onClick={startSession(onNavigate, `/memorize/session?deck=${encodeURIComponent(catalog.id)}&from=/materials?tab=memorize`)}>{catalog.progress.totalRead ? '继续复习' : '开始复习'}</a>
        </article>)}
      </section>
    </>}

    {importing && <AnkiImportDialog onClose={() => { setImporting(false); setDropped(undefined); }} onNavigate={onNavigate} onImported={reload} {...(dropped ? { initialFile: dropped } : {})} />}
  </div>;
}
