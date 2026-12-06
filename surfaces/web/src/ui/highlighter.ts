export type HighlightColor = 'yellow' | 'green' | 'blue' | 'pink';

export type HighlightSpan = {
  readonly start: number;
  readonly end: number;
  readonly color: HighlightColor;
};

export const HIGHLIGHT_COLORS: readonly {
  readonly color: HighlightColor;
  readonly label: string;
}[] = [
  { color: 'yellow', label: '黄色荧光笔' },
  { color: 'green', label: '绿色荧光笔' },
  { color: 'blue', label: '蓝色荧光笔' },
  { color: 'pink', label: '粉色荧光笔' },
];

export function loadHighlightSpans(storageKey: string): HighlightSpan[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is HighlightSpan =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as HighlightSpan).start === 'number' &&
        typeof (item as HighlightSpan).end === 'number' &&
        (item as HighlightSpan).end > (item as HighlightSpan).start &&
        HIGHLIGHT_COLORS.some((c) => c.color === (item as HighlightSpan).color),
    );
  } catch {
    return [];
  }
}

export function saveHighlightSpans(storageKey: string, spans: readonly HighlightSpan[]): void {
  if (typeof window === 'undefined') return;
  try {
    if (spans.length === 0) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, JSON.stringify(spans));
  } catch {
    // 隐私模式或配额不足时静默降级为仅本次会话内存态。
  }
}

/** 写入或替换区间荧光笔，自动切分重叠旧区间并合并相邻同色区间。 */
export function applyHighlightSpan(
  existing: readonly HighlightSpan[],
  next: HighlightSpan,
): HighlightSpan[] {
  if (next.end <= next.start) return [...existing];
  const split = eraseHighlightRange(existing, next.start, next.end);
  split.push(next);
  split.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: HighlightSpan[] = [];
  for (const span of split) {
    const prev = merged[merged.length - 1];
    if (prev && prev.color === span.color && prev.end >= span.start) {
      merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, span.end), color: prev.color };
    } else {
      merged.push(span);
    }
  }
  return merged;
}

/** 擦除与 [start, end) 重叠的所有荧光笔区间。 */
export function eraseHighlightRange(
  existing: readonly HighlightSpan[],
  start: number,
  end: number,
): HighlightSpan[] {
  if (end <= start) return [...existing];
  const result: HighlightSpan[] = [];
  for (const span of existing) {
    if (span.end <= start || span.start >= end) {
      result.push(span);
    } else {
      if (span.start < start) result.push({ start: span.start, end: start, color: span.color });
      if (span.end > end) result.push({ start: end, end: span.end, color: span.color });
    }
  }
  return result;
}

export function hasHighlightOverlap(
  existing: readonly HighlightSpan[],
  start: number,
  end: number,
): boolean {
  return existing.some((span) => span.start < end && span.end > start);
}

/** 在给定容器内将 [start, end) 对应的文本节点切分为原子范围并套入 <mark>，安全跳过跨元素边界异常。 */
export function wrapTextRangeInContainer(
  root: HTMLElement,
  start: number,
  end: number,
  attrs: { readonly hl?: HighlightColor; readonly mk?: string; readonly spanKey?: string },
): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const slices: Array<{ node: Text; from: number; to: number }> = [];
  let node: Node | null;
  let offset = 0;
  while ((node = walker.nextNode())) {
    const len = node.textContent?.length ?? 0;
    const nodeEnd = offset + len;
    if (len > 0 && nodeEnd > start && offset < end && node instanceof Text) {
      const parentEl = node.parentElement;
      if (!parentEl?.closest('.katex-mathml')) {
        slices.push({
          node,
          from: Math.max(0, start - offset),
          to: Math.min(len, end - offset),
        });
      }
    }
    offset = nodeEnd;
    if (offset >= end) break;
  }
  for (let i = slices.length - 1; i >= 0; i--) {
    const slice = slices[i]!;
    if (slice.to <= slice.from) continue;
    try {
      const range = document.createRange();
      range.setStart(slice.node, slice.from);
      range.setEnd(slice.node, slice.to);
      const mark = document.createElement('mark');
      if (attrs.hl) mark.setAttribute('data-hl', attrs.hl);
      if (attrs.mk !== undefined) mark.setAttribute('data-mk', attrs.mk);
      if (attrs.spanKey) mark.setAttribute('data-span', attrs.spanKey);
      range.surroundContents(mark);
    } catch {
      // 跨复杂节点边界时安全跳过，不破坏正文 DOM。
    }
  }
}

export function unwrapContainerMarks(root: HTMLElement, selector = 'mark[data-mk], mark[data-hl]'): void {
  const marks = [...root.querySelectorAll(selector)];
  for (const el of marks) {
    const parent = el.parentNode;
    if (!parent) continue;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    parent.removeChild(el);
    parent.normalize();
  }
}

export function resolveSelectionOffsets(
  root: HTMLElement,
  range: Range,
  sourceText?: string,
): { start: number; end: number; selected: string } | null {
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const raw = range.toString();
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  let offset = 0;
  let domStart = -1;
  let domEnd = -1;
  while ((node = walker.nextNode())) {
    const len = node.textContent?.length ?? 0;
    if (node === range.startContainer) domStart = offset + range.startOffset;
    if (node === range.endContainer) {
      domEnd = offset + range.endOffset;
      break;
    }
    offset += len;
  }
  if (domStart < 0 || domEnd <= domStart) return null;

  const leadSpaces = raw.length - raw.trimStart().length;
  const trailSpaces = raw.length - raw.trimEnd().length;
  const adjStart = domStart + leadSpaces;
  const adjEnd = domEnd - trailSpaces;
  if (adjEnd <= adjStart) return null;

  if (!sourceText || sourceText.slice(adjStart, adjEnd) === trimmed) {
    return { start: adjStart, end: adjEnd, selected: trimmed };
  }

  // KaTeX 等富文本渲染时 DOM 文本偏移可能与原文不同，回退到最接近的原文匹配。
  let best = -1;
  let bestDist = Infinity;
  let cursor = sourceText.indexOf(trimmed);
  while (cursor !== -1) {
    const dist = Math.abs(cursor - adjStart);
    if (dist < bestDist) {
      bestDist = dist;
      best = cursor;
    }
    cursor = sourceText.indexOf(trimmed, cursor + 1);
  }
  if (best >= 0) return { start: best, end: best + trimmed.length, selected: trimmed };
  return { start: adjStart, end: adjEnd, selected: trimmed };
}
