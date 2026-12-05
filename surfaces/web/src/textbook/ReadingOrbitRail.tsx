import { useEffect, useState, type MouseEvent, type RefObject } from 'react';
import { api, readReadingAids, type ReadingAidAddress, type ReadingAidLinks, type ReadingAidSelection } from '../api';
import { openReferenceWorkslot } from '../shell/AppShell';
import { captureReadingReturn } from '../shell/ReferenceWorkslot';
import './reading-orbit.css';

export interface TocHeading { readonly id: string; readonly title: string; readonly depth?: number; readonly retention?: number }
export interface OrbitPrompt { readonly id: string; readonly prompt: string; readonly source?: string }
const pulseTone = (r?: number) => (r === undefined ? 'steady' : r >= 0.75 ? 'high' : r >= 0.45 ? 'mid' : 'low');

export function useReadingAidBlock(container: RefObject<HTMLElement | null>, enabled: boolean, sourceKey: string, selected?: string) {
  const [current, setCurrent] = useState<{ key: string; id: string }>();
  useEffect(() => {
    if (!enabled || !container.current) return;
    const visible = new Set<Element>();
    const select = (element: Element | undefined) => {
      if (element instanceof HTMLElement && element.dataset.blockId) {
        setCurrent(previous => previous?.key === sourceKey && previous.id === element.dataset.blockId
          ? previous : { key: sourceKey, id: element.dataset.blockId! });
      }
    };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      }
      const inView = [...visible].sort((a, b) =>
        Math.abs(a.getBoundingClientRect().top - 120) - Math.abs(b.getBoundingClientRect().top - 120));
      select(inView.find(item => item.id === 'tb-' + selected) ?? inView[0]);
    }, { rootMargin: '-10% 0px -40% 0px' });
    const main = container.current;
    main.querySelectorAll('article[data-block-id]').forEach(block => observer.observe(block));
    const onFocus = (event: FocusEvent) => select((event.target as Element | null)?.closest('article[data-block-id]') ?? undefined);
    main.addEventListener('focusin', onFocus);
    return () => { observer.disconnect(); main.removeEventListener('focusin', onFocus); };
  }, [container, enabled, sourceKey, selected]);
  return enabled ? (current?.key === sourceKey ? current.id : selected) : undefined;
}

export function useReadingAidLinks(address: ReadingAidAddress | undefined) {
  const { sourceId, rev, blockId } = address ?? {};
  const key = address ? JSON.stringify([sourceId, rev, blockId]) : '';
  const [state, setState] = useState<{ key: string; links: ReadingAidLinks }>();
  useEffect(() => {
    if (!sourceId || rev === undefined || !blockId) return;
    const controller = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden || controller.signal.aborted) return;
      pending = true;
      try {
        const links = await readReadingAids({ sourceId, rev, blockId }, controller.signal);
        if (!controller.signal.aborted) setState({ key, links });
      } catch {
        if (!controller.signal.aborted) setState(undefined);
      } finally { pending = false; }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [sourceId, rev, blockId, key]);
  return state?.key === key ? state.links : undefined;
}

export function readingAidTriggerId({ sourceId, rev, blockId }: ReadingAidAddress, aid: string) {
  return ['reading-aid', sourceId, rev, blockId, aid].join(':');
}

export function openReadingAid(address: ReadingAidAddress, selection: ReadingAidSelection, trigger: HTMLElement) {
  const anchor = captureReadingReturn(address, trigger);
  if (!anchor) return;
  openReferenceWorkslot({ readingAid: { ...selection, address, anchor } });
}

export function ReadingTocRail({ items, activeId, fontSize = 'md', narrow = false, onFontSize, onNarrowChange, onSelect, reading }: {
  items: readonly TocHeading[]; activeId?: string; fontSize?: 'sm' | 'md' | 'lg'; narrow?: boolean;
  reading?: { address: ReadingAidAddress; links: ReadingAidLinks };
  onFontSize?: (size: 'sm' | 'md' | 'lg') => void; onNarrowChange?: (narrow: boolean) => void; onSelect?: (id: string) => void;
}) {
  return (
    <aside className="ro-rail" aria-label="章节目录与排版控制">
      {(onFontSize || onNarrowChange) && <div className="ro-typo-bar" role="toolbar" aria-label="阅读排版">{onFontSize && (['sm', 'md', 'lg'] as const).map(sz => <button key={sz} type="button" aria-pressed={fontSize === sz} onClick={() => onFontSize(sz)}>{sz === 'sm' ? '小' : sz === 'md' ? '中' : '大'}</button>)}{onNarrowChange && <button type="button" aria-pressed={narrow} onClick={() => onNarrowChange(!narrow)}>{narrow ? '标准栏' : '专注窄栏'}</button>}</div>}
      <ol className="ro-toc-list">{items.map(item => <li key={item.id} data-depth={Math.min(2, item.depth ?? 0)}><a href={`#${encodeURIComponent(item.id)}`} aria-current={activeId === item.id ? 'location' : undefined} onClick={() => onSelect?.(item.id)}><i className={`ro-dot is-${pulseTone(item.retention)}`} aria-hidden="true" /><span>{item.title}</span></a></li>)}</ol>
      {reading && reading.links.prerequisites.length > 0 && <div className="ro-typo-bar" role="group" aria-label="先修补读">
        {reading.links.prerequisites.map(({ prereqId, label, ref }) => <button type="button" key={prereqId}
          id={readingAidTriggerId(reading.address, prereqId)}
          onClick={event => openReadingAid(reading.address, { mode: 'prerequisite', refs: [ref] }, event.currentTarget)}>
          补读 · {label}
        </button>)}
      </div>}
    </aside>
  );
}

export function OrbitSalienceStrip({ blockId, marginalExpectedForgetting, prompts, onSubmit }: {
  blockId: string; marginalExpectedForgetting: number; prompts: readonly OrbitPrompt[];
  onSubmit?: (promptId: string, outcome: 'recalled' | 'shaky' | 'skipped') => void;
}) {
  const [dismissed, setDismissed] = useState(false);
  const [done, setDone] = useState<Record<string, string>>({});
  if (dismissed || marginalExpectedForgetting < 2 || !prompts.length) return null;
  const answer = (promptId: string, outcome: 'recalled' | 'shaky' | 'skipped') => {
    setDone(prev => ({ ...prev, [promptId]: outcome }));
    onSubmit?.(promptId, outcome);
    void api('/bus/orbit-salience', { method: 'POST', body: { blockId, promptId, outcome } }).catch(() => null);
  };
  const skip = (e: MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    setDismissed(true);
  };
  return (
    <details className="ro-orbit" open>
      <summary className="ro-orbit-summary"><span>节末自检 · 回顾本节要点</span><button type="button" className="ro-skip" onClick={skip}>先跳过</button></summary>
      <div className="ro-orbit-body">{prompts.map(p => <div key={p.id} className="ro-orbit-item"><p>{p.prompt}{p.source && <small> · {p.source}</small>}</p>{done[p.id] ? <span className="ro-orbit-done">已记入掌握曲线</span> : <div className="ro-orbit-actions"><button type="button" onClick={() => answer(p.id, 'recalled')}>想起来了</button><button type="button" onClick={() => answer(p.id, 'shaky')}>有点模糊</button><button type="button" onClick={() => answer(p.id, 'skipped')}>跳过</button></div>}</div>)}</div>
    </details>
  );
}
