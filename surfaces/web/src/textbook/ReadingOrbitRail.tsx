import { useEffect, useState, type RefObject } from 'react';
import { readReadingAids, type ReadingAidAddress, type ReadingAidLinks, type ReadingAidSelection } from '../api';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import MathText from '../math-text';
import { openReferenceWorkslot } from '../shell/AppShell';
import { captureReadingReturn } from '../shell/ReferenceWorkslot';
import { pulseLabels, type PulseConcept } from './pulse-projection';
import { BoardNotes } from './BoardNotes';
import './reading-orbit.css';

export interface TocHeading {
  readonly id: string; readonly title: string; readonly isFormula?: boolean; readonly depth?: number; readonly state?: PulseConcept['state'];
}
const FONT_LABELS = { sm: ['A-', '缩小字号'], md: ['A', '标准字号'], lg: ['A+', '放大字号'] } as const;

export function useReadingAidBlock(container: RefObject<HTMLElement | null>, enabled: boolean, sourceKey: string, selected?: string) {
  const [current, setCurrent] = useState<{ key: string; id: string }>();
  useEffect(() => {
    const main = container.current;
    if (!enabled || !main) return;
    const visible = new Set<Element>();
    const observed = new Set<Element>();
    const select = (el?: Element | null) => {
      const id = el instanceof HTMLElement ? el.dataset.blockId : undefined;
      if (id) setCurrent(prev => (prev?.key === sourceKey && prev.id === id ? prev : { key: sourceKey, id }));
    };
    const observer = new IntersectionObserver(entries => {
      for (const e of entries) e.isIntersecting ? visible.add(e.target) : visible.delete(e.target);
      const inView = [...visible].sort(
        (a, b) => Math.abs(a.getBoundingClientRect().top - 120) - Math.abs(b.getBoundingClientRect().top - 120),
      );
      select(inView.find(item => item.id === 'tb-' + selected) ?? inView[0]);
    }, { rootMargin: '-10% 0px -40% 0px' });
    const syncObserved = () => {
      const next = new Set(main.querySelectorAll('article[data-block-id]'));
      for (const el of observed) {
        if (!next.has(el)) {
          observer.unobserve(el);
          observed.delete(el);
          visible.delete(el);
        }
      }
      for (const el of next) {
        if (!observed.has(el)) {
          observer.observe(el);
          observed.add(el);
        }
      }
    };
    syncObserved();
    const mutations = new MutationObserver(syncObserved);
    mutations.observe(main, { childList: true, subtree: true });
    const onFocus = (e: FocusEvent) => select((e.target as Element | null)?.closest('article[data-block-id]'));
    main.addEventListener('focusin', onFocus);
    return () => {
      mutations.disconnect();
      observer.disconnect();
      main.removeEventListener('focusin', onFocus);
    };
  }, [container, enabled, sourceKey, selected]);
  return enabled ? (current?.key === sourceKey ? current.id : selected) : undefined;
}

export function useReadingAidLinks(address: ReadingAidAddress | undefined) {
  const { sourceId, rev, blockId } = address ?? {};
  const pageKey = address ? `${sourceId}:${rev}` : '';
  const [state, setState] = useState<{ pageKey: string; blockId: string; links: ReadingAidLinks }>();
  useEffect(() => {
    if (!sourceId || rev === undefined || !blockId) {
      setState(undefined);
      return;
    }
    const ctrl = new AbortController();
    let pending = false;
    let generation = 0;
    const unsubscribe = subscribeDeletionWatermark(() => {
      generation++;
      setState(undefined);
    });
    const refresh = async () => {
      if (pending || document.hidden || ctrl.signal.aborted) return;
      pending = true;
      const request = generation;
      try {
        const links = await readReadingAids({ sourceId, rev, blockId }, ctrl.signal);
        if (!ctrl.signal.aborted && request === generation) setState({ pageKey, blockId, links });
      } catch { if (!ctrl.signal.aborted) setState(undefined); }
      finally { pending = false; }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      unsubscribe();
      ctrl.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [sourceId, rev, blockId, pageKey]);
  if (!pageKey || state?.pageKey !== pageKey) return;
  if (state.blockId === blockId) return state.links;
  // 同页移动焦点时仅保留整页锚点，避免原位展开被滚动打断。
  return { ...state.links, comparison: null, prerequisites: [], masteredBridge: null, ambientBacklinks: [] };
}

export const readingAidTriggerId = ({ sourceId, rev, blockId }: ReadingAidAddress, aid: string) =>
  ['reading-aid', sourceId, rev, blockId, aid].join(':');
export function openReadingAid(address: ReadingAidAddress, selection: ReadingAidSelection, trigger: HTMLElement) {
  const anchor = captureReadingReturn(address, trigger);
  if (anchor) openReferenceWorkslot({ readingAid: { ...selection, address, anchor } });
}

export function ReadingTocRail({ pageId, items, activeId, fontSize, narrow, onFontSize, onNarrowChange, reading }: {
  pageId?: string;
  items: readonly TocHeading[]; activeId?: string; fontSize: 'sm' | 'md' | 'lg'; narrow: boolean;
  reading?: { address: ReadingAidAddress; links: ReadingAidLinks };
  onFontSize: (size: 'sm' | 'md' | 'lg') => void; onNarrowChange: (narrow: boolean) => void;
}) {
  return (
    <aside className="ro-rail" aria-label="本章脉络与排版控制">
      <div className="ro-head">
        <span className="ro-title">本章脉络</span>
        <div className="ro-bar" role="toolbar" aria-label="字号与栏宽">
          {(['sm', 'md', 'lg'] as const).map(sz => (
            <button key={sz} type="button" className="m3-chip m3-chip--interactive ro-type-btn"
              aria-pressed={fontSize === sz} aria-label={FONT_LABELS[sz][1]} onClick={() => onFontSize(sz)}>{FONT_LABELS[sz][0]}</button>
          ))}
          <button type="button" className="m3-chip m3-chip--interactive ro-type-btn"
            aria-pressed={narrow} aria-label="切换窄栏阅读" onClick={() => onNarrowChange(!narrow)}>窄栏</button>
        </div>
      </div>
      {pageId && <BoardNotes key={pageId} id={pageId} mode="rail" />}
      <ol className="ro-toc-list">{items.map(item => (
        <li key={item.id} data-depth={Math.min(2, item.depth ?? 0)}>
          <a href={`#${encodeURIComponent(item.id)}`} aria-current={activeId === item.id ? 'location' : undefined}
            onClick={() => document.getElementById(item.id)?.focus()}>
            <i className={`ro-dot is-${item.state ?? 'unknown'}`} role="img"
              aria-label={item.state && item.state !== 'unknown' ? pulseLabels[item.state] : '掌握度未知'} />
            <div className="ro-toc-title"><MathText text={item.isFormula ? `$${item.title}$` : item.title} /></div>
          </a>
        </li>
      ))}</ol>
      {reading && reading.links.prerequisites?.length > 0 && (
        <div className="ro-bar" role="group" aria-label="先修补读">
          {reading.links.prerequisites.map(({ prereqId, label, ref }) => (
            <button key={prereqId} type="button" className="m3-chip m3-chip--interactive"
              id={readingAidTriggerId(reading.address, prereqId)}
              onClick={e => openReadingAid(reading.address, { mode: 'prerequisite', refs: [ref] }, e.currentTarget)}>补读 · {label}</button>
          ))}
        </div>
      )}
    </aside>
  );
}
