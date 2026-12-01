import { useEffect, useState } from 'react';
import { fetchMemorize, type Overview, type Queue } from './api';
import { ReciteCard } from './ReciteCard';
import { latestKey } from '../deletion-watermark';
import { todayParams } from '../today-pack';
import './memorize.css';
import { useVisibleDocument } from '../workbook-presentation';
/**
 * P2 词书与背诵：个人复习本 + 内置词书。点开始直接进入 P4，不绕设置、不要求问卷。
 * `/memorize/session` 是专注态：无底栏、无交入 FAB，队列下标在 ReciteCard 里持有。
 */
export function MemorizePage({ session, deck, onNavigate }: { readonly session: boolean; readonly deck: string | null; readonly onNavigate?: (href: string) => void }) {
  const [queue, setQueue] = useState<Queue>();
  const [failed, setFailed] = useState(false);
  const foreground = useVisibleDocument();
  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      setFailed(false);
      setQueue(undefined);
      void fetchMemorize(session && deck ? `/memorize/queue?deck=${encodeURIComponent(deck)}` : '/memorize/overview', controller.signal)
        .then(value => setQueue(value), () => { if (!controller.signal.aborted) setFailed(true); });
    };
    load();
    const refresh = () => load();
    window.addEventListener(latestKey, refresh); window.addEventListener('focus', refresh);
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      controller.abort(); window.removeEventListener(latestKey, refresh); window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, [session, deck, foreground]);
  if (session) {
    const cards = queue?.deck?.cards ?? [];
    if (!queue) return <p role="status">正在读取词书…</p>;
    if (failed || !cards.length) return <section className="recite-done" role="status"><h2>{deck ? '这本词书今天已经读完了' : '暂时没有可背诵的内容'}</h2><a className="primary-button" href="/memorize">返回词书与背诵</a></section>;
    return <ReciteCard cards={cards} catalogId={queue.deck!.catalog.id} label={queue.deck!.catalog.title.slice(0, 8)} backHref="/memorize" onExit={() => (onNavigate ?? ((href: string) => { location.href = href; }))('/memorize')} onProgress={() => {}} />;
  }
  const go = (href: string) => (event: React.MouseEvent) => { event.preventDefault(); (onNavigate ?? ((next: string) => { location.href = next; }))(href); };
  return <section className="memorize" aria-label="词书与背诵">
    <h1>词书与背诵</h1>
    {failed ? <p role="alert">暂时读不到词书。请刷新重试。</p> : !queue ? <p role="status">正在读取…</p> : <>
      <div className="memorize-block">
        <h2>个人复习{queue.personal.length ? ` · ${queue.personal.length} 项待看` : ''}</h2>
        {queue.personal.length ? <>
          <p>自动汇总做题与阅读中标出的词句，同词多题只算 1 项</p>
          <a className="primary-button" href={'/today?' + todayParams('any', '3min')} onClick={go('/today?' + todayParams('any', '3min'))}>开始今日复习</a>
          <ul className="memorize-list">{queue.personal.map(card => <li key={card.key}><span lang={card.language}>{card.head}</span><em>{card.occurrences.length > 1 ? `${card.occurrences.length} 道题` : card.occurrences[0]?.mark.kind === 'question' ? '1 道题' : '阅读'}</em></li>)}</ul>
        </> : <p className="memorize-empty">还没有个人复习词条。做题或阅读时点「标词 / 标句」，会自动收到这里。</p>}
      </div>
      <div className="memorize-block">
        <h2>内置词书与背诵</h2>
        {queue.catalogs.map(catalog => <article className="memorize-catalog" key={catalog.id}>
          <span className="recite-badge" data-tone="neutral">{catalog.language === 'en' ? '内置词书' : '内置背诵'}</span>
          <h3>{catalog.title}</h3>
          <p>已读 {catalog.progress.totalRead} / {catalog.progress.total}{catalog.language === 'en' ? ` · 含例句，共 ${catalog.progress.total} 个高频词` : ` · 共 ${catalog.progress.total} 条`}</p>
          <a className="tonal-button" href={`/memorize/session?deck=${encodeURIComponent(catalog.id)}`} onClick={go(`/memorize/session?deck=${encodeURIComponent(catalog.id)}`)}>{catalog.progress.totalRead ? '继续背诵' : '开始背诵'}</a>
        </article>)}
      </div>
    </>}
  </section>;
}
