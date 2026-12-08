import { useEffect, useState, type RefObject } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { readReadingAids, type ReadingAidAddress, type ReadingAidLinks, type ReadingAidSelection } from '../api';
import MathText from '../math-text';
import { openReferenceWorkslot } from '../shell/AppShell';
import { captureReadingReturn } from '../shell/ReferenceWorkslot';
import { TextbookZoomRail, type TextbookZoomLevel } from './ElasticTextbookWidgets.tsx';
import './reading-orbit.css';

export interface TocHeading {
  readonly id: string;
  readonly title: string;
  readonly isFormula?: boolean;
  readonly depth?: number;
  readonly retention?: number;
}
const pulseTone = (r?: number) => (r === undefined ? 'steady' : r >= 0.75 ? 'high' : r >= 0.45 ? 'mid' : 'low');

export function useReadingAidBlock(container: RefObject<HTMLElement | null>, enabled: boolean, sourceKey: string, selected?: string) {
  const [current, setCurrent] = useState<{ key: string; id: string }>();
  useEffect(() => {
    const main = container.current;
    if (!enabled || !main) return;
    const visible = new Set<Element>();
    const select = (el?: Element | null) => {
      const id = el instanceof HTMLElement ? el.dataset.blockId : undefined;
      if (id) setCurrent(prev => (prev?.key === sourceKey && prev.id === id ? prev : { key: sourceKey, id }));
    };
    const observer = new IntersectionObserver(
      entries => {
        for (const e of entries) e.isIntersecting ? visible.add(e.target) : visible.delete(e.target);
        const inView = [...visible].sort(
          (a, b) => Math.abs(a.getBoundingClientRect().top - 120) - Math.abs(b.getBoundingClientRect().top - 120),
        );
        select(inView.find(item => item.id === 'tb-' + selected) ?? inView[0]);
      },
      { rootMargin: '-10% 0px -40% 0px' },
    );
    main.querySelectorAll('article[data-block-id]').forEach(block => observer.observe(block));
    const onFocus = (e: FocusEvent) => select((e.target as Element | null)?.closest('article[data-block-id]'));
    main.addEventListener('focusin', onFocus);
    return () => {
      observer.disconnect();
      main.removeEventListener('focusin', onFocus);
    };
  }, [container, enabled, sourceKey, selected]);
  return enabled ? (current?.key === sourceKey ? current.id : selected) : undefined;
}

export function useReadingAidLinks(address: ReadingAidAddress | undefined) {
  const { sourceId, rev, blockId } = address ?? {};
  const key = address ? `${sourceId}:${rev}:${blockId}` : '';
  const [state, setState] = useState<{ key: string; links: ReadingAidLinks }>();
  useEffect(() => {
    if (!sourceId || rev === undefined || !blockId) return;
    const ctrl = new AbortController();
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden || ctrl.signal.aborted) return;
      pending = true;
      try {
        const links = await readReadingAids({ sourceId, rev, blockId }, ctrl.signal);
        if (!ctrl.signal.aborted) setState({ key, links });
      } catch {
        if (!ctrl.signal.aborted) setState(undefined);
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      ctrl.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [sourceId, rev, blockId, key]);
  return state?.key === key ? state.links : undefined;
}

export const readingAidTriggerId = ({ sourceId, rev, blockId }: ReadingAidAddress, aid: string) =>
  ['reading-aid', sourceId, rev, blockId, aid].join(':');
export function openReadingAid(address: ReadingAidAddress, selection: ReadingAidSelection, trigger: HTMLElement) {
  const anchor = captureReadingReturn(address, trigger);
  if (anchor) openReferenceWorkslot({ readingAid: { ...selection, address, anchor } });
}

export function ReadingTocRail({
  items,
  activeId,
  fontSize,
  narrow,
  onFontSize,
  onNarrowChange,
  reading,
  zoomLevel,
  onZoomChange,
}: {
  items: readonly TocHeading[];
  activeId?: string;
  fontSize: 'sm' | 'md' | 'lg';
  narrow: boolean;
  reading?: { address: ReadingAidAddress; links: ReadingAidLinks };
  zoomLevel?: TextbookZoomLevel;
  onZoomChange?: (level: TextbookZoomLevel) => void;
  onFontSize: (size: 'sm' | 'md' | 'lg') => void;
  onNarrowChange: (narrow: boolean) => void;
}) {
  return (
    <aside className="ro-rail" aria-label="章节目录与排版控制">
      {zoomLevel !== undefined && onZoomChange && (
        <TextbookZoomRail zoomLevel={zoomLevel} onZoomChange={onZoomChange} compact />
      )}
      <div className="ro-bar" role="toolbar" aria-label="阅读排版">
        {(['sm', 'md', 'lg'] as const).map(sz => (
          <button
            key={sz}
            type="button"
            className="m3-chip m3-chip--interactive"
            aria-pressed={fontSize === sz}
            onClick={() => onFontSize(sz)}
          >
            {sz === 'sm' ? '小' : sz === 'md' ? '中' : '大'}
          </button>
        ))}
        <button type="button" className="m3-chip m3-chip--interactive" aria-pressed={narrow} onClick={() => onNarrowChange(!narrow)}>
          {narrow ? '标准栏' : '专注窄栏'}
        </button>
      </div>
      <ol className="ro-toc-list">
        {items.map(item => (
          <li key={item.id} data-depth={Math.min(2, item.depth ?? 0)}>
            <a
              href={`#${encodeURIComponent(item.id)}`}
              aria-current={activeId === item.id ? 'location' : undefined}
              onClick={() => document.getElementById(item.id)?.focus()}
            >
              <i className={`ro-dot is-${pulseTone(item.retention)}`} aria-hidden="true" />
              {item.isFormula ? (
                <div
                  className="ro-toc-title"
                  dangerouslySetInnerHTML={{
                    __html: katex.renderToString(item.title, {
                      displayMode: false,
                      trust: false,
                      throwOnError: false,
                      maxSize: 10,
                    }),
                  }}
                />
              ) : (
                <div className="ro-toc-title">
                  <MathText text={item.title} />
                </div>
              )}
            </a>
          </li>
        ))}
      </ol>
      {reading && reading.links.prerequisites.length > 0 && (
        <div className="ro-bar" role="group" aria-label="先修补读">
          {reading.links.prerequisites.map(({ prereqId, label, ref }) => (
            <button
              key={prereqId}
              type="button"
              className="m3-chip m3-chip--interactive"
              id={readingAidTriggerId(reading.address, prereqId)}
              onClick={e => openReadingAid(reading.address, { mode: 'prerequisite', refs: [ref] }, e.currentTarget)}
            >
              补读 · {label}
            </button>
          ))}
        </div>
      )}
    </aside>
  );
}
