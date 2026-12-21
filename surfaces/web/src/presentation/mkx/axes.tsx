import type { MkxAttribute, MkxElement } from '@mangekyo/contracts/presentation';
import { format, listValues, raw, text, tickValues, type Values } from './bindings.ts';
import { applyMatrix, ID_MATRIX, invertMatrix, mulMatrix, parseSvgTransform, type Matrix } from './drawing.ts';
import type { Box } from './MkxDrag.tsx';

const PIXEL_AXIS_ATTRS = ['origin', 'xMin', 'xMax', 'yMin', 'yMax', 'xStep', 'yStep'] as const;
const DEFAULT_DOMAIN = { min: -5, max: 5, span: 10 };

export function mathPlane({ attrs: a }: MkxElement, vars: Values, box: Box) {
  if (
    a.domainX === undefined &&
    a.domainY === undefined &&
    PIXEL_AXIS_ATTRS.some(key => a[key] !== undefined)
  ) return;
  function domain(attr: MkxAttribute | undefined) {
    if (attr === undefined) return DEFAULT_DOMAIN;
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
    x, y, left, right, top, bottom, topPadding: top - box.y, matrix: ID_MATRIX as Matrix, sx, sy, baseInverse,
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

export type AxisLabel = {
  x: number; y: number; textAnchor: 'middle' | 'end'; value: string; dyEm?: number;
};

export function mathAxisGeometry({ attrs: a }: MkxElement, vars: Values, plane: MathPlane) {
  const { x, y, left, right, top, bottom, sx, sy } = plane;
  const axisX = sx(Math.max(x.min, Math.min(0, x.max)));
  const axisY = sy(Math.max(y.min, Math.min(0, y.max)));
  const xt = tickValues(a.xTicks ?? '5', vars, x.min, x.max, 32);
  const yt = tickValues(a.yTicks ?? '5', vars, y.min, y.max, 32);
  const grid = raw(a.grid).trim() === 'true';
  const labels: AxisLabel[] = [];
  const xStride = Math.ceil(xt.length * 38 / (right - left));
  const yStride = Math.ceil(yt.length * 18 / (bottom - top));
  xt.forEach((v, i) => {
    if (i % xStride === 0) labels.push({ x: sx(v), y: bottom + 16, textAnchor: 'middle', value: tickText(v) });
  });
  yt.forEach((v, i) => {
    if (i % yStride === 0) labels.push({ x: left - 7, y: sy(v), dyEm: 0.35, textAnchor: 'end', value: tickText(v) });
  });
  if (a.xLabel) labels.push({ x: right, y: axisY - 8, textAnchor: 'end', value: text(a.xLabel, vars) });
  if (a.yLabel) {
    // Leave room between the top tick and the unit when the top margin can accommodate both.
    const gap = yt.length ? Math.max(9, Math.min(15, plane.topPadding - 16)) : 9;
    labels.push({ x: axisX, y: top - gap, textAnchor: 'middle', value: text(a.yLabel, vars) });
  }
  return { plane, axisX, axisY, xt, yt, grid, labels };
}

export function MathAxes({ plane, axisX, axisY, xt, yt, grid, labels }: ReturnType<typeof mathAxisGeometry>) {
  const { left, right, top, bottom, sx, sy } = plane;
  return <g className="mkx-axes">
    {grid && <g opacity={0.14}>
      {xt.map(v => <line key={'x' + v} x1={sx(v)} x2={sx(v)} y1={top} y2={bottom} />)}
      {yt.map(v => <line key={'y' + v} y1={sy(v)} y2={sy(v)} x1={left} x2={right} />)}
    </g>}
    <line x1={left} x2={right} y1={axisY} y2={axisY} />
    <line x1={axisX} x2={axisX} y1={top} y2={bottom} />
    {xt.map(v => <line key={'x' + v} x1={sx(v)} x2={sx(v)} y1={axisY - 3} y2={axisY + 3} />)}
    {yt.map(v => <line key={'y' + v} x1={axisX - 3} x2={axisX + 3} y1={sy(v)} y2={sy(v)} />)}
    {labels.map(({ value, dyEm, ...attrs }, i) =>
      <text key={i} {...attrs} dy={dyEm && dyEm + 'em'} stroke="none" fill="currentColor">{value}</text>)}
  </g>;
}
