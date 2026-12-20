import { useRef, useState, type ReactNode, type PointerEvent } from 'react';
import type { MkxElement, MkxNode } from '@mangekyo/contracts/presentation';
import { mathPlane, transformPlane, type MathPlane } from './axes.tsx';
import {
  content, format, numbers, numeric, raw, shown, text, type NodeProps, type Values,
} from './bindings.ts';
import { binding, caption } from './capture.ts';
import {
  applyMatrix, circuit, family, ID_MATRIX, labels, mulMatrix, parseSvgTransform,
  readDrawing, terminals, type Matrix, type Point, type Tool,
} from './drawing.ts';
import { navigate } from './MkxCapture.tsx';
import { localPoint, type Box } from './MkxDrag.tsx';

type DrawProps = NodeProps & {
  layers: MkxElement[];
  box: Box;
  marker: string;
  render: (hit: ReactNode, ink: ReactNode) => ReactNode;
};

export function MkxDrawLayer(props: DrawProps) {
  const [index, select] = useState(0);
  const { layers, scene, marker } = props;
  if (layers.length === 1) return <div className="mkx-node"><Editor {...props} active={layers[0]!} visible /></div>;
  const current = layers[index] ? index : 0;
  return <div className="mkx-node">
    <div className="mkx-layer-tabs" role="tablist" aria-label="作图层" onKeyDown={event => navigate(event, true)}>
      {layers.map((node, i) => (
        <button key={i} type="button" role="tab" id={`${marker}-tab-${i}`} aria-controls={`${marker}-layer-${i}`}
          aria-selected={current === i} tabIndex={current === i ? 0 : -1} onClick={() => select(i)}>
          {i + 1} · {binding({ node, scene })?.label}
        </button>
      ))}
    </div>
    {layers.map((layer, i) => (
      <div key={raw(layer.attrs.bindSlot) + ':' + raw(layer.attrs.bindPath)}
        role="tabpanel" id={`${marker}-layer-${i}`} aria-labelledby={`${marker}-tab-${i}`}
        hidden={current !== i} className={current === i ? 'mkx-node' : undefined}>
        <Editor {...props} active={layer} visible={current === i} />
      </div>
    ))}
  </div>;
}

type ReferencePoint = { point: Point; label: string };

function transformSpec(node: MkxElement, vars: Values) {
  const a = node.attrs;
  const direct = text(a.transform, vars);
  if (/^(?:(?:translate|rotate|scale|matrix|skew[XY])\([\d.,+\-eE\s]+\)\s*)+$/.test(direct)) return direct;
  return (['translate', 'rotate', 'scale'] as const).map(key => {
    const values = numbers(a[key], vars);
    return values.length ? `${key}(${values.join(' ')})` : '';
  }).join(' ').trim() || undefined;
}

function isVisibleShape(node: MkxElement, vars: Values) {
  if (!shown(node, vars)) return false;
  return node.attrs.opacity === undefined || numeric(node.attrs.opacity, vars) > 0;
}

// Extract only visible, in-bounds public <Point> primitives and explicit
// <Label at="id"> bindings. Never infer bindings by proximity or expose hidden geometry.
export function stageReferencePoints(stage: MkxElement, vars: Values, box: Box): ReferencePoint[] {
  if (!isVisibleShape(stage, vars)) return [];
  const explicitLabels = new Map<string, string>();
  function collectLabels(children: readonly MkxNode[]) {
    for (const child of children) {
      if (child.kind !== 'element' || !isVisibleShape(child, vars)) continue;
      if (child.tag === 'Drag' || child.tag === 'Repeat' || child.tag === 'DrawLayer') continue;
      if (child.tag === 'Label') {
        const at = typeof child.attrs.at === 'string' ? child.attrs.at.trim() : '';
        if (at && !at.startsWith('[')) {
          const targetId = at.replace(/^#/, '');
          const value = (child.attrs.text ? text(child.attrs.text, vars) : content(child.children, vars)).trim();
          if (targetId && value && !explicitLabels.has(targetId)) explicitLabels.set(targetId, value);
        }
        continue;
      }
      if (child.tag === 'Group') {
        collectLabels(child.children);
        continue;
      }
      if (child.tag === 'Axes') {
        const axesPlane = mathPlane(child, vars, box);
        if (!axesPlane) continue;
        collectLabels(child.children);
      }
    }
  }
  collectLabels(stage.children);

  const found: ReferencePoint[] = [];
  const byCoord = new Map<string, number>();
  function collectPoints(children: readonly MkxNode[], ctm: Matrix = ID_MATRIX, plane?: MathPlane) {
    for (const child of children) {
      if (found.length >= 16) return;
      if (child.kind !== 'element' || !isVisibleShape(child, vars)) continue;
      if (child.tag === 'Drag' || child.tag === 'Repeat' || child.tag === 'DrawLayer') continue;
      if (child.tag === 'Group') {
        const spec = transformSpec(child, vars);
        const mapped = plane && transformPlane(plane, spec);
        const nextCtm = plane ? ctm : mulMatrix(ctm, parseSvgTransform(spec));
        collectPoints(child.children, nextCtm, mapped);
        continue;
      }
      if (child.tag === 'Axes') {
        const axesPlane = mathPlane(child, vars, box);
        if (!axesPlane) continue;
        collectPoints(child.children, ctm, axesPlane);
        continue;
      }
      if (child.tag !== 'Point') continue;
      const r = child.attrs.r === undefined ? 3 : numeric(child.attrs.r, vars, 0);
      if (!(r > 0)) continue;
      const fill = raw(child.attrs.fill).trim();
      const stroke = raw(child.attrs.stroke).trim();
      if (fill === 'none' && (!stroke || stroke === 'none')) continue;
      if (child.attrs.x === undefined || child.attrs.y === undefined) continue;
      const mx = numeric(child.attrs.x, vars, NaN);
      const my = numeric(child.attrs.y, vars, NaN);
      if (!Number.isFinite(mx) || !Number.isFinite(my)) continue;
      const mapped = plane ? plane.map(mx, my) : { x: mx, y: my };
      const pt = applyMatrix(ctm, mapped);
      if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      if (pt.x < box.x || pt.x > box.x + box.width || pt.y < box.y || pt.y > box.y + box.height) continue;
      const id = raw(child.attrs.id).trim();
      const label = caption(child, vars) || (id ? explicitLabels.get(id) ?? '' : '');
      const key = `${format(pt.x)},${format(pt.y)}`;
      const existing = byCoord.get(key);
      if (existing !== undefined) {
        if (!found[existing]!.label && label) found[existing] = { point: [pt.x, pt.y], label };
        continue;
      }
      byCoord.set(key, found.length);
      found.push({ point: [pt.x, pt.y], label });
    }
  }
  collectPoints(stage.children);
  return found;
}

function CoordinateGuide({ box }: { box: Box }) {
  const origin = `(${format(box.x)}, ${format(box.y)})`;
  const xEnd = format(box.x + box.width);
  const yEnd = format(box.y + box.height);
  return <small>{`画布左上角为 ${origin}，x 向右增至 ${xEnd}，y 向下增至 ${yEnd}。`}</small>;
}

function Editor({
  node, scene, active, box, marker, render, visible,
}: DrawProps & { active: MkxElement; visible: boolean }) {
  const [selected, choose] = useState<Tool>();
  const [pending, setPending] = useState<Point[]>([]);
  const [coords, setCoords] = useState<[string, string]>(() => [format(box.x), format(box.y)]);
  const [error, setError] = useState('');
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  // 切层只卸载画布，保留每层未闭合的顶点和当前工具。
  if (!visible) return null;
  const target = binding({ node: active, scene })!;
  const { data, disabled } = target;
  const tools = (raw(active.attrs.tools) || 'point').split(/[,|\s]+/) as Tool[];
  const maximum = Math.min(128, Number(raw(active.attrs.maxItems) || 128));
  const grid = Number(raw(active.attrs.snapGrid) || 0);
  const ports = terminals({ node, scene });
  const { edges, points } = readDrawing(data, ports);
  const tool = selected ?? tools.find(t => family(t) === data.kind) ?? tools[0]!;
  const kind = family(tool);
  const count = points.length + edges.length;
  const full = disabled || count >= maximum;
  const wire = tool === 'wire';
  const polygon = tool === 'polygon';
  const pin = wire && ports.length > 0;
  const refs = pin ? [] : stageReferencePoints(node, scene.vars, box);
  function snap(value: number, start: number, size: number) {
    const end = start + size;
    const clamped = Math.max(start, Math.min(end, value));
    if (!grid || grid <= 0) return clamped;
    const low = Math.ceil(start / grid);
    const high = Math.floor(end / grid);
    if (low > high) return clamped;
    return Math.max(low, Math.min(high, Math.round(value / grid))) * grid;
  }
  function save(lines: typeof edges) {
    if (lines.length > maximum) return;
    if (wire) {
      const payload = circuit(lines, ports);
      if (!payload) return setError('节点或连线过多，请减少后重试。');
      target.structured(payload);
    } else if (tool === 'vector') {
      target.structured({ kind, vectors: lines.map(({ from, to }) => ({ from, to })) });
    } else target.structured({ kind, segments: lines });
    setPending([]);
    setError('');
  }
  function add(point: Point) {
    if (full) return;
    const [x, y] = point;
    const distance = (p: Point) => Math.hypot(p[0] - x, p[1] - y);
    const next: Point = pin ? ports.reduce((a, b) => distance(a.point) < distance(b.point) ? a : b).point
      : [snap(x, box.x, box.width), snap(y, box.y, box.height)];
    setCoords([format(next[0]), format(next[1])]);
    setError('');
    if (tool === 'point') return target.structured({ kind, points: [...points, next] });
    if (pending.some(p => String(p) === String(next))) return setError('请选择不同的端点。');
    if (polygon && pending.length + count >= maximum) return setError('线段已达上限，请闭合或撤销。');
    if (!pending.length || polygon) return setPending([...pending, next]);
    save([...edges, { from: pending[0]!, to: next, style: tool === 'dashed' ? 'dashed' : 'solid' }]);
  }
  function submitCoords() {
    if (!coords[0].trim() || !coords[1].trim()) return setError('请输入有效的 x 和 y 坐标。');
    const x = Number(coords[0]);
    const y = Number(coords[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return setError('请输入有效的 x 和 y 坐标。');
    add([x, y]);
  }
  function close() {
    if (pending.length < 3) return;
    const lines = pending.map((from, i) => ({
      from, to: pending[(i + 1) % pending.length]!, style: 'solid' as const,
    }));
    save([...edges, ...lines]);
  }
  function remove(all: boolean) {
    setError('');
    if (!all && pending.length) return setPending(pending.slice(0, -1));
    setPending([]);
    if (tool === 'point') target.structured({ kind, points: all ? [] : points.slice(0, -1) });
    else save(all ? [] : edges.slice(0, -1));
  }
  function pointer(event: PointerEvent<SVGGElement>) {
    if (full || event.button !== 0) return;
    const local = localPoint(event, box);
    if (!local || drag.current) return;
    if (!pending.length && tool !== 'point' && !polygon) {
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    add([local.x, local.y]);
  }
  function release(event: PointerEvent<SVGGElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    drag.current = null;
    if (Math.hypot(start.x - event.clientX, start.y - event.clientY) < 4) return;
    const local = localPoint(event, box);
    if (local) add([local.x, local.y]);
  }
  const hit = !full && <g onPointerDown={pointer} onPointerUp={release} className="mkx-draw-hit" pointerEvents="all"
    onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}>
    <rect {...box} stroke="none" fill="transparent" />
  </g>;
  const ink = <g stroke="var(--primary)" strokeWidth={2} pointerEvents="none">
    {edges.map(({ from, to, style }, i) => <line key={i} x1={from[0]} y1={from[1]} x2={to[0]} y2={to[1]}
      strokeDasharray={style === 'dashed' ? '5 4' : undefined}
      markerEnd={tool === 'vector' ? 'url(#' + marker + ')' : undefined} />)}
    {pending.length > 1 && <polyline points={pending.join(' ')} strokeDasharray="3 2" />}
    {[...points, ...pending].map(([x, y], i) => <circle key={i} cx={x} cy={y} r={3} fill="var(--primary)" />)}
  </g>;
  const refAction = tool === 'point' ? '添加点' : polygon ? '添加顶点' : pending.length ? '选作终点' : '选作起点';
  const addLabel = tool === 'point' ? '添加点' : polygon ? '添加顶点' : pending.length ? '添加终点' : '添加起点';
  return <>
    {!scene.simple && render(hit, ink)}
    <fieldset className="mkx-node mkx-draw" disabled={disabled}>
      <legend>{target.label} · 已记录 {count} / {maximum}</legend>
      <div className="mkx-choices" role="group" aria-label="作图工具" onKeyDown={navigate}>
        {tools.map(t => <button key={t} type="button" aria-pressed={tool === t}
          disabled={disabled || (count > 0 && family(t) !== kind)}
          onClick={() => {
            choose(t);
            setPending([]);
            setError('');
          }}>{labels[t]}</button>)}
      </div>
      {!pin && scene.capture && <CoordinateGuide box={box} />}
      <small>{grid ? '吸附间距 ' + grid + '。' : ''}逐点添加，切换作答类型前请先清空。</small>
      {!pin && refs.length > 0 && <div className="mkx-choices" role="group" aria-label="已知参照点"
        onKeyDown={navigate}>
        {refs.map(({ point: pt, label }, i) => {
          const [px, py] = [format(pt[0]), format(pt[1])];
          const name = label || `参照点 ${i + 1}`;
          return <button key={`${i}:${px}:${py}`} type="button" disabled={full}
            aria-label={`${refAction} ${name} (${px}, ${py})`} onClick={() => add(pt)}>
            {name} ({px}, {py})
          </button>;
        })}
      </div>}
      {pin ? <div className="mkx-choices" onKeyDown={navigate}>{ports.map(({ point, pin, label }, i) =>
        <button key={String(pin)} type="button" disabled={full} onClick={() => add(point)}>
          {label && label + ' · '}端子 {i + 1}
        </button>)}</div> :
        <div className="mkx-coordinates">
          {(['x', 'y'] as const).map((axis, i) => <label key={axis}>{axis}
            <input type="number" aria-label={axis + ' 坐标'} step={grid || 1} value={coords[i]} disabled={full}
              min={i ? box.y : box.x} max={i ? box.y + box.height : box.x + box.width}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  submitCoords();
                }
              }}
              onChange={e => setCoords(i ? [coords[0], e.target.value] : [e.target.value, coords[1]])} />
          </label>)}
          <button type="button" disabled={full} onClick={submitCoords}>{addLabel}</button>
        </div>}
      <div className="mkx-choices">
        {polygon && <button type="button" disabled={disabled || pending.length < 3} onClick={close}>闭合多边形</button>}
        <button type="button" disabled={disabled || (!count && !pending.length)} onClick={() => remove(false)}>
          撤销上一步
        </button>
        <button type="button" disabled={disabled || (!count && !pending.length)} onClick={() => remove(true)}>
          清空
        </button>
      </div>
      <small role="status">{error || (pending.length ? '已选 ' + pending.join('、') : '')}</small>
      {!!count && <details open={scene.simple}><summary>已记录的坐标</summary>
        {points.map((p, i) => <div key={i}>{String(p)}</div>)}
        {edges.map(({ from, to }, i) => <div key={i}>{String(from)} → {String(to)}</div>)}
      </details>}
    </fieldset>
  </>;
}
