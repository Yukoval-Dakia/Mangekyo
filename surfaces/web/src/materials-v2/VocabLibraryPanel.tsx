import { useEffect, useRef, useState, type DragEvent, type MouseEvent } from 'react';
import { eraseVocabDeck, fetchMemorize, patchVocabDeck, type MemorizeDeckSummary, type Overview } from '../memorize/api';
import { AnkiImportDialog } from '../memorize/AnkiImportDialog';
import { FormulaText } from '../memorize/FormulaText';
import { cardKindMeta } from '../memorize/session-model';
import '../memorize/memorize.css';

const sessionHref = (deck: string) => `/memorize/session?deck=${encodeURIComponent(deck)}&from=/materials?tab=memorize`;
const onLink = (onNavigate: ((href: string) => void) | undefined, href: string) => (e: MouseEvent) => {
  if (!onNavigate) return;
  e.preventDefault();
  onNavigate(href);
};

function DeckMenu({ deck, onChanged, onError }: {
  readonly deck: MemorizeDeckSummary;
  readonly onChanged: () => void;
  readonly onError: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) { setOpen(false); setConfirming(false); }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  async function mutate(run: () => Promise<unknown>, errMsg: string) {
    if (busy) return;
    setBusy(true);
    try {
      await run();
      onChanged();
    } catch {
      onError(errMsg);
      setConfirming(false);
    } finally {
      setBusy(false);
      setOpen(false);
    }
  }

  return (
    <div className="vocab-menu-wrap" ref={wrapRef}>
      <button type="button" className="vocab-menu-button" aria-haspopup="dialog" aria-expanded={open} aria-label={`${deck.title} 的更多操作`} onClick={() => { setOpen(!open); setConfirming(false); }}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="12" cy="19" r="1.8" /></svg>
      </button>
      {open && (
        <div className="vocab-menu-pop" role="dialog" aria-label="词书操作">
          <button type="button" role="option" aria-selected={deck.enabled} disabled={busy}
            onClick={() => void mutate(() => patchVocabDeck(deck.id, { expectedRev: deck.rev ?? 1, enabled: !deck.enabled }), '这次调整没有保存。请刷新后重试。')}>
            {deck.enabled ? '暂停今日任务编排' : '加入今日任务编排'}
          </button>
          <p className="vocab-menu-note">用途说明：这本词书只用于你这台设备上的背诵编排与作答记录；整包删除后词条、媒体与学习进度一并清除，不可恢复。</p>
          <button type="button" className="vocab-danger" disabled={busy}
            onClick={() => confirming
              ? void mutate(() => eraseVocabDeck(deck.id, { expectedRev: deck.rev ?? 1 }), '删除没有完成。请刷新后重试。')
              : setConfirming(true)}>
            {confirming ? '再点一次确认整包删除' : '整包删除这本词书'}
          </button>
        </div>
      )}
    </div>
  );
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
    void fetchMemorize('/memorize/overview', controller.signal).then(
      value => { if (!controller.signal.aborted) setOverview(value); },
      () => { if (!controller.signal.aborted) setFailed(true); },
    );
    return () => controller.abort();
  }, [tick]);

  const reload = () => setTick(v => v + 1);
  const onDropFile = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) { setDropped(file); setImporting(true); }
  };

  const personal = overview?.personal ?? [];
  const decks = overview?.decks ?? [];
  const personalHref = sessionHref('personal');

  return (
    <div className="vocab-library">
      <div className="vocab-library-head">
        <div>
          <h2>记忆微卡与词书</h2>
          <p className="vocab-block-note">来自错题与教材的记忆微卡、导入词书和内置起步包在这里统一管理，实战做对后也会自动减少重复复习。</p>
        </div>
        <button type="button" className="primary-button" onClick={() => setImporting(true)}>+ 导入词书</button>
      </div>
      <p className="vocab-block-note">支持导入 .apkg / .tsv / .csv / .txt 词书与卡片包</p>

      {failed ? <p role="alert">暂时读不到记忆库。请刷新重试。</p> : !overview ? <p role="status">正在读取…</p> : (
        <>
          <section className="vocab-block" aria-label="来自错题与教材的记忆微卡">
            <h3>来自错题与教材的记忆微卡{personal.length ? ` · ${personal.length} 项` : ''}</h3>
            <p className="vocab-block-note">自动汇集做题错题、活教材要点与阅读标词，词汇、公式和易混对会保留原出处，按掌握节奏自然融入今日复习。</p>
            {personal.length ? (
              <>
                <a className="primary-button vocab-start" href={personalHref} onClick={onLink(onNavigate, personalHref)}>开始今日一组</a>
                <ul className="memorize-list">
                  {personal.slice(0, 6).map(card => {
                    const meta = cardKindMeta(card.cardKind);
                    return (
                      <li key={card.key}>
                        <span lang={card.language}><span className="m3-chip" data-tone={meta.tone === 'accent' ? 'sage' : meta.tone}>{meta.text}</span> <FormulaText text={card.head} /></span>
                        <em>{card.sourceContext?.label ?? (card.occurrences.length > 1 ? `${card.occurrences.length} 处出处` : card.occurrences[0]?.mark.kind === 'question' ? '来自错题 / 试卷' : '来自阅读')}</em>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <div className="m3-card memorize-box">
                <p className="vocab-block-note">做题时的错题要点、教材里的公式概念，以及阅读时点「标词 / 标句」留下的词条，都会自动汇入这里并附带原出处。</p>
                <a className="tonal-button vocab-start" href={personalHref} onClick={onLink(onNavigate, personalHref)}>打开记忆微卡复习</a>
              </div>
            )}
          </section>

          <section className="vocab-block" aria-label="我的导入词书与卡片包">
            <h3>我的导入词书与卡片包{decks.length ? ` · ${decks.length} 本` : ''}</h3>
            {decks.length === 0 ? (
              <div
                className="vocab-drop vocab-drop--library" data-dragging={dragging} role="button" tabIndex={0}
                onDragOver={e => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
                onDrop={onDropFile} onClick={() => setImporting(true)}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setImporting(true); } }}
              >
                <strong>还没有导入的词书或卡片包</strong>
                <span>把 .apkg / .tsv / .csv / .txt 拖到这里，或点击开始导入</span>
              </div>
            ) : (
              <div className="vocab-deck-grid">
                {decks.map(deck => {
                  const pct = deck.entryCount > 0 ? Math.min(100, Math.round((deck.learned / deck.entryCount) * 100)) : 0;
                  const href = sessionHref(deck.id);
                  return (
                    <article key={deck.id} className="m3-card vocab-deck" data-paused={!deck.enabled}>
                      <header className="vocab-deck-head">
                        <span className="m3-chip">{deck.lang === 'zh' ? '中文' : '英语'}</span>
                        {deck.hasAudio && <span className="m3-chip">含音频</span>}
                        {!deck.enabled && <span className="m3-chip" data-tone="amber">已暂停编排</span>}
                        <DeckMenu deck={deck} onChanged={reload} onError={setNotice} />
                      </header>
                      <h4>{deck.title}</h4>
                      <p className="vocab-deck-meta">{deck.entryCount} 词{deck.hasExamples ? ' · 含例句' : ''}{deck.mediaCount > 0 ? ` · 媒体 ${deck.mediaCount}` : ''}</p>
                      <div className="vocab-progress" role="progressbar" aria-valuemin={0} aria-valuemax={deck.entryCount} aria-valuenow={deck.learned} aria-label="已在语境认出进度">
                        <i style={{ width: `${pct}%` }} />
                      </div>
                      <p className="vocab-deck-meta">已在语境认出 {deck.learned}/{deck.entryCount}</p>
                      <a className="tonal-button vocab-start" href={href} onClick={onLink(onNavigate, href)}>开始今日一组</a>
                    </article>
                  );
                })}
              </div>
            )}
            {notice && <p role="alert" className="recite-error">{notice}</p>}
          </section>

          <section className="vocab-block" aria-label="内置起步记忆包">
            <h3>内置起步记忆包</h3>
            {overview.catalogs.map(catalog => {
              const href = sessionHref(catalog.id);
              return (
                <article className="m3-card memorize-box" key={catalog.id}>
                  <span className="m3-chip">{catalog.language === 'en' ? '内置英语' : '内置古诗文'}</span>
                  <h4>{catalog.title}</h4>
                  <p className="vocab-deck-meta">已读 {catalog.progress.totalRead} / {catalog.progress.total}{catalog.language === 'en' ? ' · 含例句高频词' : ' · 公版名句与易错字'}</p>
                  <a className="tonal-button vocab-start" href={href} onClick={onLink(onNavigate, href)}>{catalog.progress.totalRead ? '继续复习' : '开始复习'}</a>
                </article>
              );
            })}
          </section>
        </>
      )}

      {importing && <AnkiImportDialog onClose={() => { setImporting(false); setDropped(undefined); }} onNavigate={onNavigate} onImported={reload} {...(dropped ? { initialFile: dropped } : {})} />}
    </div>
  );
}
