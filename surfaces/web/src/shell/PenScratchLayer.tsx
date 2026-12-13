import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Icon } from '../icons';
import { clearPendingScratchAsk, notifyPenScratchState, OPEN_PEN_SCRATCH_EVENT, openDeskLens, type ScratchAskBounds, type ScratchAskContext, type ScratchAskPayload } from './desk-lens-events';
import './pen-scratch.css';
const PEN_SCRATCH_ROUTE_RE = /^\/(?:papers\/|classroom\/|materials(?:[/?#]|$)|textbooks(?:[/?#]|$))/;
const PAPER_ROUTE_RE = /^\/papers\/([0-9A-HJKMNP-TV-Z]{26})/;
const INK_COLORS: readonly { id: InkColor; label: string }[] = [{ id: 'black', label: '黑笔' }, { id: 'red', label: '红笔' }];
const INK_HEX: Record<InkColor, string> = { black: '#1b1f1c', red: '#c6382b' };
let scratchAskSeq = 0;
export type InkColor = 'black' | 'red';
export type InkPoint = { readonly x: number; readonly y: number; readonly p: number };
export type LassoPoint = { readonly x: number; readonly y: number };
export type InkStroke = { readonly id: number; readonly color: InkColor; readonly points: readonly InkPoint[] };
export type ScratchSnapshot = { readonly imageDataUrl: string; readonly mimeType: 'image/png' | 'image/svg+xml'; readonly bounds: ScratchAskBounds; readonly cropMode: 'lasso' | 'ink'; readonly strokeCount: number };
export const isPenScratchRoute = (route: string): boolean => PEN_SCRATCH_ROUTE_RE.test(route);
/** Only stylus/Apple Pencil pointer events auto-activate the scratch overlay; touch & mouse are never hijacked. */
export const shouldActivatePenScratch = (event: { readonly pointerType?: string | undefined }): boolean => event.pointerType === 'pen';

export function strokePathD(points: readonly InkPoint[]): string {
  const first = points[0];
  if (!first) return '';
  if (points.length === 1) return `M ${first.x.toFixed(1)} ${first.y.toFixed(1)} l 0.1 0.1`;
  const mid = points.slice(1).map((curr, idx) => {
    const prev = points[idx]!;
    return ` Q ${prev.x.toFixed(1)} ${prev.y.toFixed(1)} ${((prev.x + curr.x) / 2).toFixed(1)} ${((prev.y + curr.y) / 2).toFixed(1)}`;
  }).join('');
  const last = points[points.length - 1]!;
  return `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}${mid} L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
}
export function pointInPolygon(pt: LassoPoint, polygon: readonly LassoPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i]!, b = polygon[j]!;
    if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < ((b.x - a.x) * (pt.y - a.y)) / ((b.y - a.y) || 1e-9) + a.x) inside = !inside;
  }
  return inside;
}
function padBounds(points: readonly LassoPoint[], pad: number): ScratchAskBounds {
  const b = points.reduce((a, p) => ({ x0: Math.min(a.x0, p.x), y0: Math.min(a.y0, p.y), x1: Math.max(a.x1, p.x), y1: Math.max(a.y1, p.y) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
  const x = Math.max(0, Math.floor(b.x0 - pad)), y = Math.max(0, Math.floor(b.y0 - pad));
  return { x, y, width: Math.max(48, Math.ceil(b.x1 + pad) - x), height: Math.max(48, Math.ceil(b.y1 + pad) - y) };
}
export function computeInkBounds(
  strokes: readonly InkStroke[], lasso?: readonly LassoPoint[] | null, padding = 16,
): { readonly bounds: ScratchAskBounds; readonly strokes: readonly InkStroke[]; readonly cropMode: 'lasso' | 'ink' } | null {
  const nonEmpty = strokes.filter(s => s.points.length > 0);
  if (!nonEmpty.length) return null;
  if (lasso && lasso.length >= 3) {
    const matched = nonEmpty.filter(s => s.points.some(pt => pointInPolygon(pt, lasso)));
    if (matched.length > 0) return { bounds: padBounds(lasso, 8), strokes: matched, cropMode: 'lasso' };
  }
  return { bounds: padBounds(nonEmpty.flatMap(s => s.points), padding), strokes: nonEmpty, cropMode: 'ink' };
}
export function renderScratchSvg(strokes: readonly InkStroke[], bounds: ScratchAskBounds): string {
  const s = Math.min(1.5, 720 / Math.max(bounds.width, bounds.height, 1));
  const w = Math.max(48, Math.round(bounds.width * s)), h = Math.max(48, Math.round(bounds.height * s));
  const paths = strokes.map(st =>
    `<path d="${strokePathD(st.points)}" fill="none" stroke="${INK_HEX[st.color]}" stroke-width="${st.color === 'red' ? 2.4 : 2.2}" stroke-linecap="round" stroke-linejoin="round"/>`,
  ).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}" width="${w}" height="${h}">`
    + `<rect x="${bounds.x}" y="${bounds.y}" width="${bounds.width}" height="${bounds.height}" fill="#fafaf7"/>${paths}</svg>`;
}
export function exportScratchSnapshot(strokes: readonly InkStroke[], lasso?: readonly LassoPoint[] | null): ScratchSnapshot | null {
  const region = computeInkBounds(strokes, lasso);
  if (!region) return null;
  const svg = renderScratchSvg(region.strokes, region.bounds);
  const b64 = btoa(Array.from(new TextEncoder().encode(svg), b => String.fromCharCode(b)).join(''));
  return { imageDataUrl: `data:image/svg+xml;base64,${b64}`, mimeType: 'image/svg+xml', bounds: region.bounds, cropMode: region.cropMode, strokeCount: region.strokes.length };
}
export function captureScratchPageContext(route: string, doc?: Pick<Document, 'querySelector'> | null): ScratchAskContext {
  const root = doc ?? (typeof document !== 'undefined' ? document : null);
  const paperId = PAPER_ROUTE_RE.exec(route)?.[1], qEl = root?.querySelector('[data-wbv2-question-id]');
  const questionId = qEl?.getAttribute('data-wbv2-question-id')?.trim() || undefined;
  const clsEl = root?.querySelector('.classroom-handout-item[data-focused="true"]');
  const blockId = clsEl?.id?.replace(/^handout-block-/, '').trim()
    || root?.querySelector('article[data-block-id]:focus-within, [data-block-id]')?.getAttribute('data-block-id')?.trim() || undefined;
  const title = qEl?.getAttribute('aria-label')?.split('，')[0]?.trim() || clsEl?.querySelector('h3')?.textContent?.trim()
    || root?.querySelector('#main-content h1, #main-content h2')?.textContent?.trim()
    || (paperId ? '当前题目' : route.startsWith('/classroom') ? '课堂讲义' : route.startsWith('/textbooks') ? '活教材' : '当前材料');
  return { route, title, ...(questionId ? { questionId } : {}), ...(paperId ? { paperId } : {}), ...(blockId ? { blockId } : {}) };
}
export const buildScratchUserBubble = (context: ScratchAskContext, cropMode: 'lasso' | 'ink'): string =>
  `看看我在「${context.title}」${cropMode === 'lasso' ? '圈出的这一处草稿' : '写的这段草稿'}，下一步可以怎么想？`;

export interface PenScratchLayerProps {
  route: string; open?: boolean | undefined; initialOpen?: boolean | undefined;
  initialStrokes?: readonly InkStroke[] | undefined; initialLasso?: readonly LassoPoint[] | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
}
type DrawState = {
  manualDraw: boolean; tool: 'pen' | 'lasso'; color: InkColor; strokes: readonly InkStroke[];
  activeStroke: InkStroke | null; lasso: readonly LassoPoint[] | null; activeLasso: readonly LassoPoint[] | null;
};

export function PenScratchLayer({ route, open: controlledOpen, initialOpen = false, initialStrokes, initialLasso, onOpenChange }: PenScratchLayerProps) {
  const eligible = isPenScratchRoute(route);
  const [internalOpen, setInternalOpen] = useState(initialOpen);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const [draw, setDraw] = useState<DrawState>(() => ({
    manualDraw: initialOpen, tool: 'pen', color: 'black', strokes: initialStrokes ?? [],
    activeStroke: null, lasso: initialLasso ?? null, activeLasso: null,
  }));
  const patchDraw = useCallback((p: Partial<DrawState>) => setDraw(prev => ({ ...prev, ...p })), []);
  const ptr = useRef({ nextId: (initialStrokes?.length ?? 0) + 1, id: null as number | null, penAuto: false, draw });
  ptr.current.draw = draw;
  const setOpen = useCallback((next: boolean) => { setInternalOpen(next); onOpenChange?.(next); }, [onOpenChange]);
  const beginStroke = useCallback((pointerId: number, x: number, y: number, p: number) => {
    ptr.current.id = pointerId;
    if (ptr.current.draw.tool === 'lasso') {
      const pts: LassoPoint[] = [{ x, y }];
      ptr.current.draw = { ...ptr.current.draw, activeLasso: pts };
      return patchDraw({ activeLasso: pts });
    }
    const stroke: InkStroke = { id: ptr.current.nextId++, color: ptr.current.draw.color, points: [{ x, y, p: p || 0.5 }] };
    ptr.current.draw = { ...ptr.current.draw, activeStroke: stroke };
    patchDraw({ activeStroke: stroke });
  }, [patchDraw]);
  const clearInk = useCallback(() => {
    ptr.current.id = null;
    patchDraw({ tool: 'pen', strokes: [], activeStroke: null, lasso: null, activeLasso: null });
    clearPendingScratchAsk();
  }, [patchDraw]);
  useEffect(() => {
    if (open && !ptr.current.penAuto) patchDraw({ manualDraw: true });
    if (!open) ptr.current.penAuto = false;
  }, [open, patchDraw]);
  const writing = Boolean(draw.activeStroke);
  useEffect(() => {
    notifyPenScratchState(eligible && open, eligible && open && writing);
  }, [eligible, open, writing]);
  useEffect(() => () => { notifyPenScratchState(false); }, []);
  const routePath = route.split(/[?#]/)[0] ?? route, prevRouteRef = useRef(routePath);
  useEffect(() => {
    if (prevRouteRef.current === routePath) return;
    prevRouteRef.current = routePath;
    clearInk();
    if (open) setOpen(false);
  }, [routePath, clearInk, open, setOpen]);
  useEffect(() => () => clearPendingScratchAsk(), []);
  useEffect(() => {
    if (!eligible) return;
    const onPenDown = (e: PointerEvent) => {
      if (!shouldActivatePenScratch(e) || (e.target instanceof Element && e.target.closest('.pen-scratch-toolbar'))) return;
      e.preventDefault();
      ptr.current.penAuto = true;
      patchDraw({ manualDraw: false });
      setOpen(true);
      beginStroke(e.pointerId, e.clientX, e.clientY, e.pressure);
    };
    const onMove = (e: PointerEvent) => {
      if (ptr.current.id !== e.pointerId) return;
      const cur = ptr.current.draw;
      if (cur.activeLasso) return patchDraw({ activeLasso: [...cur.activeLasso, { x: e.clientX, y: e.clientY }] });
      if (cur.activeStroke) patchDraw({ activeStroke: { ...cur.activeStroke, points: [...cur.activeStroke.points, { x: e.clientX, y: e.clientY, p: e.pressure || 0.5 }] } });
    };
    const onEnd = (e: PointerEvent) => {
      if (ptr.current.id !== e.pointerId) return;
      ptr.current.id = null;
      const cur = ptr.current.draw;
      if (cur.activeLasso) return patchDraw({ activeLasso: null, lasso: cur.activeLasso.length >= 3 ? cur.activeLasso : null, tool: 'pen' });
      const done = cur.activeStroke;
      setDraw(prev => ({ ...prev, activeStroke: null, strokes: done?.points.length ? [...prev.strokes, done] : prev.strokes }));
    };
    const onToggle = (ev: Event) => {
      const d = (ev as CustomEvent<{ open?: boolean }>).detail?.open;
      const next = typeof d === 'boolean' ? d : !open;
      if (next) patchDraw({ manualDraw: true });
      setOpen(next);
    };
    const onKey = (e: KeyboardEvent) => {
      if (!open || e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    const entries: readonly (readonly [string, EventListener, boolean?])[] = [
      ['pointerdown', onPenDown as EventListener, true], ['pointermove', onMove as EventListener], ['pointerup', onEnd as EventListener],
      ['pointercancel', onEnd as EventListener], ['keydown', onKey as EventListener, true], ...(controlledOpen === undefined ? [[OPEN_PEN_SCRATCH_EVENT, onToggle] as const] : []),
    ];
    for (const [ev, fn, cap] of entries) window.addEventListener(ev, fn, cap);
    return () => { for (const [ev, fn, cap] of entries) window.removeEventListener(ev, fn, cap); };
  }, [eligible, open, controlledOpen, setOpen, beginStroke, patchDraw]);

  const handleCanvasPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (shouldActivatePenScratch(e) || !draw.manualDraw || e.button !== 0) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    beginStroke(e.pointerId, e.clientX, e.clientY, e.pressure);
  };
  const askHere = () => {
    const snap = exportScratchSnapshot(draw.strokes, draw.lasso);
    if (!snap) return;
    const { x, y, width, height } = snap.bounds;
    const article = document.elementsFromPoint?.(x + width / 2, y + height / 2)
      .map(node => node.closest<HTMLElement>('article[data-block-id]')).find(Boolean);
    const page = article?.closest<HTMLElement>('[data-reading-source][data-textbook-epoch]')?.dataset;
    const blockId = article?.dataset.blockId;
    const context: ScratchAskContext = {
      ...captureScratchPageContext(route),
      ...(page?.readingSource && page.textbookEpoch && page.pageRev && blockId && {
        blockId, textbookAsk: {
          kind: 'ink_ask', pageId: page.readingSource, rev: Number(page.pageRev), accessEpoch: page.textbookEpoch, blockId,
        },
      }),
    };
    openDeskLens('companion', {
      scratchAsk: { id: `scratch-${Date.now().toString(36)}-${++scratchAskSeq}`, ...snap, context, userBubble: buildScratchUserBubble(context, snap.cropMode), persisted: false },
    });
    setOpen(false);
  };
  if (!eligible || !open) return null;
  const renderedStrokes = draw.activeStroke ? [...draw.strokes, draw.activeStroke] : draw.strokes;
  const shownLasso = draw.activeLasso ?? draw.lasso, hasInk = draw.strokes.length > 0;
  return (
    <div className="pen-scratch-layer" role="region" aria-label="手写草稿层" data-pen-scratch="open">
      <svg className="pen-scratch-canvas" aria-label="草稿画布"
        data-manual-draw={draw.manualDraw || draw.tool === 'lasso' ? 'true' : undefined} onPointerDown={handleCanvasPointerDown}>
        {renderedStrokes.map(s => (
          <path key={s.id} d={strokePathD(s.points)} className={`pen-stroke pen-stroke--${s.color}`} fill="none" strokeWidth={s.color === 'red' ? 2.4 : 2.2} strokeLinecap="round" strokeLinejoin="round" />
        ))}
        {shownLasso && shownLasso.length >= 2 && <polygon className="pen-lasso-shape" points={shownLasso.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')} />}
      </svg>
      <div className="pen-scratch-toolbar" role="toolbar" aria-label="草稿笔工具栏">
        {INK_COLORS.map(ink => (
          <button key={ink.id} type="button" className={`pen-tool-btn pen-tool-btn--${ink.id}`} aria-pressed={draw.tool === 'pen' && draw.color === ink.id} onClick={() => patchDraw({ tool: 'pen', color: ink.id })}>
            <i className={`pen-swatch pen-swatch--${ink.id}`} aria-hidden="true" /><span>{ink.label}</span>
          </button>
        ))}
        {hasInk && (
          <button type="button" className="pen-tool-btn" aria-pressed={draw.tool === 'lasso'}
            onClick={() => patchDraw({ tool: draw.tool === 'lasso' ? 'pen' : 'lasso', manualDraw: true })}>{draw.lasso ? '重圈局部' : '套索局部'}</button>
        )}
        <button type="button" className="pen-tool-btn" disabled={!hasInk} onClick={() => (draw.strokes.length <= 1 ? clearInk() : patchDraw({ strokes: draw.strokes.slice(0, -1) }))}>撤销</button>
        <button type="button" className="pen-tool-btn" disabled={!hasInk} onClick={clearInk}>清空</button>
        {hasInk && <button type="button" className="pen-tool-btn pen-tool-btn--ask" data-pen-ask="true" onClick={askHere}>问这一处</button>}
        <button type="button" className="pen-tool-btn pen-tool-btn--close" aria-label="关闭草稿层" onClick={() => setOpen(false)}><Icon name="close" /></button>
      </div>
    </div>
  );
}
