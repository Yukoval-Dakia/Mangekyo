import type { MkxAttribute, MkxElement } from '@mangekyo/contracts/presentation';
import { format, listValues, raw, text, tickValues, type NodeProps, type Values } from './bindings.ts';
import { applyMatrix, ID_MATRIX, invertMatrix, mulMatrix, parseSvgTransform, type Matrix } from './drawing.ts';
import type { Box } from './MkxDrag.tsx';

export function mathPlane({ attrs: a }: MkxElement, vars: Values, box: Box) {
  function domain(attr: MkxAttribute | undefined) {
    const [min, max, ...rest] = listValues(attr, vars);
    if (rest.length || min === undefined || max === undefined || !(max > min) || !Number.isFinite(max - min)) return;
    return { min, max, span: max - min };
  }
  const x = domain(a.domainX);
  const y = domain(a.domainY);
  if (!x || !y) return;
  const pad = a.pad === undefined ? [] : listValues(a.pad, vars);
  const margin = (n: number | undefined, fallback: number, size: number) =>
    Math.min(size / 3, n !== undefined && Number.isFinite(n) ? Math.max(0, n) : fallback);
  // One value, [horizontal, vertical], or [top, right, bottom, left] in viewBox units.
  const [px, py = px] = pad;
  const four = pad.length === 4;
  const left = box.x + margin(four ? pad[3] : px, 44, box.width);
  const right = box.x + box.width - margin(four ? pad[1] : px, 28, box.width);
  const top = box.y + margin(four ? pad[0] : py, 26, box.height);
  const bottom = box.y + box.height - margin(four ? pad[2] : py, 32, box.height);
  const width = right - left;
  const height = bottom - top;
  if (!(width > 0 && height > 0) || !Number.isFinite(width + height)) return;
  if (!Number.isFinite(width / x.span) || !Number.isFinite(height / y.span)) return;
  const sx = (v: number) => left + (v - x.min) / x.span * width;
  const sy = (v: number) => bottom - (v - y.min) / y.span * height;
  const baseInverse = (p: Pick<Box, 'x' | 'y'>) => ({
    x: x.min + (p.x - left) / width * x.span,
    y: y.min + (bottom - p.y) / height * y.span,
  });
  return {
    domain: { x: x.min, y: y.min, width: x.span, height: y.span },
    x, y, left, right, top, bottom, matrix: ID_MATRIX as Matrix, sx, sy, baseInverse,
    map: (mx: number, my: number) => ({ x: sx(mx), y: sy(my) }),
    inverse: baseInverse,
  };
}

export type MathPlane = NonNullable<ReturnType<typeof mathPlane>>;

export function planeCanvasMatrix(plane: MathPlane): Matrix | undefined {
  if (plane.matrix === ID_MATRIX) return;
  const projection: Matrix = [
    plane.sx(1) - plane.sx(0), 0, 0, plane.sy(1) - plane.sy(0), plane.sx(0), plane.sy(0),
  ];
  const inv = invertMatrix(projection);
  return inv ? mulMatrix(mulMatrix(projection, plane.matrix), inv) : undefined;
}

export function transformPlane(plane: MathPlane, spec: string | undefined): MathPlane {
  if (!spec) return plane;
  const matrix = mulMatrix(plane.matrix, parseSvgTransform(spec));
  const inv = invertMatrix(matrix);
  return {
    ...plane,
    matrix,
    map: (mx, my) => {
      const p = applyMatrix(matrix, { x: mx, y: my });
      return { x: plane.sx(p.x), y: plane.sy(p.y) };
    },
    inverse: p => {
      const m = plane.baseInverse(p);
      return inv ? applyMatrix(inv, m) : m;
    },
  };
}

function tickText(value: number) {
  const short = format(value);
  return short.length > 6 ? value.toPrecision(3).replace(/e\+/, 'e') : short;
}

export function MathAxes({ node, scene, plane }: NodeProps & { plane: MathPlane }) {
  const { attrs: a } = node;
  const { vars } = scene;
  const { x, y, left, right, top, bottom, sx, sy } = plane;
  const axisX = sx(Math.max(x.min, Math.min(0, x.max)));
  const axisY = sy(Math.max(y.min, Math.min(0, y.max)));
  const xt = tickValues(a.xTicks ?? '5', vars, x.min, x.max, 32);
  const yt = tickValues(a.yTicks ?? '5', vars, y.min, y.max, 32);
  const grid = raw(a.grid).trim() === 'true';
  const label = { stroke: 'none', fill: 'currentColor' };
  return <g className="mkx-axes">
    {grid && <g opacity={0.14}>
      {xt.map(v => <line key={'x' + v} x1={sx(v)} x2={sx(v)} y1={top} y2={bottom} />)}
      {yt.map(v => <line key={'y' + v} y1={sy(v)} y2={sy(v)} x1={left} x2={right} />)}
    </g>}
    <line x1={left} x2={right} y1={axisY} y2={axisY} />
    <line x1={axisX} x2={axisX} y1={top} y2={bottom} />
    {xt.map((v, i) => <g key={'x' + v}>
      <line x1={sx(v)} x2={sx(v)} y1={axisY - 3} y2={axisY + 3} />
      {i % Math.ceil(xt.length * 38 / (right - left)) === 0 &&
        <text {...label} x={sx(v)} y={bottom + 16} textAnchor="middle">{tickText(v)}</text>}
    </g>)}
    {yt.map((v, i) => <g key={'y' + v}>
      <line x1={axisX - 3} x2={axisX + 3} y1={sy(v)} y2={sy(v)} />
      {i % Math.ceil(yt.length * 18 / (bottom - top)) === 0 &&
        <text {...label} x={left - 7} y={sy(v)} dy=".35em" textAnchor="end">{tickText(v)}</text>}
    </g>)}
    {a.xLabel && <text {...label} x={right} y={axisY - 8} textAnchor="end">{text(a.xLabel, vars)}</text>}
    {a.yLabel && <text {...label} x={axisX} y={top - 9} textAnchor="middle">{text(a.yLabel, vars)}</text>}
  </g>;
}
