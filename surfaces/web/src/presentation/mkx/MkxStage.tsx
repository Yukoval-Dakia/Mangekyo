import { Fragment, useId, type ReactNode } from 'react';
import type { MkxAttribute, MkxElement, MkxNode } from '@mangekyo/contracts/presentation';
import { sanitizeStreamingSvgPath } from '@mangekyo/presentation-runtime/mkx';
import { brush, content, format, numbers, numeric, raw, shown, text, type NodeProps, type Scene, type Values } from './bindings.ts';
import { MathAxes, mathAxisGeometry, mathPlane, planeCanvasMatrix, transformPlane, type MathPlane } from './axes.tsx';
import { stageLayout, type Scope } from './stage-layout.ts';
import { MkxCurve, sampleCurve } from './curve.tsx';
import { applyMatrix, ID_MATRIX, invertMatrix, mulMatrix, parseSvgTransform, sampleSvgPath, type Matrix, type Point } from './drawing.ts';
import { MkxDrawLayer } from './MkxDrawLayer.tsx';
import { clamp, dragCustomPlacement, dragRange, MkxDrag, type Box } from './MkxDrag.tsx';

const tones: Record<string, string> = {
  primary: 'var(--primary)', accent: 'var(--on-info-container)', warn: 'var(--tertiary)',
  positive: 'var(--pulse)', negative: 'var(--error)', muted: 'var(--on-surface-variant)',
};

function paint(attr: MkxAttribute | undefined) {
  const role = raw(attr);
  if (Object.hasOwn(tones, role)) return tones[role];
  if (role.startsWith('#mk-')) return `url(${role})`;
  return role || undefined;
}

// A paint server or inherited outline alone does not guarantee a visible reference.
function solid(color: string | undefined) {
  return color === 'currentColor' || color?.startsWith('var(');
}

function ink(node: MkxElement, vars: Values, tinted: boolean) {
  const a = node.attrs;
  const label = node.tag === 'Label';
  const role = tinted ? 'currentColor' : paint(a.tone);
  const stroke = paint(a.stroke) ?? (label ? undefined : role);
  const fill = paint(a.fill) ?? (label ? role ?? 'var(--on-surface, currentColor)' : undefined);
  return {
    ...(stroke && { stroke }),
    ...(fill && { fill }),
    strokeWidth: a.strokeWidth ? Math.max(0, numeric(a.strokeWidth, vars)) : undefined,
    strokeDasharray: numbers(a.dash, vars).join(' ') || undefined,
    opacity: a.opacity ? numeric(a.opacity, vars) : undefined,
    markerStart: paint(a.markerStart),
    markerEnd: paint(a.markerEnd),
    clipPath: paint(a.clipPath),
  };
}

function arc({ attrs: a }: MkxElement, vars: Values, plane?: MathPlane) {
  const { x, y } = plane ? plane.map(numeric(a.cx, vars), numeric(a.cy, vars)) : { x: numeric(a.cx, vars), y: numeric(a.cy, vars) };
  const det = plane ? plane.matrix[0] * plane.matrix[3] - plane.matrix[1] * plane.matrix[2] : 1;
  const direction = plane ? (det < 0 ? 1 : -1) : 1;
  const radius = Math.max(0, numeric(a.r, vars));
  const start = numeric(a.startAngle ?? a.start, vars);
  const end = numeric(a.endAngle ?? a.end, vars);
  const sweep = direction * (end - start) >= 0 ? 1 : 0;
  function point(angle: number) {
    const rad = angle * Math.PI / 180;
    const [ca, sa] = [Math.cos(rad), Math.sin(rad)];
    if (!plane) return `${x + radius * ca} ${y + radius * sa}`;
    const [m0, m1, m2, m3] = plane.matrix;
    const vx = plane.sx(m0 * ca + m2 * sa) - plane.sx(0);
    const vy = plane.sy(m1 * ca + m3 * sa) - plane.sy(0);
    const len = Math.hypot(vx, vy);
    return len ? `${x + radius * vx / len} ${y + radius * vy / len}` : `${x} ${y}`;
  }
  const span = Math.abs(end - start);
  const command = `A${radius} ${radius} 0`;
  if (span >= 360) return `M${point(start)}${command} 0 ${sweep} ${point(start + 180)}${command} 0 ${sweep} ${point(start)}`;
  return `M${point(start)}${command} ${span > 180 ? 1 : 0} ${sweep} ${point(end)}`;
}

function transform(node: MkxElement, vars: Values) {
  const a = node.attrs;
  const direct = text(a.transform, vars);
  if (/^(?:(?:translate|rotate|scale|matrix|skew[XY])\([\d.,+\-eE\s]+\)\s*)+$/.test(direct)) return direct;
  return (['translate', 'rotate', 'scale'] as const).map(key => {
    const values = numbers(a[key], vars);
    return values.length ? `${key}(${values.join(' ')})` : '';
  }).join(' ').trim() || undefined;
}

function axes({ node, scene }: NodeProps, box: Box) {
  const { attrs: a } = node;
  const { vars } = scene;
  const [x = 0, y = 0] = numbers(a.origin, vars);
  const left = numeric(a.xMin, vars, box.x);
  const right = numeric(a.xMax, vars, box.x + box.width);
  const top = numeric(a.yMin, vars, box.y);
  const bottom = numeric(a.yMax, vars, box.y + box.height);
  function ticks(start: number, end: number, step: number, base: number) {
    if (step <= 0) return [];
    const first = base + Math.ceil((start - base) / step) * step;
    return Array.from({ length: Math.min(100, 1 + Math.floor((end - first) / step)) }, (_, i) => first + step * i);
  }
  return <>
    <line x1={left} x2={right} y1={y} y2={y} />
    <line x1={x} x2={x} y1={top} y2={bottom} />
    {ticks(left, right, numeric(a.xStep, vars), x).map(v => <line key={v} x1={v} x2={v} y1={y - 2} y2={y + 2} />)}
    {ticks(top, bottom, numeric(a.yStep, vars), y).map(v => <line key={v} y1={v} y2={v} x1={x - 2} x2={x + 2} />)}
    <g fill="var(--on-surface, currentColor)" stroke="none">
      <text x={right} y={y} dy="-0.5em" textAnchor="end">{text(a.xLabel, vars)}</text>
      <text x={x} y={top} dx="0.5em" dy="1em">{text(a.yLabel, vars)}</text>
    </g>
  </>;
}

function stageSpace({ attrs: a }: MkxElement, vars: Values) {
  const [x = 0, y = 0, width = numeric(a.width, vars, 320), height = numeric(a.height, vars, 200)] = numbers(a.viewBox, vars);
  const origin = numbers(a.origin, vars);
  const [dx = 0, dy = 0] = origin;
  return { box: { x, y, width, height }, origin, local: { x: x - dx, y: y - dy, width, height } };
}

// Finalize shared limits before React renders either control, even when the slider comes first.
export function constrainSliders(nodes: MkxNode[], root: Scene) {
  const ranges = root.sliderRanges;
  if (!ranges.size) return;
  const shared = new Set<string>();
  const locals: string[] = [];
  function constrain(key: string | undefined, range: [number, number]) {
    if (!key || !ranges.has(key) || locals.includes(key)) return;
    shared.add(key);
    ranges.set(key, range);
  }
  function visit(children: MkxNode[], scene: Scene, box?: Box, matrix = ID_MATRIX, plane?: MathPlane) {
    const { vars } = scene;
    for (const node of children) {
      if (node.kind !== 'element' || !shown(node, vars)) continue;
      if (node.tag === 'Repeat') {
        locals.push(raw(node.attrs.var));
        for (const copy of scene.repeats.get(node) ?? []) visit(node.children, copy, box, matrix, plane);
        locals.pop();
      } else if (node.tag === 'Stage') {
        const { local } = stageSpace(node, vars);
        if (local.width > 0 && local.height > 0) visit(node.children, scene, local);
      } else if (!box) {
        visit(scene.branches.get(node)?.children ?? node.children, scene);
      } else if (node.tag === 'Axes') {
        const mapped = mathPlane(node, vars, box);
        if (mapped) visit(node.children, scene, box, matrix, mapped);
      } else if (node.tag === 'Group') {
        const ctm = plane ? matrix : mulMatrix(matrix, parseSvgTransform(transform(node, vars)));
        visit(node.children, scene, box, ctm, plane);
      } else if (node.tag === 'Drag') {
        const drag = dragRange({ node, scene }, plane?.domain ?? projectBox(box, matrix));
        constrain(drag.first, drag.range.x);
        if (drag.xy) constrain(drag.second, drag.range.y);
      }
    }
  }
  visit(nodes, root);
  for (const key of ranges.keys()) if (!shared.has(key)) ranges.delete(key);
}

export function MkxStage({ node, scene }: NodeProps) {
  const marker = 'mk-arrow-' + useId().replace(/[^\w-]/g, '');
  const { vars } = scene;
  const a = node.attrs;
  const { box, origin, local } = stageSpace(node, vars);
  const { x, y, width, height } = box;
  if (width <= 0 || height <= 0) return <p>{scene.fallback}</p>;
  const events = brush(node, scene);
  const stageInk = ink(node, vars, !!events['data-sym-tone']);
  const references: Point[] = [];
  const showReferences = scene.capture?.mode === 'prompt' && shown(node, vars) &&
    (stageInk.opacity ?? 1) > 0 && !stageInk.clipPath;
  const layout = stageLayout(local);
  // Collect geometry in the same walk as SVG projection. Only dependent nodes wait for layout.
  function shapes(
    parent: MkxElement, scene: Scene, plane?: MathPlane, inheritedStroke?: string,
    matrix: Matrix = ID_MATRIX, scopes: Scope[] = [new Map()], plan = layout,
  ): () => ReactNode {
    const { vars } = scene;
    const map = (mx: number, my: number) => plane ? plane.map(mx, my) : { x: mx, y: my };
    const children = parent.children.map((n, i) => {
      if (n.kind !== 'element' || !shown(n, vars)) return null;
      const events = brush(n, scene);
      const p = {
        ...ink(n, vars, !!events['data-sym-tone']), ...events,
        'aria-label': text(n.attrs.label ?? n.attrs.title, vars) || undefined,
      };
      const b = n.attrs;
      const frame = { attrs: b, vars, map, matrix, scopes };
      const num = (key: string) => numeric(b[key], vars);
      const size = (key: string) => Math.max(0, num(key));
      const c = map(num('cx'), num('cy'));
      const center = { cx: c.x, cy: c.y };
      const anchor = raw(b.textAnchor ?? b.anchor);
      switch (n.tag) {
        case 'Repeat': {
          const copies = scene.repeats.get(n)?.map(local => shapes(n, local, plane, inheritedStroke, matrix, [new Map(), ...scopes], plan));
          return () => copies?.map((draw, j) => <Fragment key={i + '-' + j}>{draw()}</Fragment>);
        }
        case 'Group': {
          const spec = transform(n, vars);
          const mapped = plane && transformPlane(plane, spec);
          const ctm = plane ? matrix : mulMatrix(matrix, parseSvgTransform(spec));
          const draw = shapes(n, scene, mapped, p.stroke ?? inheritedStroke, ctm, scopes, plan);
          return () => <g key={i} {...p} transform={plane ? undefined : spec}>{draw()}</g>;
        }
        case 'Line':
        case 'Arrow': {
          const edge = plan.edge(frame);
          const markerEnd = p.markerEnd ?? (n.tag === 'Arrow' ? `url(#${marker})` : undefined);
          return () => {
            const result = edge();
            if (!result) return null;
            const { start, control, end } = result;
            if (control) {
              const d = `M${start.x} ${start.y} Q${control.x} ${control.y} ${end.x} ${end.y}`;
              return <path key={i} {...p} d={d} markerEnd={markerEnd} />;
            }
            return <line key={i} {...p} x1={start.x} y1={start.y} x2={end.x} y2={end.y} markerEnd={markerEnd} />;
          };
        }
        case 'Point':
        case 'Circle': {
          const point = n.tag === 'Point';
          const pt = point ? map(num('x'), num('y')) : c;
          const r = point && b.r === undefined ? 3 : size('r');
          plan.ellipse(frame, pt, r, r);
          const fill = point ? p.fill ?? p.stroke ?? 'currentColor' : p.fill;
          // Use the actual circle paint and geometry. Only literal direct children
          // share DrawLayer's frame and can serve as stable reference points.
          if (showReferences && point && parent === node && r > 0 && (p.opacity ?? 1) > 0 && !p.clipPath) {
            const outlined = solid(p.stroke) && (p.strokeWidth ?? stageInk.strokeWidth ?? 1) > 0;
            if ((solid(fill) || outlined) && b.x !== undefined && b.y !== undefined &&
                Number(raw(b.x)) === pt.x && Number(raw(b.y)) === pt.y &&
                pt.x >= local.x && pt.x <= local.x + width && pt.y >= local.y && pt.y <= local.y + height) {
              references.push([pt.x, pt.y]);
            }
          }
          return <circle key={i} {...p} cx={pt.x} cy={pt.y} fill={fill} r={r} />;
        }
        case 'Ellipse':
          plan.ellipse(frame, c, size('rx'), size('ry'));
          return <ellipse key={i} {...p} {...center} rx={size('rx')} ry={size('ry')} />;
        case 'Rect': {
          const x = num('x');
          const y = num('y');
          const w = plane ? num('width') : size('width');
          const h = plane ? num('height') : size('height');
          const corners = [map(x, y), map(x + w, y), map(x + w, y + h), map(x, y + h)];
          if (plane && (plane.matrix[1] !== 0 || plane.matrix[2] !== 0)) {
            plan.polygon(frame, corners);
            return <polygon key={i} {...p} points={corners.map(pt => `${pt.x} ${pt.y}`).join(' ')} />;
          }
          const a1 = corners[0]!;
          const a2 = corners[2]!;
          const left = Math.min(a1.x, a2.x);
          const top = Math.min(a1.y, a2.y);
          const width = Math.abs(a2.x - a1.x);
          const height = Math.abs(a2.y - a1.y);
          const rxAttr = b.rx !== undefined ? size('rx') : undefined;
          const ryAttr = b.ry !== undefined ? size('ry') : undefined;
          const rx = Math.min(width / 2, rxAttr ?? ryAttr ?? 0);
          const ry = Math.min(height / 2, ryAttr ?? rxAttr ?? 0);
          if (rx > 0 && ry > 0) plan.roundedRect(frame, { x: left, y: top, width, height }, rx, ry);
          else plan.polygon(frame, corners);
          return <rect key={i} {...p} x={left} y={top} width={width} height={height} rx={rxAttr} ry={ryAttr} />;
        }
        case 'Path': {
          const canvas = plane && planeCanvasMatrix(plane);
          const d = sanitizeStreamingSvgPath(raw(b.d), { streaming: scene.streaming });
          plan.path(frame, d, canvas);
          return <path key={i} {...p} data-path={raw(b.id)} transform={canvas && `matrix(${canvas.join(' ')})`} d={d} />;
        }
        case 'Polygon': {
          const coords = numbers(b.points, vars);
          const mapped = [];
          for (let k = 0; k + 1 < coords.length; k += 2) {
            mapped.push(map(coords[k]!, coords[k + 1]!));
          }
          plan.polygon(frame, mapped);
          return <polygon key={i} {...p} points={mapped.map(pt => `${pt.x} ${pt.y}`).join(' ')} />;
        }
        case 'Arc': {
          const d = arc(n, vars, plane);
          plan.path(frame, d);
          return <path key={i} {...p} d={d} />;
        }
        case 'Label': {
          const value = b.text ? text(b.text, vars) : content(n.children, vars);
          const textAnchor = anchor === 'end' || anchor === 'middle' ? anchor : 'start';
          const position = plan.label(frame, value, textAnchor);
          const halo = raw(b.halo).trim();
          const size = halo === 'true' ? 3.5 : numeric(b.halo, vars, 3.5);
          const width = halo === 'none' || halo === 'false' ? 0 : size < 0 ? 3.5 : size;
          return () => {
            const pt = position();
            return <text key={i} {...p} x={pt.x} y={pt.y} textAnchor={textAnchor}
              data-halo={width > 0 ? 'on' : 'off'} stroke={p.stroke ?? (width > 0 ? undefined : 'none')}
              strokeWidth={p.strokeWidth ?? (!p.stroke && width > 0 && width !== 3.5 ? width : undefined)}>
              {value}
            </text>;
          };
        }
        case 'Axes': {
          const mapped = mathPlane(n, vars, local);
          if (!mapped) return <g key={i} {...p}>{axes({ node: n, scene }, box)}</g>;
          const geometry = mathAxisGeometry(n, vars, mapped);
          if (p.opacity !== 0) for (const label of geometry.labels) plan.axisLabel(matrix, label);
          const draw = shapes(n, scene, mapped, p.stroke ?? inheritedStroke, matrix, scopes, plan);
          return () => <g key={i} {...p}>
            <MathAxes {...geometry} />
            {draw()}
          </g>;
        }
        case 'Curve': {
          const domain = plane?.domain ?? box;
          const geometry = sampleCurve({ node: n, scene, box: domain, plane });
          plan.path(frame, geometry.d);
          return <MkxCurve key={i} node={n} scene={scene} box={domain} plane={plane}
            ink={p} inheritedStroke={inheritedStroke} geometry={geometry} />;
        }
        case 'Drag': {
          const dragBox = plane?.domain ?? projectBox(local, matrix);
          let pathPoint: { x: number; y: number } | undefined;
          if (b.mode === 'onPath') {
            const draft = dragCustomPlacement({ node: n, scene }, dragBox, plane);
            const { min, max } = draft.range.domain;
            if (!draft.xy && max > min) {
              const pathName = raw(b.path);
              const found = findStagePath(node, pathName, vars, local);
              const track = sampleSvgPath(found ? found.d : pathName);
              const invDrag = invertMatrix(matrix);
              const toDrag = found ? (invDrag ? mulMatrix(invDrag, found.matrix) : found.matrix) : ID_MATRIX;
              if (track) pathPoint = applyMatrix(toDrag, track.at(clamp((draft.value - min) / (max - min), 0, 1)));
            }
          }
          const placed = dragCustomPlacement({ node: n, scene }, dragBox, plane, pathPoint);
          const ctm = placed.shift ? mulMatrix(matrix, parseSvgTransform(placed.shift)) : matrix;
          const draw = shapes(n, scene, placed.childPlane, inheritedStroke, ctm, scopes, plan);
          return () => <MkxDrag key={i} node={n} scene={scene} box={box} plane={plane}
            initialPosition={pathPoint} render={() => draw()} />;
        }
        default: return null;
      }
    });
    return () => children.map(child => typeof child === 'function' ? child() : child);
  }
  const draw = shapes(node, scene, undefined, stageInk.stroke);
  layout.settle();
  const layers = node.children.filter((child): child is MkxElement =>
    child.kind === 'element' && child.tag === 'DrawLayer' && (scene.simple || shown(child, vars)));
  const render = (hit?: ReactNode, inkLayer?: ReactNode) => (
    <svg className="mkx-Stage" viewBox={[x, y, width, height].join(' ')} style={{ aspectRatio: `${width} / ${height}` }}
      preserveAspectRatio="xMidYMid meet"
      data-surface={raw(a.surface)} aria-label={text(a.label ?? a.title, vars) || '互动图解'}
      stroke="currentColor" fill="none" strokeLinecap="round" strokeLinejoin="round"
      {...stageInk} {...events}>
      <defs>
        <marker id={marker} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="5.5" orient="auto-start-reverse">
          <path d="M1 1.5L9 5L1 8.5L3 5Z" fill="context-stroke" stroke="none" />
        </marker>
      </defs>
      <g transform={origin.length === 2 ? `translate(${origin.join(' ')})` : undefined}>
        {hit}
        {inkLayer ? <g className="mkx-static">{draw()}</g> : draw()}
        {inkLayer}
      </g>
    </svg>
  );
  if (!scene.capture) return render();
  return <>
    {layers.length ? <MkxDrawLayer node={node} scene={scene} layers={layers} box={local} marker={marker}
      references={references} render={render} />
      : !scene.simple && render()}
    {scene.simple && <DragInputs stage={node} node={node} scene={scene} box={local} />}
  </>;
}

function findStagePath(
  parent: MkxElement, pathName: string, vars: Values, box: Box, ctm: Matrix = ID_MATRIX, plane?: MathPlane,
): { d: string; matrix: Matrix } | undefined {
  const targetId = pathName.replace(/^#/, '');
  for (const child of parent.children) {
    if (child.kind !== 'element') continue;
    if (child.tag === 'Path' && raw(child.attrs.id) === targetId) {
      const canvas = plane && planeCanvasMatrix(plane);
      return { d: raw(child.attrs.d), matrix: canvas ? mulMatrix(ctm, canvas) : ctm };
    }
    if (child.tag === 'Group' || child.tag === 'Axes') {
      const mapped = child.tag === 'Axes' ? mathPlane(child, vars, box)
        : plane ? transformPlane(plane, transform(child, vars)) : undefined;
      const childCtm = mapped ? ctm : mulMatrix(ctm, parseSvgTransform(transform(child, vars)));
      const nested = findStagePath(child, pathName, vars, box, childCtm, mapped);
      if (nested) return nested;
    }
  }
  return undefined;
}

function projectBox(view: Box, ctm: Matrix): Box {
  const inv = invertMatrix(ctm);
  if (!inv) return view;
  const [a, b, c, d, e, f] = inv;
  const x = view.x + view.width / 2;
  const y = view.y + view.height / 2;
  const width = Math.abs(a * view.width) + Math.abs(c * view.height);
  const height = Math.abs(b * view.width) + Math.abs(d * view.height);
  return { x: a * x + c * y + e - width / 2, y: b * x + d * y + f - height / 2, width, height };
}

function DragInputs({ stage, node, scene, box, ctm = ID_MATRIX, plane }: NodeProps & {
  stage: MkxElement; box: Box; ctm?: Matrix; plane?: MathPlane | undefined;
}) {
  return <>{node.children.map((child, i) => {
    if (child.kind !== 'element') return null;
    if (child.tag === 'Group' || child.tag === 'Axes') {
      const mapped = child.tag === 'Axes' ? mathPlane(child, scene.vars, box)
        : plane ? transformPlane(plane, transform(child, scene.vars)) : undefined;
      if (child.tag === 'Axes' && !mapped) return null;
      const childCtm = mapped ? ctm : mulMatrix(ctm, parseSvgTransform(transform(child, scene.vars)));
      return <DragInputs key={i} stage={stage} node={child} scene={scene} box={box} ctm={childCtm} plane={mapped} />;
    }
    if (child.tag !== 'Drag') return null;
    const localBox = plane?.domain ?? projectBox(box, ctm);
    const { target, xy: point, path: onPath, range } = dragRange({ node: child, scene }, localBox);
    if (!target) return null;
    const disabled = target.disabled || range.empty;
    if (point && onPath) {
      const pathName = raw(child.attrs.path);
      const found = findStagePath(stage, pathName, scene.vars, box);
      const track = sampleSvgPath(found ? found.d : pathName);
      if (!track) return <div className="mkx-choices" key={i}><small>{target.label} · 轨迹未就绪</small></div>;
      const invDrag = invertMatrix(ctm);
      const toDrag = found ? (invDrag ? mulMatrix(invDrag, found.matrix) : found.matrix) : ID_MATRIX;
      const fromDrag = invertMatrix(toDrag);
      const px = target.data.x;
      const py = target.data.y;
      const hasPoint = typeof px === 'number' && typeof py === 'number';
      const saved = hasPoint ? (plane ? plane.map(px, py) : { x: px, y: py }) : undefined;
      const savedPathPt = saved && fromDrag ? applyMatrix(fromDrag, saved) : saved;
      const progress = savedPathPt ? String(Number(track.nearestT(savedPathPt).toFixed(4))) : '';
      return <div className="mkx-choices" key={i}>
        <label>{target.label} 轨迹进度
          <input type="number" min={0} max={1} step="any" disabled={disabled} value={progress}
            onChange={e => {
              if (disabled) return;
              const parsed = e.currentTarget.valueAsNumber;
              if (!Number.isFinite(parsed)) return;
              const pixel = applyMatrix(toDrag, track.at(clamp(parsed, 0, 1)));
              const pt = plane ? plane.inverse(pixel) : pixel;
              const x = clamp(pt.x, range.x[0], range.x[1]);
              const y = clamp(pt.y, range.y[0], range.y[1]);
              target.structured({ kind: 'point', x, y });
            }} />
        </label>
        {hasPoint && <small role="status">({format(px)}, {format(py)})</small>}
      </div>;
    }
    return <div className="mkx-choices" key={i}>
      {(point ? (['x', 'y'] as const) : ([''] as const)).map(axis => {
        const [min, max] = axis === 'x' ? range.x : axis === 'y' ? range.y : [range.min, range.max];
        return <label key={axis}>{target.label} {axis}
          <input type="number" min={range.empty ? undefined : min} max={range.empty ? undefined : max} step="any" disabled={disabled}
            value={point ? String(target.data[axis] ?? '') : target.value}
            onChange={e => {
              if (disabled) return;
              if (!point && e.currentTarget.value === '') {
                target.change({ kind: 'numeric', value: '', unit: null });
                return;
              }
              const parsed = e.currentTarget.valueAsNumber;
              if (!Number.isFinite(parsed)) return;
              const value = clamp(parsed, min, max);
              if (point) {
                const x = axis === 'x' ? value : clamp(Number(target.data.x ?? 0), range.x[0], range.x[1]);
                const y = axis === 'y' ? value : clamp(Number(target.data.y ?? 0), range.y[0], range.y[1]);
                target.structured({ kind: 'point', x, y });
              } else target.change({ kind: 'numeric', value, unit: null });
            }} />
        </label>;
      })}
    </div>;
  })}</>;
}
