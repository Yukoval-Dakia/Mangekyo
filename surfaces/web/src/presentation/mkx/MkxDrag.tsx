import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { sanitizeStreamingSvgPath } from '@mangekyo/presentation-runtime/mkx';
import { binding, caption } from './capture.ts';
import { transformPlane, type MathPlane } from './axes.tsx';
import { sampleSvgPath } from './drawing.ts';
import { brush, format, numbers, numeric, raw, shown, text, type NodeProps, type Values } from './bindings.ts';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
type Point = Pick<Box, 'x' | 'y'>;
const HANDLE_RADIUS = 8;
type Projection = (delta: number) => number;

// Freeze the other variables and the grab offset for this gesture. Direct SVG bindings stay absolute.
function axisProjection(
  node: NodeProps['node'], vars: Values, key: string, vertical: boolean,
  min: number, max: number, value: number, span: number,
): Projection | undefined {
  const relative = (delta: number) => value + delta * (max - min) / span;
  const coordinates = vertical ? ['cy', 'y', 'y1', 'y2'] : ['cx', 'x', 'x1', 'x2'];
  const sample = { ...vars };
  for (const child of node.children) {
    if (child.kind !== 'element' || !shown(child, vars)) continue;
    for (const name of coordinates) {
      const attr = child.attrs[name];
      if (attr === undefined) continue;
      if (raw(attr).trim() === key) return undefined;
      const at = (n: number) => {
        sample[key] = n;
        return numeric(attr, sample, NaN);
      };
      const from = at(min);
      const to = at(max);
      const start = at(value);
      if (!Number.isFinite(to - from) || !Number.isFinite(start) || from === to) continue;
      return delta => {
        const goal = start + delta;
        const fraction = (goal - from) / (to - from);
        if (fraction <= 0) return min;
        if (fraction >= 1) return max;
        // Affine coordinates invert exactly, including reversed axes. Refine monotone curves by bisection.
        let guess = min + fraction * (max - min);
        let low = min;
        let high = max;
        for (let i = 0; i < 24; i++) {
          const position = at(guess);
          if (!Number.isFinite(position)) return relative(delta);
          if (Math.abs(position - goal) < 1e-8) break;
          if ((position < goal) === (from < to)) low = guess;
          else high = guess;
          guess = (low + high) / 2;
        }
        return guess;
      };
    }
  }
  return relative;
}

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

export function dragRange({ node, scene }: NodeProps, box: Box) {
  const { vars, sliderRanges } = scene;
  const { attrs: a } = node;
  const bounds = numbers(a.bounds, vars);
  const target = binding({ node, scene });
  const isPoint = target && !['x', 'y'].includes(raw(a.axis)) && a.mode !== 'angle';
  const [first = '', second = isPoint ? '' : undefined] = dragBindings(node, vars);
  const axis = raw(a.axis) || (second || isPoint ? 'xy' : 'x');
  const angle = a.mode === 'angle';
  const path = a.mode === 'onPath';
  const xy = target ? !!isPoint : !angle && (axis === 'xy' || path) && !!second;
  const vertical = axis === 'y' && !angle && !path;
  const min = bounds[0] ?? (angle ? -180 : path ? 0 : vertical ? box.y : box.x);
  const max = bounds[1] ?? (angle ? 180 : path ? 1 : vertical ? box.y + box.height : box.x + box.width);
  function intersect(key: string | undefined, lo: number, hi: number): [number, number] {
    const limits = key && sliderRanges.get(key);
    return limits ? [Math.max(lo, limits[0]), Math.min(hi, limits[1])] : [lo, hi];
  }
  // Slider limits constrain writes, never the projection of a path or a scaled SVG handle.
  const x = xy ? intersect(first, bounds[0] ?? box.x, bounds[2] ?? box.x + box.width) : intersect(first, min, max);
  const y = intersect(second, bounds[1] ?? box.y, bounds[3] ?? box.y + box.height);
  const empty = x[0] > x[1] || (xy && y[0] > y[1]);
  const range = { bounds, domain: { min, max }, min: x[0], max: x[1], x, y, empty };
  return { target, first, second, axis, angle, path, xy, vertical, range };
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

function anchorCoord(child: NodeProps['node'] | undefined, vertical: boolean, vars: Values, key?: string) {
  if (!child) return undefined;
  const [center, origin, start, end] = vertical ? ['cy', 'y', 'y1', 'y2'] : ['cx', 'x', 'x1', 'x2'];
  const direct = child.attrs[center] ?? child.attrs[origin];
  if (direct !== undefined) return numeric(direct, vars, 0);
  const a1 = child.attrs[start];
  const a2 = child.attrs[end];
  if (a1 === undefined && a2 === undefined) return undefined;
  if (a1 === undefined) return numeric(a2, vars, 0);
  if (a2 === undefined) return numeric(a1, vars, 0);
  const v1 = numeric(a1, vars, 0);
  const v2 = numeric(a2, vars, 0);
  if (key) {
    const uses = (attr: typeof a1) => raw(attr).split(/[^A-Za-z0-9_]+/).includes(key);
    const m1 = uses(a1);
    const m2 = uses(a2);
    if (m1 !== m2) return m1 ? v1 : v2;
  }
  return (v1 + v2) / 2;
}

function dragReadout(point: Point, view: Box, label: string) {
  const width = Math.min(view.width, 16 + Array.from(label).reduce((n, c) => n + (c.charCodeAt(0) > 255 ? 13 : 8), 0));
  const height = 24;
  const left = clamp(point.x - width / 2, view.x, view.x + view.width - width);
  const above = point.y - height - 16;
  const top = above >= view.y ? above : Math.min(point.y + 16, view.y + view.height - height);
  return <g className="mkx-drag-readout" pointerEvents="none" stroke="none" transform={`translate(${left} ${top})`}>
    <rect width={width} height={height} rx={8} fill="var(--inverse-surface)" />
    <text x={width / 2} y={height / 2} dominantBaseline="central" textAnchor="middle" fill="var(--inverse-on-surface)">
      {label}
    </text>
  </g>;
}

export function dragCustomPlacement(
  { node, scene }: NodeProps, box: Box, plane?: MathPlane, pathPoint?: Point,
) {
  const { attrs: a } = node;
  const { vars } = scene;
  const drag = dragRange({ node, scene }, box);
  const { target, first, second, angle, path, xy, vertical, range } = drag;
  const { bounds, domain: { min, max } } = range;
  const cx = numeric(a.cx, vars, box.x + box.width / 2);
  const cy = numeric(a.cy, vars, box.y + box.height / 2);
  const firstChild = node.children.find(n => n.kind === 'element');
  const custom = Boolean(firstChild);
  const boundState = Boolean(first && first in vars) || Boolean(second && second in vars);
  const baseX = a.x !== undefined ? numeric(a.x, vars, 0) : anchorCoord(firstChild, false, vars, vertical ? undefined : first) ?? 0;
  const baseY = a.y !== undefined ? numeric(a.y, vars, 0)
    : anchorCoord(firstChild, true, vars, xy ? second : vertical ? first : undefined) ?? 0;
  const hasScalar = Boolean(target?.value) && Number.isFinite(Number(target?.value));
  const value = hasScalar ? Number(target!.value) :
    typeof target?.data.x === 'number' ? target.data.x : vars[first] ?? (target ? (angle ? 0 : vertical ? baseY : baseX) : 0);
  const span = vertical ? box.height : box.width;
  const start = vertical ? box.y : box.x;
  const bounded = !angle && !path && !xy && (bounds.length === 2 || !!plane) && max > min && first in vars;
  // A default knob cannot travel even one diameter in a tiny domain. Give it a visible, inset track.
  const inset = HANDLE_RADIUS * 2;
  const scaled = !plane && bounded && !custom && !target && span > inset && (max - min < inset || max < start || min > start + span);
  const scale = (v: number) => scaled ? start + HANDLE_RADIUS + clamp((v - min) / (max - min), 0, 1) * (span - inset) : v;
  const coordinate = scale(value);
  const x = vertical ? numeric(a.x, vars, custom ? baseX : cx) : coordinate;
  const savedY = typeof target?.data.y === 'number' ? target.data.y : vars[second!] ?? (target ? baseY : 0);
  const y = xy ? savedY : vertical ? coordinate : numeric(a.y, vars, custom ? baseY : cy);
  const followCustom = Boolean(target && custom && !boundState);
  let point = { x, y };
  if (custom && !target) point = { x: baseX, y: baseY };
  else if (angle) {
    const radius = Math.min(box.width, box.height) / 3;
    const radians = value * Math.PI / 180;
    point = { x: cx + radius * Math.cos(radians), y: cy + radius * Math.sin(radians) };
  } else if (path && !xy) point = pathPoint ?? { x: cx, y: cy };
  else if (bounded && firstChild && target) {
    const { cx: fx, cy: fy, x: ex, y: ey } = firstChild.attrs;
    if (fx ?? ex) point.x = baseX;
    if (fy ?? ey) point.y = baseY;
  }
  // SVG path samples are already in viewBox units. Other handles live in the mathematical domain.
  const onTrack = path && !xy && pathPoint && (!custom || followCustom);
  if (plane && !onTrack) point = plane.map(point.x, point.y);
  const origin = plane ? plane.map(baseX, baseY) : { x: baseX, y: baseY };
  const dx = point.x - origin.x;
  const dy = point.y - origin.y;
  const rotated = Boolean(followCustom && angle && plane && value);
  const childPlane = rotated ? transformPlane(plane!, `rotate(${value} ${cx} ${cy})`) : plane;
  const shift = followCustom && !rotated
    ? angle ? (value ? `rotate(${value} ${cx} ${cy})` : undefined) : (dx || dy ? `translate(${dx} ${dy})` : undefined)
    : undefined;
  return {
    ...drag, cx, cy, firstChild, custom, value, span, inset,
    bounded, scaled, scale, x, y, followCustom, point, childPlane, shift,
  };
}

export function MkxDrag({ node, scene, box: view, render, plane, initialPosition }: NodeProps & {
  box: Box; render: (plane?: MathPlane) => ReactNode; plane?: MathPlane | undefined; initialPosition?: Point | undefined;
}) {
  const { attrs: a } = node;
  const { vars } = scene;
  const group = useRef<SVGGElement>(null);
  const [dragging, setDragging] = useState(false);
  const [pixelBox, setBox] = useState(view);
  const box = plane?.domain ?? pixelBox;
  useLayoutEffect(() => {
    if ((plane && !dragging) || !group.current) return;
    const next = localBox(group.current, view);
    setBox(old => old.x === next.x && old.y === next.y && old.width === next.width && old.height === next.height ? old : next);
  }, [view.x, view.y, view.width, view.height, vars, plane, dragging]);
  const pointer = useRef<{ id: number; capture: Element; project?: Projection } | null>(null);
  const [snapped, setSnapped] = useState(false);
  const handleStyle = raw(a.handle);
  const readout = a.readout === undefined ? !!handleStyle : raw(a.readout) === 'true';
  const stops = numbers(a.snap, vars);
  const pathName = raw(a.path);
  const inline = a.mode === 'onPath' ? sanitizeStreamingSvgPath(pathName) : '';
  const events = brush(node, scene);
  const [position, setPosition] = useState<Point>();
  const placed = dragCustomPlacement({ node, scene }, box, plane, position ?? initialPosition);
  const {
    target, first, second, angle, path, xy, vertical, range: { min, max, x: xRange, y: yRange, domain, empty },
    cx, cy, firstChild, custom, value, span, inset, bounded, scaled, scale, x, y, followCustom, point, childPlane, shift,
  } = placed;
  const locked = empty || (target?.disabled ?? scene.capture?.readOnly);
  useLayoutEffect(() => {
    const { min, max } = domain;
    if (!group.current || !path || (custom && !followCustom) || xy || max <= min) return;
    const at = track(group.current, pathName);
    const next = at?.(clamp((value - min) / (max - min), 0, 1));
    setPosition(old => old?.x === next?.x && old?.y === next?.y ? old : next);
    // Each new document prefix or state snapshot can move a referenced path without changing its id.
  }, [path, pathName, value, domain.min, domain.max, custom, followCustom, xy, scene.vars]);

  function rail() {
    if (handleStyle !== 'rail' || angle || path || xy || empty) return null;
    const at = (v: number) => {
      const sample = { ...vars, [first]: v };
      const anchored = bounded ? anchorCoord(firstChild, vertical, sample, first) : undefined;
      const pos = anchored ?? scale(v);
      const mx = vertical ? x : pos;
      const my = vertical ? pos : y;
      return plane ? plane.map(mx, my) : { x: mx, y: my };
    };
    const from = at(min);
    const to = at(max);
    return <line className="mkx-drag-rail" x1={from.x} y1={from.y} x2={to.x} y2={to.y} pointerEvents="none" />;
  }

  function label() {
    const digits = clamp(numeric(a.precision, vars), 0, 10);
    const number = (n: number) => a.precision === undefined ? format(n) : n.toFixed(digits);
    const quantity = xy ? `(${number(value)}, ${number(y)})` : number(value);
    const unit = text(a.unit, vars);
    return unit ? `${quantity} ${unit}` : quantity;
  }

  function handle() {
    if (custom && !target && !handleStyle && !readout) return render(plane);
    const body = custom ? render(childPlane) : null;
    const color = events['data-sym-tone'] ? 'currentColor' : 'var(--primary)';
    const center = { cx: point.x, cy: point.y };
    return <>
      {rail()}
      {(target || handleStyle) && !locked && <circle className="mkx-drag-hit" {...center} r={1} fill="transparent" stroke="transparent"
        vectorEffect="non-scaling-stroke" strokeWidth={46} pointerEvents="all" />}
      {handleStyle && <circle className="mkx-drag-halo" {...center} r={14} fill={color} stroke="none" pointerEvents="none" />}
      {handleStyle === 'ring'
        ? <circle className="mkx-drag-core" {...center} r={HANDLE_RADIUS} fill="var(--surface-container-lowest)"
            stroke={color} strokeWidth={2.5} pointerEvents="none" />
        : (!custom || handleStyle) && <circle className="mkx-drag-core" {...center} r={HANDLE_RADIUS}
            fill={color} stroke="var(--surface-container-lowest)" pointerEvents={handleStyle ? 'none' : undefined} />}
      {custom && (shift ? <g transform={shift}>{body}</g> : body)}
      {dragging && readout && !locked && dragReadout(point, pixelBox, label())}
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
    const { min, max } = domain;
    const at = track(el, pathName);
    if (!at || (!xy && max <= min)) return;
    const pixel = plane ? plane.map(point.x, point.y) : point;
    const progress = step && !xy ? (value - min) / (max - min) : nearest(pixel, at);
    const t = clamp(progress + step / 100, 0, 1);
    if (xy) pair(plane ? plane.inverse(at(t)) : at(t), magnet);
    else scalar(min + t * (max - min), magnet);
  }

  function pointerPoint(e: PointerEvent<SVGGElement>) {
    const pixel = localPoint(e, view);
    return pixel && plane ? plane.inverse(pixel) : pixel;
  }

  function move(e: PointerEvent<SVGGElement>) {
    if (locked || pointer.current?.id !== e.pointerId) return;
    const p = pointerPoint(e);
    if (!p) return;
    if (angle) {
      let degrees = Math.atan2(p.y - cy, p.x - cx) * 180 / Math.PI;
      if (domain.min >= 0 && degrees < 0) degrees += 360;
      scalar(degrees, true);
    } else if (path) along(e.currentTarget, p);
    else if (xy) pair(p, true);
    else {
      const position = vertical ? p.y : p.x;
      scalar(pointer.current.project?.(position) ?? position, true);
    }
  }

  function reset() {
    if (target || locked) return;
    const initial = scene.initialVars[first];
    if (initial === undefined) return;
    const patch = { [first]: scene.sliderRanges.has(first) ? clamp(initial, min, max) : initial };
    if (xy && second && scene.initialVars[second] !== undefined) {
      const start = scene.initialVars[second];
      patch[second] = scene.sliderRanges.has(second) ? clamp(start, ...yRange) : start;
    }
    setSnapped(false);
    scene.update(patch);
  }

  function keyboard(e: KeyboardEvent<SVGGElement>) {
    if (locked) return;
    if (!target && e.key === 'Enter' && scene.initialVars[first] !== undefined) {
      e.preventDefault();
      return reset();
    }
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
    const yDelta = plane ? -dy : dy;
    if (path) along(e.currentTarget, { x: value, y }, delta);
    else if (xy) pair({
      x: x + dx * (plane ? Math.min(1, box.width / 100) : 1),
      y: y + yDelta * (plane ? Math.min(1, box.height / 100) : 1),
    }, false);
    else scalar(value + (vertical ? yDelta || dx : delta) * Math.min(1, (max - min) / 100), false);
  }

  function begin(e: PointerEvent<SVGGElement>) {
    if (locked || pointer.current !== null || e.button !== 0) return;
    scene.cancelTransition();
    // Capturing on the parent would synthesize pointerleave on a symbol-bearing child and retarget its click.
    const symbol = (e.target as Element).closest('[data-sym]');
    const capture = symbol && e.currentTarget.contains(symbol) ? symbol : e.currentTarget;
    pointer.current = { id: e.pointerId, capture };
    setDragging(true);
    capture.setPointerCapture?.(e.pointerId);
    const key = capture.getAttribute('data-sym');
    if (key) scene.setActiveSym(key);
    if (bounded && (custom || scaled)) {
      const project = axisProjection(node, vars, first, vertical, domain.min, domain.max, value, scaled ? span - inset : span);
      const p = pointerPoint(e);
      if (project && p) {
        const origin = vertical ? p.y : p.x;
        pointer.current.project = position => project(position - origin);
        if (target) scalar(value, false);
        return;
      }
    }
    move(e);
  }

  function finish(e: PointerEvent<SVGGElement>) {
    if (pointer.current?.id !== e.pointerId) return;
    const { capture } = pointer.current;
    pointer.current = null;
    setDragging(false);
    if (capture.hasPointerCapture?.(e.pointerId)) capture.releasePointerCapture(e.pointerId);
  }

  return (
    <g ref={group} {...events} role="slider" tabIndex={locked ? -1 : 0} aria-disabled={locked}
      className="mkx-Drag" data-snapped={snapped || undefined} data-dragging={dragging || undefined} data-handle={handleStyle || undefined}
      aria-label={target?.label || caption(node, vars) || '拖动调节'}
      aria-valuenow={value} aria-valuemin={empty ? undefined : min} aria-valuemax={empty ? undefined : max}
      aria-valuetext={readout ? label() : xy ? `${format(value)}, ${format(y)}` : format(value)}
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      onDoubleClick={reset} onPointerDown={begin}
      onPointerMove={move} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish} onKeyDown={keyboard}>
      {inline && <path data-track="" d={inline} stroke="none" fill="none" />}
      {handle()}
    </g>
  );
}
