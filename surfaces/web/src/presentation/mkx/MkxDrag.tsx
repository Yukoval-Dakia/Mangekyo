import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { sanitizeStreamingSvgPath } from '@mangekyo/presentation-runtime/mkx';
import { binding } from './capture.ts';
import { sampleSvgPath } from './drawing.ts';
import { brush, format, numbers, numeric, raw, text, type NodeProps, type Values } from './bindings.ts';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
type Point = Pick<Box, 'x' | 'y'>;

function inverseScreen(el: SVGGElement) {
  const m = el.getScreenCTM?.();
  return m && m.a * m.d !== m.b * m.c ? m.inverse() : undefined;
}

function localBox(el: SVGGElement, view: Box): Box {
  const stage = el.ownerSVGElement?.getScreenCTM?.();
  const matrix = stage && inverseScreen(el)?.multiply(stage);
  if (!matrix) return view;
  // Project the centre and half-extents of the viewBox onto the handle's local axes.
  const { a, b, c, d, e, f } = matrix;
  const x = view.x + view.width / 2;
  const y = view.y + view.height / 2;
  const width = Math.abs(a * view.width) + Math.abs(c * view.height);
  const height = Math.abs(b * view.width) + Math.abs(d * view.height);
  return { x: a * x + c * y + e - width / 2, y: b * x + d * y + f - height / 2, width, height };
}

export function localPoint(e: PointerEvent<SVGGElement>, box: Box): Point | undefined {
  const svg = e.currentTarget.ownerSVGElement;
  if (!svg) return;
  // Include ancestor transforms, preserveAspectRatio letterboxing, scroll and browser zoom.
  const matrix = inverseScreen(e.currentTarget);
  if (matrix) {
    return {
      x: matrix.a * e.clientX + matrix.c * e.clientY + matrix.e,
      y: matrix.b * e.clientX + matrix.d * e.clientY + matrix.f,
    };
  }
  const rect = svg.getBoundingClientRect();
  const scale = Math.min(rect.width / box.width, rect.height / box.height);
  if (!scale) return;
  return {
    x: box.x + box.width / 2 + (e.clientX - rect.left - rect.width / 2) / scale,
    y: box.y + box.height / 2 + (e.clientY - rect.top - rect.height / 2) / scale,
  };
}

function track(el: SVGGElement, path: string) {
  const paths = el.ownerSVGElement?.querySelectorAll<SVGPathElement>('path[data-path]') ?? [];
  const geometry = Array.from(paths).find(p => p.getAttribute('data-path') === path.replace(/^#/, '')) ??
    el.querySelector<SVGPathElement>('path[data-track]');
  if (!geometry) return;
  const length = geometry.getTotalLength?.();
  const native = length && Number.isFinite(length) ? (t: number) => geometry.getPointAtLength(length * t) : undefined;
  const fallback = native ? undefined : sampleSvgPath(geometry.getAttribute('d') ?? '');
  if (!native && !fallback) return;
  const sample = native ?? ((t: number) => fallback!.at(t));
  // Sample and compare in the handle's local space, including transforms on sibling groups.
  const pathMatrix = geometry.getScreenCTM?.();
  const toDrag = pathMatrix && inverseScreen(el)?.multiply(pathMatrix);
  return (t: number) => {
    const point = sample(t);
    // Chrome can return a legacy SVGMatrix without DOMMatrix.transformPoint.
    if (!toDrag) return point;
    return {
      x: toDrag.a * point.x + toDrag.c * point.y + toDrag.e,
      y: toDrag.b * point.x + toDrag.d * point.y + toDrag.f,
    };
  };
}

function nearest(point: Point, at: (t: number) => Point) {
  let best = 0;
  let distance = Infinity;
  function sample(t: number) {
    if (t < 0 || t > 1) return;
    const p = at(t);
    const d = Math.hypot(p.x - point.x, p.y - point.y);
    if (d < distance) {
      best = t;
      distance = d;
    }
  }
  for (let i = 0; i <= 64; i++) sample(i / 64);
  for (let step = 1 / 128; step >= 1 / 65536; step /= 2) {
    const t = best;
    sample(t - step);
    sample(t + step);
  }
  return best;
}

export function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n));
}

export function dragRange(node: NodeProps['node'], vars: Values, box: Box) {
  const { attrs: a } = node;
  const bounds = numbers(a.bounds, vars);
  const angle = a.mode === 'angle';
  const path = a.mode === 'onPath';
  const axis = raw(a.axis);
  const vertical = axis === 'y' && !angle && !path;
  const min = bounds[0] ?? (angle ? -180 : path ? 0 : vertical ? box.y : box.x);
  const max = bounds[1] ?? (angle ? 180 : path ? 1 : vertical ? box.y + box.height : box.x + box.width);
  const x: [number, number] = [bounds[0] ?? box.x, bounds[2] ?? box.x + box.width];
  const y: [number, number] = [bounds[1] ?? box.y, bounds[3] ?? box.y + box.height];
  return { bounds, min, max, x, y };
}

function detent(n: number, stops: number[], radius: number) {
  let best: number | undefined;
  for (const stop of stops) {
    const d = Math.abs(n - stop);
    if (d <= radius) {
      radius = d;
      best = stop;
    }
  }
  return best;
}

export function dragBindings({ attrs, children }: NodeProps['node'], vars: Values) {
  const explicit = raw(attrs.bind ?? attrs.state ?? attrs.target);
  if (explicit) return explicit.split(/[\s,[\]"']+/).filter(Boolean);
  const child = children.find(n => n.kind === 'element');
  const x = raw(attrs.x ?? child?.attrs.cx ?? child?.attrs.x);
  const y = raw(attrs.y ?? child?.attrs.cy ?? child?.attrs.y);
  const keys = attrs.axis === 'y' ? [y] : attrs.axis === 'x' ? [x] : [x, y];
  return keys.filter(key => key in vars);
}

export function MkxDrag({ node, scene, box: view, children }: NodeProps & { box: Box; children: ReactNode }) {
  const { attrs: a } = node;
  const { vars } = scene;
  const group = useRef<SVGGElement>(null);
  const [box, setBox] = useState(view);
  useLayoutEffect(() => {
    if (!group.current) return;
    const next = localBox(group.current, view);
    setBox(old => old.x === next.x && old.y === next.y && old.width === next.width && old.height === next.height ? old : next);
  }, [view.x, view.y, view.width, view.height, vars]);
  const pointer = useRef<number | null>(null);
  const [snapped, setSnapped] = useState(false);
  const target = binding({ node, scene });
  const locked = target?.disabled ?? scene.capture?.readOnly;
  const point = target && !['x', 'y'].includes(raw(a.axis)) && a.mode !== 'angle';
  const [first = '', second = point ? '' : undefined] = dragBindings(node, vars);
  const axis = raw(a.axis) || (second || point ? 'xy' : 'x');
  const angle = a.mode === 'angle';
  const path = a.mode === 'onPath';
  const xy = target ? !!point : !angle && (axis === 'xy' || path) && !!second;
  const stops = numbers(a.snap, vars);
  const vertical = axis === 'y' && !angle && !path;
  const { min, max, x: xRange, y: yRange } = dragRange(node, vars, box);
  const cx = numeric(a.cx, vars, box.x + box.width / 2);
  const cy = numeric(a.cy, vars, box.y + box.height / 2);
  const firstChild = node.children.find(n => n.kind === 'element');
  const custom = Boolean(firstChild);
  const boundState = Boolean(first && first in vars) || Boolean(second && second in vars);
  const baseX = numeric(a.x ?? firstChild?.attrs.cx ?? firstChild?.attrs.x, vars, 0);
  const baseY = numeric(a.y ?? firstChild?.attrs.cy ?? firstChild?.attrs.y, vars, 0);
  const hasScalar = Boolean(target?.value) && Number.isFinite(Number(target?.value));
  const value = hasScalar ? Number(target!.value) :
    typeof target?.data.x === 'number' ? target.data.x : vars[first] ?? (target ? (angle ? 0 : vertical ? baseY : baseX) : 0);
  const x = vertical ? numeric(a.x, vars, custom ? baseX : cx) : value;
  const savedY = typeof target?.data.y === 'number' ? target.data.y : vars[second!] ?? (target ? baseY : 0);
  const y = xy ? savedY : vertical ? value : numeric(a.y, vars, custom ? baseY : cy);
  const pathName = raw(a.path);
  const inline = path ? sanitizeStreamingSvgPath(pathName) : '';
  const events = brush(node, scene);
  const [position, setPosition] = useState<Point>();
  const followCustom = Boolean(target && custom && !boundState);
  useLayoutEffect(() => {
    if (!group.current || !path || (custom && !followCustom) || xy || max <= min) return;
    const at = track(group.current, pathName);
    const next = at?.(clamp((value - min) / (max - min), 0, 1));
    setPosition(old => old?.x === next?.x && old?.y === next?.y ? old : next);
    // Each new document prefix or state snapshot can move a referenced path without changing its id.
  }, [path, pathName, value, min, max, custom, followCustom, xy, scene.vars]);

  function handle() {
    if (custom && !target) return children;
    let point = { x, y };
    if (angle) {
      const radius = Math.min(box.width, box.height) / 3;
      const radians = value * Math.PI / 180;
      point = { x: cx + radius * Math.cos(radians), y: cy + radius * Math.sin(radians) };
    } else if (path && !xy) point = position ?? { x: cx, y: cy };
    const dx = point.x - baseX;
    const dy = point.y - baseY;
    const shift = followCustom
      ? angle ? (value ? `rotate(${value} ${cx} ${cy})` : undefined) : (dx || dy ? `translate(${dx} ${dy})` : undefined)
      : undefined;
    return <>
      {target && !locked && <circle cx={point.x} cy={point.y} r={1} fill="transparent" stroke="transparent"
        vectorEffect="non-scaling-stroke" strokeWidth={46} pointerEvents="all" />}
      {custom ? (shift ? <g transform={shift}>{children}</g> : children) : <circle cx={point.x} cy={point.y} r={8}
        fill={events['data-sym-tone'] ? 'currentColor' : 'var(--primary)'} stroke="var(--surface-container-lowest)" />}
    </>;
  }

  function scalar(n: number, magnet: boolean) {
    const hit = magnet ? detent(n, stops, Math.min(8, (max - min) * 0.04)) : undefined;
    setSnapped(hit !== undefined);
    const value = clamp(hit ?? n, min, max);
    if (target) {
      target.change({ kind: 'numeric', value, unit: null });
      if (first && first in vars) scene.update({ [first]: value });
    } else scene.update({ [first]: value });
  }

  function pair(p: Point, magnet: boolean) {
    if (second === undefined) return;
    let selected = p;
    let radius = Math.min(box.width, box.height) * 0.04;
    if (magnet) {
      for (let i = 0; i + 1 < stops.length; i += 2) {
        const d = Math.hypot(p.x - stops[i]!, p.y - stops[i + 1]!);
        if (d <= radius) {
          selected = { x: stops[i]!, y: stops[i + 1]! };
          radius = d;
        }
      }
    }
    setSnapped(selected !== p);
    const x = clamp(selected.x, xRange[0], xRange[1]);
    const y = clamp(selected.y, yRange[0], yRange[1]);
    if (target) {
      target.structured({ kind: 'point', x, y });
      if (first && second && first in vars && second in vars) scene.update({ [first]: x, [second]: y });
    } else scene.update({ [first]: x, [second]: y });
  }

  function along(el: SVGGElement, point: Point, step = 0, magnet = !step) {
    const at = track(el, pathName);
    if (!at || (!xy && max <= min)) return;
    const progress = step && !xy ? (value - min) / (max - min) : nearest(point, at);
    const t = clamp(progress + step / 100, 0, 1);
    if (xy) pair(at(t), magnet);
    else scalar(min + t * (max - min), magnet);
  }

  function move(e: PointerEvent<SVGGElement>) {
    if (locked || pointer.current !== e.pointerId) return;
    const p = localPoint(e, view);
    if (!p) return;
    if (angle) {
      let degrees = Math.atan2(p.y - cy, p.x - cx) * 180 / Math.PI;
      if (min >= 0 && degrees < 0) degrees += 360;
      scalar(degrees, true);
    } else if (path) along(e.currentTarget, p);
    else if (xy) pair(p, true);
    else scalar(vertical ? p.y : p.x, true);
  }

  function keyboard(e: KeyboardEvent<SVGGElement>) {
    if (locked) return;
    if (target && (e.key === ' ' || e.key === 'Enter')) {
      e.preventDefault();
      if (path && xy) return along(e.currentTarget, { x, y }, 0, false);
      return xy ? pair({ x, y }, false) : scalar(value, false);
    }
    const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft');
    const dy = Number(e.key === 'ArrowDown') - Number(e.key === 'ArrowUp');
    if (!dx && !dy) return events.onKeyDown?.(e);
    e.preventDefault();
    const delta = dx - dy;
    if (path) along(e.currentTarget, { x: value, y }, delta);
    else if (xy) pair({ x: x + dx, y: y + dy }, false);
    else scalar(value + (vertical ? dy || dx : delta) * Math.min(1, (max - min) / 100), false);
  }

  function finish(e: PointerEvent<SVGGElement>) {
    if (pointer.current !== e.pointerId) return;
    pointer.current = null;
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }

  return (
    <g ref={group} {...events} role="slider" tabIndex={locked ? -1 : 0} aria-disabled={locked}
      className="mkx-Drag" data-snapped={snapped || undefined}
      aria-label={text(a.label ?? a.title, vars) || first || target?.label || '拖动调节'}
      aria-valuenow={value} aria-valuemin={min} aria-valuemax={xy ? xRange[1] : max}
      aria-valuetext={xy ? `${format(value)}, ${format(y)}` : format(value)}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      onPointerDown={e => {
        if (locked || pointer.current !== null || e.button !== 0) return;
        pointer.current = e.pointerId;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        if (a.sym) scene.setActiveSym(raw(a.sym));
        move(e);
      }}
      onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} onKeyDown={keyboard}>
      {inline && <path data-track="" d={inline} stroke="none" fill="none" />}
      {handle()}
    </g>
  );
}
