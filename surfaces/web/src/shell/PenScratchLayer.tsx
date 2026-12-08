import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Icon } from '../icons';
import { notifyPenScratchState, OPEN_PEN_SCRATCH_EVENT } from './desk-lens-events';

const PEN_SCRATCH_ROUTE_RE = /^\/(?:papers\/|classroom\/|materials(?:[/?#]|$)|textbooks(?:[/?#]|$))/;
const INK_COLORS: readonly { id: InkColor; label: string }[] = [{ id: 'black', label: '黑笔' }, { id: 'red', label: '红笔' }];

export type InkColor = 'black' | 'red';
export type InkPoint = { readonly x: number; readonly y: number; readonly p: number };
export type InkStroke = { readonly id: number; readonly color: InkColor; readonly points: readonly InkPoint[] };

export const isPenScratchRoute = (route: string): boolean => PEN_SCRATCH_ROUTE_RE.test(route);
/** Only stylus/Apple Pencil pointer events auto-activate the scratch overlay; touch & mouse are never hijacked. */
export const shouldActivatePenScratch = (event: { readonly pointerType?: string | undefined }): boolean => event.pointerType === 'pen';

export function strokePathD(points: readonly InkPoint[]): string {
  const first = points[0];
  if (!first) return '';
  if (points.length === 1) return `M ${first.x.toFixed(1)} ${first.y.toFixed(1)} l 0.1 0.1`;
  let d = `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    d += ` Q ${prev.x.toFixed(1)} ${prev.y.toFixed(1)} ${((prev.x + curr.x) / 2).toFixed(1)} ${((prev.y + curr.y) / 2).toFixed(1)}`;
  }
  const last = points[points.length - 1]!;
  return `${d} L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
}

export interface PenScratchLayerProps {
  route: string; open?: boolean | undefined; initialOpen?: boolean | undefined; onOpenChange?: ((open: boolean) => void) | undefined;
}

export function PenScratchLayer({ route, open: controlledOpen, initialOpen = false, onOpenChange }: PenScratchLayerProps) {
  const eligible = isPenScratchRoute(route);
  const [internalOpen, setInternalOpen] = useState(initialOpen);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const [manualDraw, setManualDraw] = useState(initialOpen);
  const [color, setColor] = useState<InkColor>('black');
  const [strokes, setStrokes] = useState<readonly InkStroke[]>([]);
  const [activeStroke, setActiveStroke] = useState<InkStroke | null>(null);
  const ref = useRef({ nextId: 1, pointerId: null as number | null, active: null as InkStroke | null, penAuto: false, color });
  ref.current.color = color;
  ref.current.active = activeStroke;

  const setOpen = useCallback((next: boolean) => {
    setInternalOpen(next);
    onOpenChange?.(next);
  }, [onOpenChange]);

  const beginStroke = useCallback((pointerId: number, x: number, y: number, p: number) => {
    ref.current.pointerId = pointerId;
    const stroke: InkStroke = { id: ref.current.nextId++, color: ref.current.color, points: [{ x, y, p: p || 0.5 }] };
    ref.current.active = stroke;
    setActiveStroke(stroke);
  }, []);

  useEffect(() => {
    if (open && !ref.current.penAuto) setManualDraw(true);
    if (!open) ref.current.penAuto = false;
    notifyPenScratchState(eligible && open);
  }, [eligible, open]);

  const routePath = route.split(/[?#]/)[0] ?? route;
  useEffect(() => {
    setStrokes([]);
    setActiveStroke(null);
    ref.current.pointerId = null;
    if (open) setOpen(false);
  }, [routePath]);

  useEffect(() => {
    if (!eligible) return;
    const onGlobalPenDown = (e: PointerEvent) => {
      if (!shouldActivatePenScratch(e) || (e.target instanceof Element && e.target.closest('.pen-scratch-toolbar'))) return;
      e.preventDefault();
      ref.current.penAuto = true;
      setManualDraw(false);
      setOpen(true);
      beginStroke(e.pointerId, e.clientX, e.clientY, e.pressure);
    };
    const onGlobalMove = (e: PointerEvent) => {
      if (ref.current.pointerId !== e.pointerId || !ref.current.active) return;
      const pt: InkPoint = { x: e.clientX, y: e.clientY, p: e.pressure || 0.5 };
      const updated: InkStroke = { ...ref.current.active, points: [...ref.current.active.points, pt] };
      ref.current.active = updated;
      setActiveStroke(updated);
    };
    const finishStroke = (e: PointerEvent) => {
      if (ref.current.pointerId !== e.pointerId) return;
      ref.current.pointerId = null;
      const finished = ref.current.active;
      ref.current.active = null;
      setActiveStroke(null);
      if (finished?.points.length) setStrokes(prev => [...prev, finished]);
    };
    const onToggle = (ev: Event) => {
      const detail = (ev as CustomEvent<{ open?: boolean }>).detail;
      const next = typeof detail?.open === 'boolean' ? detail.open : !open;
      if (next) setManualDraw(true);
      setOpen(next);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!open || e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    const entries: readonly (readonly [string, EventListener, boolean?])[] = [
      ['pointerdown', onGlobalPenDown as EventListener, true], ['pointermove', onGlobalMove as EventListener],
      ['pointerup', finishStroke as EventListener], ['pointercancel', finishStroke as EventListener],
      ['keydown', onKeyDown as EventListener, true],
      ...(controlledOpen === undefined ? [[OPEN_PEN_SCRATCH_EVENT, onToggle] as const] : []),
    ];
    for (const [ev, fn, cap] of entries) window.addEventListener(ev, fn, cap);
    return () => {
      for (const [ev, fn, cap] of entries) window.removeEventListener(ev, fn, cap);
    };
  }, [eligible, open, controlledOpen, setOpen, beginStroke]);

  const handleCanvasPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (shouldActivatePenScratch(e) || !manualDraw || e.button !== 0) return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    beginStroke(e.pointerId, e.clientX, e.clientY, e.pressure);
  };

  if (!eligible || !open) return null;
  const renderedStrokes = activeStroke ? [...strokes, activeStroke] : strokes;

  return (
    <div className="pen-scratch-layer" role="region" aria-label="手写草稿层" data-pen-scratch="open">
      <svg className="pen-scratch-canvas" aria-label="草稿画布" data-manual-draw={manualDraw ? 'true' : undefined}
        onPointerDown={handleCanvasPointerDown}>
        {renderedStrokes.map(s => (
          <path key={s.id} d={strokePathD(s.points)} className={`pen-stroke pen-stroke--${s.color}`}
            fill="none" strokeWidth={s.color === 'red' ? 2.4 : 2.2} strokeLinecap="round" strokeLinejoin="round" />
        ))}
      </svg>
      <div className="pen-scratch-toolbar" role="toolbar" aria-label="草稿笔工具栏">
        {INK_COLORS.map(ink => (
          <button key={ink.id} type="button" className={`pen-tool-btn pen-tool-btn--${ink.id}`}
            aria-pressed={color === ink.id} onClick={() => setColor(ink.id)}>
            <i className={`pen-swatch pen-swatch--${ink.id}`} aria-hidden="true" /><span>{ink.label}</span>
          </button>
        ))}
        <button type="button" className="pen-tool-btn" disabled={!strokes.length}
          onClick={() => setStrokes(p => p.slice(0, -1))}>撤销</button>
        <button type="button" className="pen-tool-btn" disabled={!strokes.length} onClick={() => setStrokes([])}>清空</button>
        <button type="button" className="pen-tool-btn pen-tool-btn--close" aria-label="关闭草稿层" onClick={() => setOpen(false)}>
          <Icon name="close" />
        </button>
      </div>
    </div>
  );
}
