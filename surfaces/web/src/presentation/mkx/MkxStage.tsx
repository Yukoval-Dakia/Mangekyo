import { Fragment, useId, type ReactNode } from 'react';
import { evaluateMathExpr } from '@mangekyo/presentation-runtime/math-expr';
import type { MkxAttribute, MkxElement } from '@mangekyo/contracts/presentation';
import { sanitizeStreamingSvgPath } from '@mangekyo/presentation-runtime/mkx';
import { brush, content, format, numbers, numeric, raw, shown, text, type NodeProps, type Scene, type Values } from './bindings.ts';
import { MathAxes, mathPlane, planeCanvasMatrix, transformPlane, type MathPlane } from './axes.tsx';
import { binding } from './capture.ts';
import { applyMatrix, ID_MATRIX, invertMatrix, mulMatrix, parseSvgTransform, sampleSvgPath, type Matrix } from './drawing.ts';
import { MkxDrawLayer } from './MkxDrawLayer.tsx';
import { clamp, dragRange, MkxDrag, type Box } from './MkxDrag.tsx';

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

function ink(node: MkxElement, vars: Values, tinted: boolean) {
  const a = node.attrs;
  const label = node.tag === 'Label';
  const role = tinted ? 'currentColor' : paint(a.tone);
  const stroke = paint(a.stroke) ?? (label ? 'none' : role);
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

function curve({ node, scene }: NodeProps, box: Box, plane?: MathPlane) {
  const { attrs: a } = node;
  const from = numeric(a.from ?? a.xMin, scene.vars, box.x);
  const to = numeric(a.to ?? a.xMax, scene.vars, box.x + box.width);
  const count = Math.floor(Math.min(512, Math.max(2, numeric(a.samples, scene.vars, 96))));
  const vars = { ...scene.vars, x: from };
  const path = [];
  let move = true;
  for (let i = 0; i <= count; i++) {
    vars.x = from + (to - from) * i / count;
    const y = evaluateMathExpr(raw(a.expr), vars);
    const pt = plane ? plane.map(vars.x, y) : { x: vars.x, y };
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      move = true;
      continue;
    }
    path.push(`${move ? 'M' : 'L'}${pt.x} ${pt.y}`);
    move = false;
  }
  return path.join(' ');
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

export function MkxStage({ node, scene }: NodeProps) {
  const marker = 'mk-arrow-' + useId().replace(/[^\w-]/g, '');
  const { vars } = scene;
  const a = node.attrs;
  const [x = 0, y = 0, width = numeric(a.width, vars, 320), height = numeric(a.height, vars, 200)] = numbers(a.viewBox, vars);
  if (width <= 0 || height <= 0) return <p>{scene.fallback}</p>;
  const box = { x, y, width, height };
  const origin = numbers(a.origin, vars);
  const events = brush(node, scene);
  function shapes(parent: MkxElement, scene: Scene, plane?: MathPlane): ReactNode {
    const { vars } = scene;
    const map = (mx: number, my: number) => plane ? plane.map(mx, my) : { x: mx, y: my };
    return parent.children.map((n, i) => {
      if (n.kind !== 'element' || !shown(n, vars)) return null;
      const events = brush(n, scene);
      const p = {
        ...ink(n, vars, !!events['data-sym-tone']), ...events,
        'aria-label': text(n.attrs.label ?? n.attrs.title, vars) || undefined,
      };
      const b = n.attrs;
      const num = (key: string) => numeric(b[key], vars);
      const size = (key: string) => Math.max(0, num(key));
      const c = map(num('cx'), num('cy'));
      const center = { cx: c.x, cy: c.y };
      const anchor = raw(b.textAnchor ?? b.anchor);
      switch (n.tag) {
        case 'Repeat': return scene.repeats.get(n)?.map((local, j) =>
          <Fragment key={i + '-' + j}>{shapes(n, local, plane)}</Fragment>);
        case 'Group': return plane
          ? <g key={i} {...p}>{shapes(n, scene, transformPlane(plane, transform(n, vars)))}</g>
          : <g key={i} {...p} transform={transform(n, vars)}>{shapes(n, scene)}</g>;
        case 'Line':
        case 'Arrow': {
          const a1 = map(num('x1'), num('y1'));
          const a2 = map(num('x2'), num('y2'));
          return <line key={i} {...p} x1={a1.x} y1={a1.y} x2={a2.x} y2={a2.y}
            markerEnd={p.markerEnd ?? (n.tag === 'Arrow' ? `url(#${marker})` : undefined)} />;
        }
        case 'Point': {
          const pt = map(num('x'), num('y'));
          return <circle key={i} {...p} cx={pt.x} cy={pt.y}
            fill={p.fill ?? p.stroke ?? 'currentColor'} r={b.r === undefined ? 3 : size('r')} />;
        }
        case 'Circle': return <circle key={i} {...p} {...center} r={size('r')} />;
        case 'Ellipse': return <ellipse key={i} {...p} {...center} rx={size('rx')} ry={size('ry')} />;
        case 'Rect': {
          const x = num('x');
          const y = num('y');
          const w = plane ? num('width') : size('width');
          const h = plane ? num('height') : size('height');
          if (plane && (plane.matrix[1] !== 0 || plane.matrix[2] !== 0)) {
            const corners = [map(x, y), map(x + w, y), map(x + w, y + h), map(x, y + h)];
            return <polygon key={i} {...p} points={corners.map(pt => `${pt.x} ${pt.y}`).join(' ')} />;
          }
          const a1 = map(x, y);
          const a2 = map(x + w, y + h);
          return <rect key={i} {...p} x={Math.min(a1.x, a2.x)} y={Math.min(a1.y, a2.y)}
            width={Math.abs(a2.x - a1.x)} height={Math.abs(a2.y - a1.y)} rx={b.rx && size('rx')} ry={b.ry && size('ry')} />;
        }
        case 'Path': {
          const canvas = plane && planeCanvasMatrix(plane);
          return <path key={i} {...p} data-path={raw(b.id)} transform={canvas && `matrix(${canvas.join(' ')})`}
            d={sanitizeStreamingSvgPath(raw(b.d), { streaming: scene.streaming })} />;
        }
        case 'Polygon': {
          const coords = numbers(b.points, vars);
          const mapped: number[] = [];
          for (let k = 0; k + 1 < coords.length; k += 2) {
            const pt = map(coords[k]!, coords[k + 1]!);
            mapped.push(pt.x, pt.y);
          }
          return <polygon key={i} {...p} points={mapped.join(' ')} />;
        }
        case 'Arc': return <path key={i} {...p} d={arc(n, vars, plane)} />;
        case 'Label': {
          const pt = map(num('x'), num('y'));
          return <text key={i} {...p} x={pt.x} y={pt.y}
            textAnchor={anchor === 'end' || anchor === 'middle' ? anchor : 'start'}>
            {b.text ? text(b.text, vars) : content(n.children, vars)}
          </text>;
        }
        case 'Axes': {
          const mapped = mathPlane(n, vars, local);
          if (!mapped) return <g key={i} {...p}>{axes({ node: n, scene }, box)}</g>;
          return <g key={i} {...p}>
            <MathAxes node={n} scene={scene} plane={mapped} />
            {shapes(n, scene, mapped)}
          </g>;
        }
        case 'Curve': return <path key={i} {...p} d={curve({ node: n, scene }, plane?.domain ?? box, plane)} />;
        case 'Drag': return <MkxDrag key={i} node={n} scene={scene} box={box} plane={plane}
          render={childPlane => shapes(n, scene, childPlane)} />;
        default: return null;
      }
    });
  }
  const layers = node.children.filter((child): child is MkxElement =>
    child.kind === 'element' && child.tag === 'DrawLayer' && (scene.simple || shown(child, vars)));
  const render = (hit?: ReactNode, inkLayer?: ReactNode) => (
    <svg className="mkx-Stage" viewBox={[x, y, width, height].join(' ')} style={{ aspectRatio: `${width} / ${height}` }}
      preserveAspectRatio="xMidYMid meet"
      data-surface={raw(a.surface)} aria-label={text(a.label ?? a.title, vars) || '互动图解'}
      stroke="currentColor" fill="none" strokeLinecap="round" strokeLinejoin="round"
      {...ink(node, vars, !!events['data-sym-tone'])} {...events}>
      <defs>
        <marker id={marker} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0 0L10 5L0 10L2 5Z" fill="context-stroke" stroke="none" />
        </marker>
      </defs>
      <g transform={origin.length === 2 ? `translate(${origin.join(' ')})` : undefined}>
        {hit}
        {inkLayer ? <g className="mkx-static">{shapes(node, scene)}</g> : shapes(node, scene)}
        {inkLayer}
      </g>
    </svg>
  );
  const [dx = 0, dy = 0] = origin;
  const local = { x: x - dx, y: y - dy, width, height };
  if (!scene.capture) return render();
  return <>
    {layers.length ? <MkxDrawLayer node={node} scene={scene} layers={layers} box={local} marker={marker} render={render} />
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
    const target = binding({ node: child, scene });
    if (!target || child.tag !== 'Drag') return null;
    const onPath = child.attrs.mode === 'onPath';
    const point = child.attrs.mode !== 'angle' && !['x', 'y'].includes(raw(child.attrs.axis));
    const localBox = plane?.domain ?? projectBox(box, ctm);
    const range = dragRange(child, scene.vars, localBox);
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
          <input type="number" min={0} max={1} step="any" disabled={target.disabled} value={progress}
            onChange={e => {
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
          <input type="number" min={min} max={max} step="any" disabled={target.disabled}
            value={point ? String(target.data[axis] ?? '') : target.value}
            onChange={e => {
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
