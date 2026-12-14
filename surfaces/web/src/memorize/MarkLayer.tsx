import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type MouseEvent, type ReactNode, type SetStateAction } from 'react';
import {
  HIGHLIGHT_COLORS, applyHighlightSpan, eraseHighlightRange, hasHighlightOverlap, loadHighlightSpans,
  resolveSelectionOffsets, saveHighlightSpans, unwrapContainerMarks, wrapTextRangeInContainer,
  type HighlightColor, type HighlightSpan,
} from '../ui/highlighter';
import '../ui/selection-menu.css';
import { showUndoToast } from '../ui/UndoToast';
import { markStudyText, withdrawStudyMark, type StudyMarkSource } from './api';

export type MarkedSpan = { readonly start: number; readonly end: number; readonly id?: string };
type FloatingMenu = { readonly start: number; readonly end: number; readonly x: number; readonly y: number; readonly activeColor?: HighlightColor; readonly existingMarkId?: string };

const clampMenuX = (cx: number) => {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 375;
  return vw <= 240 ? vw / 2 : Math.min(vw - 120, Math.max(120, cx));
};

function findDomOffset(rootText: string, sourceText: string, start: number, end: number) {
  const snippet = sourceText.slice(start, end);
  if (!snippet) return null;
  if (rootText.slice(start, end) === snippet) return { start, end };
  let best = -1;
  let bestDist = Infinity;
  for (let i = rootText.indexOf(snippet); i !== -1; i = rootText.indexOf(snippet, i + 1)) {
    const dist = Math.abs(i - start);
    if (dist < bestDist) { bestDist = dist; best = i; }
  }
  return best >= 0 ? { start: best, end: best + snippet.length } : null;
}

export function MarkLayer({ language, region, text, source, marked, onChange, children }: {
  language: 'en' | 'zh'; readonly region: 'passage' | 'stem' | 'option'; readonly text: string;
  source: StudyMarkSource; marked: readonly MarkedSpan[];
  readonly onChange: Dispatch<SetStateAction<readonly MarkedSpan[]>>; readonly children: ReactNode;
}) {
  const sourceKey = source.kind === 'material' ? `material:${source.materialId}:${source.materialRev}` : `question:${source.paperId}:${source.paperRev}:${source.questionId}:${source.attemptId ?? ''}`;
  const hlKey = `mangekyo:hl:${sourceKey}:${region}`;
  const [highlights, setHighlights] = useState<HighlightSpan[]>(() => loadHighlightSpans(hlKey));
  const [menu, setMenu] = useState<FloatingMenu | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const pending = useRef(new Set<string>());
  const generation = useRef(0);

  useLayoutEffect(() => {
    setHighlights(loadHighlightSpans(hlKey));
    setMenu(null);
    return () => { generation.current += 1; pending.current.clear(); };
  }, [hlKey]);

  useEffect(() => {
    const root = ref.current?.querySelector('[data-mark-text]');
    if (!(root instanceof HTMLElement)) return;
    unwrapContainerMarks(root);
    if (!highlights.length && !marked.length) return;
    const clamp = (n: number) => Math.max(0, Math.min(text.length, n));
    const sorted = [...new Set([...highlights, ...marked].flatMap(s => [clamp(s.start), clamp(s.end)]))].sort((a, b) => a - b);
    const rootText = root.textContent ?? '';
    const segments = sorted.slice(0, -1).flatMap((a, i) => {
      const b = sorted[i + 1]!;
      const hl = b > a ? highlights.find(h => h.start <= a && h.end >= b) : undefined;
      const mk = b > a ? marked.find(m => m.start <= a && m.end >= b) : undefined;
      const dom = (hl || mk) ? findDomOffset(rootText, text, a, b) : null;
      return dom ? [{ domStart: dom.start, domEnd: dom.end, spanKey: `${a}:${b}`, ...(hl ? { hl: hl.color } : {}), ...(mk ? { mk: mk.id ?? '' } : {}) }] : [];
    });
    for (const seg of segments.sort((a, b) => b.domStart - a.domStart)) {
      wrapTextRangeInContainer(root, seg.domStart, seg.domEnd, { ...(seg.hl ? { hl: seg.hl } : {}), ...(seg.mk !== undefined ? { mk: seg.mk } : {}), spanKey: seg.spanKey });
    }
  }, [highlights, marked, text]);

  const openMenuAt = (start: number, end: number, rect: DOMRect, exactMark: boolean) => {
    const coverHl = highlights.find(item => item.start <= start && item.end >= end);
    const coverMk = marked.find(item => (exactMark ? item.start === start && item.end === end : item.start <= start && item.end >= end));
    setMenu({
      start: exactMark ? start : (coverHl?.start ?? coverMk?.start ?? start),
      end: exactMark ? end : (coverHl?.end ?? coverMk?.end ?? end),
      x: clampMenuX(rect.left + rect.width / 2), y: Math.max(12, rect.top - 48),
      ...(coverHl ? { activeColor: coverHl.color } : {}), ...(coverMk?.id ? { existingMarkId: coverMk.id } : {}),
    });
  };

  useEffect(() => {
    const syncSelection = () => {
      const root = ref.current?.querySelector('[data-mark-text]');
      const sel = window.getSelection();
      if (!(root instanceof HTMLElement) || !sel || !sel.rangeCount || sel.isCollapsed) return;
      const range = sel.getRangeAt(0);
      const resolved = resolveSelectionOffsets(root, range, text);
      if (!resolved) { setMenu(prev => (prev ? null : prev)); return; }
      const rect = range.getBoundingClientRect();
      if (rect.width || rect.height) openMenuAt(resolved.start, resolved.end, rect, true);
    };
    const onPointerDown = (e: PointerEvent) => { if (!(e.target instanceof Element && e.target.closest('.mark-selection-menu, mark[data-hl], mark[data-mk]'))) setMenu(null); };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    document.addEventListener('selectionchange', syncSelection);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('selectionchange', syncSelection);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [highlights, marked, text]);

  const updateHighlights = (next: HighlightSpan[]) => {
    setHighlights(next); saveHighlightSpans(hlKey, next);
    window.getSelection()?.removeAllRanges(); setMenu(null);
  };

  async function withGuard(key: string, fn: () => Promise<void>, errorMsg: string) {
    if (pending.current.has(key)) return;
    pending.current.add(key);
    const current = generation.current;
    try { await fn(); }
    catch { if (current === generation.current) showUndoToast({ phase: 'error', message: errorMsg, durationMs: 3200 }); }
    finally { if (current === generation.current) pending.current.delete(key); }
  }

  const undo = (id: string) => withGuard(id, async () => {
    const gen = generation.current;
    await withdrawStudyMark(id);
    if (gen === generation.current) onChange(prev => prev.filter(item => item.id !== id));
  }, '未能撤销，请重试。');

  function markSelected() {
    if (!menu) return;
    const span = { start: menu.start, end: menu.end };
    const existing = marked.find(item => item.start === span.start && item.end === span.end);
    window.getSelection()?.removeAllRanges(); setMenu(null);
    if (existing) { if (existing.id) void undo(existing.id); return; }
    const head = text.slice(span.start, span.end).trim();
    if (!head) return;
    const gen = generation.current;
    void withGuard(`${span.start}:${span.end}`, async () => {
      const saved = await markStudyText({ ...source, language, region, head, start: span.start, end: span.end });
      if (gen !== generation.current) return;
      onChange(prev => (prev.some(item => item.id === saved.id) ? prev : [...prev, { ...span, id: saved.id }]));
      const elsewhere = marked.some(item => text.slice(item.start, item.end).toLowerCase() === head.toLowerCase());
      const shortHead = head.length > 18 ? `${head.slice(0, 18)}…` : head;
      showUndoToast({
        phase: 'success',
        message: elsewhere ? `「${shortHead}」已在个人复习中 · 已补充本题出处` : `已将「${shortHead}」加入个人复习`,
        undoToken: saved.id, undoLabel: '撤销', durationMs: 3200, onUndo: () => undo(saved.id),
      });
    }, '这处词句未能标记，请刷新后重试。');
  }

  function onMarkClick(event: MouseEvent<HTMLDivElement>) {
    if (window.getSelection() && !window.getSelection()!.isCollapsed) return;
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('mark[data-span]') : null;
    if (!target?.dataset.span) return;
    const [a, b] = target.dataset.span.split(':').map(Number);
    if (a !== undefined && b !== undefined && Number.isFinite(a) && Number.isFinite(b) && b > a) openMenuAt(a, b, target.getBoundingClientRect(), false);
  }

  const label = language === 'zh' ? '标句' : '标词';
  return (
    <div className="mark-layer" ref={ref} onClick={onMarkClick}>
      <div data-mark-text>{children}</div>
      {menu && (
        <div className="mark-selection-menu" role="toolbar" aria-label="划选标注菜单" style={{ left: menu.x, top: menu.y }} onMouseDown={e => e.preventDefault()}>
          <span className="mark-hl-dots" role="group" aria-label="荧光笔颜色">
            {HIGHLIGHT_COLORS.map(({ color, label: colorLabel }) => (
              <button key={color} type="button" className={`mark-hl-dot${menu.activeColor === color ? ' is-active' : ''}`}
                data-hl-dot={color} aria-label={colorLabel} title={colorLabel}
                onClick={() => updateHighlights(applyHighlightSpan(highlights, { start: menu.start, end: menu.end, color }))} />
            ))}
          </span>
          {hasHighlightOverlap(highlights, menu.start, menu.end) && (
            <button type="button" className="mark-menu-action" onClick={() => updateHighlights(eraseHighlightRange(highlights, menu.start, menu.end))} title="擦除荧光笔">擦除</button>
          )}
          <span className="mark-menu-sep" aria-hidden="true" />
          <button type="button" className="mark-menu-action is-primary" onClick={markSelected} title={menu.existingMarkId ? `撤销${label}` : `${label}并加入个人复习`}>
            {menu.existingMarkId ? `取消${label}` : `${label}入复习`}
          </button>
        </div>
      )}
    </div>
  );
}
