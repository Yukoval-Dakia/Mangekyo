import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type MouseEvent, type ReactNode, type SetStateAction } from 'react';
import {
  HIGHLIGHT_COLORS,
  applyHighlightSpan,
  eraseHighlightRange,
  hasHighlightOverlap,
  loadHighlightSpans,
  resolveSelectionOffsets,
  saveHighlightSpans,
  unwrapContainerMarks,
  wrapTextRangeInContainer,
  type HighlightColor,
  type HighlightSpan,
} from '../ui/highlighter';
import { markStudyText, withdrawStudyMark, type StudyMarkSource } from './api';

export type MarkedSpan = { readonly start: number; readonly end: number; readonly id?: string };

type FloatingMenu = {
  readonly start: number;
  readonly end: number;
  readonly x: number;
  readonly y: number;
  readonly activeColor?: HighlightColor;
  readonly existingMarkId?: string;
};

function clampMenuX(centerX: number): number {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 375;
  return vw <= 240 ? vw / 2 : Math.min(vw - 120, Math.max(120, centerX));
}

function findDomOffsetForSegment(rootText: string, sourceText: string, start: number, end: number): { start: number; end: number } | null {
  const snippet = sourceText.slice(start, end);
  if (!snippet) return null;
  if (rootText.slice(start, end) === snippet) return { start, end };
  let best = -1;
  let bestDist = Infinity;
  let cursor = rootText.indexOf(snippet);
  while (cursor !== -1) {
    const dist = Math.abs(cursor - start);
    if (dist < bestDist) {
      bestDist = dist;
      best = cursor;
    }
    cursor = rootText.indexOf(snippet, cursor + 1);
  }
  return best >= 0 ? { start: best, end: best + snippet.length } : null;
}

/**
 * 选中菜单标句/标词 + 四色荧光笔层：
 * 去掉常驻顶部按钮，划选文本后就地浮出四色荧光笔与「标句/标词」菜单；
 * 荧光笔本地持久化，标句/标词幂等入个人复习；不写 helpExposure，不影响作答。
 */
export function MarkLayer({
  language,
  region,
  text,
  source,
  marked,
  onChange,
  children,
}: {
  language: 'en' | 'zh';
  readonly region: 'passage' | 'stem' | 'option';
  readonly text: string;
  source: StudyMarkSource;
  marked: readonly MarkedSpan[];
  readonly onChange: Dispatch<SetStateAction<readonly MarkedSpan[]>>;
  readonly children: ReactNode;
}) {
  const sourceKey = makeSourceKey(source);
  const hlKey = `mangekyo:hl:${sourceKey}:${region}`;
  const [highlights, setHighlights] = useState<HighlightSpan[]>(() => loadHighlightSpans(hlKey));
  const [menu, setMenu] = useState<FloatingMenu | null>(null);
  const [toast, setToast] = useState<{ text: string; undo?: string } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const ref = useRef<HTMLDivElement>(null);
  const pending = useRef(new Set<string>());
  const generation = useRef(0);

  useLayoutEffect(() => {
    setHighlights(loadHighlightSpans(hlKey));
    setMenu(null);
    setToast(null);
    return () => {
      generation.current += 1;
      pending.current.clear();
      window.clearTimeout(timer.current);
    };
  }, [hlKey]);

  // 合并荧光笔与标句区间为互不重叠的原子段，逐段包装 <mark>，支持叠加而不破坏 MathText 结构。
  useEffect(() => {
    const root = ref.current?.querySelector('[data-mark-text]');
    if (!(root instanceof HTMLElement)) return;
    unwrapContainerMarks(root);
    if (highlights.length === 0 && marked.length === 0) return;

    const points = new Set<number>();
    for (const h of highlights) {
      points.add(Math.max(0, Math.min(text.length, h.start)));
      points.add(Math.max(0, Math.min(text.length, h.end)));
    }
    for (const m of marked) {
      points.add(Math.max(0, Math.min(text.length, m.start)));
      points.add(Math.max(0, Math.min(text.length, m.end)));
    }
    const sorted = [...points].sort((a, b) => a - b);
    const rootText = root.textContent ?? '';
    const segments: Array<{
      domStart: number;
      domEnd: number;
      hl?: HighlightColor;
      mk?: string;
      spanKey: string;
    }> = [];

    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i]!;
      const b = sorted[i + 1]!;
      if (b <= a) continue;
      const hl = highlights.find((h) => h.start <= a && h.end >= b);
      const mk = marked.find((m) => m.start <= a && m.end >= b);
      if (!hl && !mk) continue;
      const domRange = findDomOffsetForSegment(rootText, text, a, b);
      if (!domRange) continue;
      segments.push({
        domStart: domRange.start,
        domEnd: domRange.end,
        ...(hl ? { hl: hl.color } : {}),
        ...(mk ? { mk: mk.id ?? '' } : {}),
        spanKey: `${a}:${b}`,
      });
    }

    // 逆序包装，确保前段文本偏移不被后续 DOM 切分干扰。
    segments.sort((a, b) => b.domStart - a.domStart);
    for (const seg of segments) {
      wrapTextRangeInContainer(root, seg.domStart, seg.domEnd, {
        ...(seg.hl ? { hl: seg.hl } : {}),
        ...(seg.mk !== undefined ? { mk: seg.mk } : {}),
        spanKey: seg.spanKey,
      });
    }
  }, [highlights, marked, text]);

  // 监听划选，在选区上方浮出四色荧光笔 + 标句/标词菜单。
  useEffect(() => {
    const syncSelection = () => {
      const root = ref.current?.querySelector('[data-mark-text]');
      if (!(root instanceof HTMLElement)) return;
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        return;
      }
      const range = selection.getRangeAt(0);
      const resolved = resolveSelectionOffsets(root, range, text);
      if (!resolved) {
        setMenu((prev) => (prev ? null : prev));
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      const existingMark = marked.find((item) => item.start === resolved.start && item.end === resolved.end);
      const existingHl = highlights.find((item) => item.start <= resolved.start && item.end >= resolved.end);
      setMenu({
        start: resolved.start,
        end: resolved.end,
        x: clampMenuX(rect.left + rect.width / 2),
        y: Math.max(12, rect.top - 48),
        ...(existingHl ? { activeColor: existingHl.color } : {}),
        ...(existingMark?.id ? { existingMarkId: existingMark.id } : {}),
      });
    };

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest('.mark-selection-menu')) return;
      if (target instanceof Element && target.closest('mark[data-hl], mark[data-mk]')) return;
      setMenu(null);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null);
    };

    document.addEventListener('selectionchange', syncSelection);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('selectionchange', syncSelection);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [highlights, marked, text]);

  const chinese = language === 'zh';
  const markActionLabel = chinese ? '标句' : '标词';

  function applyColor(color: HighlightColor) {
    if (!menu) return;
    const next = applyHighlightSpan(highlights, { start: menu.start, end: menu.end, color });
    setHighlights(next);
    saveHighlightSpans(hlKey, next);
    window.getSelection()?.removeAllRanges();
    setMenu(null);
  }

  function eraseColor() {
    if (!menu) return;
    const next = eraseHighlightRange(highlights, menu.start, menu.end);
    setHighlights(next);
    saveHighlightSpans(hlKey, next);
    window.getSelection()?.removeAllRanges();
    setMenu(null);
  }

  async function markSelected() {
    if (!menu) return;
    const span = { start: menu.start, end: menu.end };
    const existing = marked.find((item) => item.start === span.start && item.end === span.end);
    window.getSelection()?.removeAllRanges();
    setMenu(null);
    if (existing) {
      if (existing.id) void undo(existing.id);
      return;
    }
    const key = `${span.start}:${span.end}`;
    if (pending.current.has(key)) return;
    pending.current.add(key);
    const current = generation.current;
    const head = text.slice(span.start, span.end).trim();
    if (!head) {
      pending.current.delete(key);
      return;
    }
    try {
      const saved = await markStudyText({ ...source, language, region, head, start: span.start, end: span.end });
      if (current !== generation.current) return;
      onChange((previous) => (previous.some((item) => item.id === saved.id) ? previous : [...previous, { ...span, id: saved.id }]));
      const elsewhere = marked.some((item) => text.slice(item.start, item.end).toLowerCase() === head.toLowerCase());
      window.clearTimeout(timer.current);
      const shortHead = head.length > 18 ? `${head.slice(0, 18)}…` : head;
      setToast({
        text: elsewhere ? `「${shortHead}」已在个人复习中 · 已补充本题出处` : `已将「${shortHead}」加入个人复习`,
        undo: saved.id,
      });
      timer.current = window.setTimeout(() => setToast(null), 3200);
    } catch {
      if (current === generation.current) setToast({ text: '这处词句未能标记，请刷新后重试。' });
    } finally {
      if (current === generation.current) pending.current.delete(key);
    }
  }

  async function undo(id: string) {
    if (pending.current.has(id)) return;
    pending.current.add(id);
    const current = generation.current;
    try {
      await withdrawStudyMark(id);
      if (current !== generation.current) return;
      onChange((previous) => previous.filter((item) => item.id !== id));
      setToast((previous) => (previous?.undo === id ? null : previous));
    } catch {
      if (current === generation.current) setToast({ text: '未能撤销，请重试。' });
    } finally {
      if (current === generation.current) pending.current.delete(id);
    }
  }

  // 点击已有荧光笔或已标句，弹出菜单以改色、擦除或撤销标句。
  function onMarkClick(event: MouseEvent<HTMLDivElement>) {
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) return;
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>('mark[data-span]') : null;
    if (!target) return;
    const rawSpan = target.dataset.span;
    if (!rawSpan) return;
    const [sRaw, eRaw] = rawSpan.split(':');
    const a = Number(sRaw);
    const b = Number(eRaw);
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return;
    const coverHl = highlights.find((h) => h.start <= a && h.end >= b);
    const coverMk = marked.find((m) => m.start <= a && m.end >= b);
    const start = coverHl?.start ?? coverMk?.start ?? a;
    const end = coverHl?.end ?? coverMk?.end ?? b;
    const rect = target.getBoundingClientRect();
    setMenu({
      start,
      end,
      x: clampMenuX(rect.left + rect.width / 2),
      y: Math.max(12, rect.top - 48),
      ...(coverHl ? { activeColor: coverHl.color } : {}),
      ...(coverMk?.id ? { existingMarkId: coverMk.id } : {}),
    });
  }

  const canErase = menu ? hasHighlightOverlap(highlights, menu.start, menu.end) : false;

  return (
    <div className="mark-layer" ref={ref} onClick={onMarkClick}>
      <div data-mark-text>{children}</div>
      {menu && (
        <div
          className="mark-selection-menu"
          role="toolbar"
          aria-label="划选标注菜单"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(event) => event.preventDefault()}
        >
          <span className="mark-hl-dots" role="group" aria-label="荧光笔颜色">
            {HIGHLIGHT_COLORS.map(({ color, label }) => (
              <button
                key={color}
                type="button"
                className={`mark-hl-dot${menu.activeColor === color ? ' is-active' : ''}`}
                data-hl-dot={color}
                aria-label={label}
                title={label}
                onClick={() => applyColor(color)}
              />
            ))}
          </span>
          {canErase && (
            <button type="button" className="mark-menu-action" onClick={eraseColor} title="擦除荧光笔">
              擦除
            </button>
          )}
          <span className="mark-menu-sep" aria-hidden="true" />
          <button
            type="button"
            className="mark-menu-action is-primary"
            onClick={() => void markSelected()}
            title={menu.existingMarkId ? `撤销${markActionLabel}` : `${markActionLabel}并加入个人复习`}
          >
            {menu.existingMarkId ? `取消${markActionLabel}` : `${markActionLabel}入复习`}
          </button>
        </div>
      )}
      {toast && (
        <div className="mark-toast" role="status">
          {toast.text}
          {toast.undo && (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                void undo(toast.undo!);
              }}
            >
              撤销
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function makeSourceKey(source: StudyMarkSource): string {
  return source.kind === 'material'
    ? `material:${source.materialId}:${source.materialRev}`
    : `question:${source.paperId}:${source.paperRev}:${source.questionId}:${source.attemptId ?? ''}`;
}
