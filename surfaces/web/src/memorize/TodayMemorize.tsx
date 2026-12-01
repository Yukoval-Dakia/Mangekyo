import { useEffect, useState } from 'react';
import { fetchMemorize, type Overview } from './api';
import { ReciteCard } from './ReciteCard';
import { latestKey } from '../deletion-watermark';
import { todayParams } from '../today-pack';
/**
 * P1 「今天」里的背诵入口：有个人标词先给个人复习（≥2 项合成一条队列卡），
 * 再给内置英语词书与语文背诵。无历史也能 1 步开始，不要求问卷或模型。
 */
export function TodayMemorize({ mode, duration, onNavigate }: { readonly mode: string; readonly duration: string | undefined; readonly onNavigate: (href: string) => void }) {
  const [overview, setOverview] = useState<Overview>();
  const [queue, setQueue] = useState<readonly import('./api').DeckCard[] | null>(null);
  const back = '/today?' + todayParams(mode, duration as never);
  useEffect(() => {
    const controller = new AbortController();
    const load = () => void fetchMemorize('/memorize/overview', controller.signal).then(setOverview, () => undefined);
    load();
    const refresh = () => load();
    window.addEventListener(latestKey, refresh); window.addEventListener('focus', refresh);
    return () => { controller.abort(); window.removeEventListener(latestKey, refresh); window.removeEventListener('focus', refresh); };
  }, []);
  if (queue) return <ReciteCard cards={queue} label="个人复习" backHref={back} revalidateSource onExit={() => { setQueue(null); onNavigate(back); }} onProgress={() => {}} />;
  if (!overview) return null;
  const english = overview.catalogs.find(catalog => catalog.language === 'en');
  const chinese = overview.catalogs.find(catalog => catalog.language === 'zh');
  const personal = overview.personal;
  const personalTitle = personal.length === 1 ? `回看 ${personal[0]!.head}` : `今日个人复习（${personal.length} 项）`;
  const personalWhy = personal.length === 1
    ? (personal[0]!.occurrences.length > 1 ? `你在 ${personal[0]!.occurrences.length} 道题里标了这个词` : '你在阅读或做题中标了这个词')
    : '包含你做题与阅读中标出的词句，同词已合并为 1 项';
  return <section className="today-memorize" aria-label="背诵与个人复习">
    {personal.length > 0 && <article className="tv2-hero tv2-hero--memorize">
      <div className="tv2-hero-kicker"><span className="recite-badge" data-tone="amber">个人复习</span><span className="tnum">约 {personal.length} 分钟</span></div>
      <h2>{personalTitle}</h2><p className="tv2-why">{personalWhy}</p>
      <div className="tv2-hero-actions"><button type="button" className="tv2-btn tv2-btn--primary" onClick={() => setQueue(personal)}>{personal.length === 1 ? '开始' : '开始复习'}</button></div>
    </article>}
    {[english, chinese].filter(Boolean).map(catalog => catalog && <article className="tv2-hero tv2-hero--memorize" key={catalog.id}>
      <div className="tv2-hero-kicker"><span className="recite-badge">{catalog.language === 'en' ? (catalog.progress.totalRead ? '内置词书' : '内置词书 · 无历史可背') : `内置背诵 · ${catalog.progress.total} 条`}</span></div>
      <h2>{catalog.title}</h2>
      <p className="tv2-why">{catalog.language === 'en' ? `${catalog.progress.total} 个高频词含例句，打开就能直接开始背诵，无需测验或设置。${catalog.progress.totalRead ? ` 已读 ${catalog.progress.totalRead}/${catalog.progress.total}。` : ''}` : '公版名句与易错字，打开即可背诵。'}</p>
      <div className="tv2-hero-actions"><a className="tv2-btn tv2-btn--tonal" href={`/memorize/session?deck=${encodeURIComponent(catalog.id)}`} onClick={event => { event.preventDefault(); onNavigate(`/memorize/session?deck=${encodeURIComponent(catalog.id)}`); }}>{catalog.language === 'en' ? (catalog.progress.totalRead ? '继续背诵' : '立即开始背诵') : '打开背诵'}</a></div>
    </article>)}
    {!personal.length && <div className="tv2-queue-reason today-memorize-empty">个人复习：做题或阅读时点「标词」，会自动收到这里复习。</div>}
    <a className="text-button" href="/memorize" onClick={event => { event.preventDefault(); onNavigate('/memorize'); }}>浏览全部词书与语文背诵 ›</a>
  </section>;
}
