import type { SVGProps } from 'react';
import { evaluateMathExpr } from '@mangekyo/presentation-runtime/math-expr';
import type { MathPlane } from './axes.tsx';
import { numeric, raw, type NodeProps } from './bindings.ts';
import { clamp, type Box } from './MkxDrag.tsx';

type CurveInk = SVGProps<SVGPathElement> & {
  'data-sym-tone'?: string | undefined;
  'data-sym-active'?: string | undefined;
  'data-muted'?: string | undefined;
  'data-highlight'?: string | undefined;
};

export function sampleCurve({ node, scene, box, plane }: NodeProps & { box: Box; plane?: MathPlane | undefined }) {
  const { attrs: a } = node;
  const { vars } = scene;
  const parametric = a.xExpr !== undefined && a.yExpr !== undefined;
  const from = numeric(a.from ?? a.xMin, vars, parametric ? 0 : box.x);
  const to = numeric(a.to ?? a.xMax, vars, parametric ? 2 * Math.PI : box.x + box.width);
  // samples counts intervals in existing diagrams. Include both endpoints within the 512-point budget.
  const intervals = Math.floor(clamp(numeric(a.samples, vars, 96), 2, 511));
  const sample = { ...vars };
  const fillSample = { ...vars };
  const path: string[] = [];
  const areas: string[] = [];
  const upper: string[] = [];
  const lower: string[] = [];
  const axis = plane ? clamp(0, plane.y.min, plane.y.max) : 0;
  function project(x: number, y: number) {
    const p = plane ? plane.map(x, y) : { x, y };
    return Number.isFinite(p.x) && Number.isFinite(p.y) ? `${p.x} ${p.y}` : undefined;
  }
  function closeArea() {
    if (upper.length > 1) areas.push(`M${upper.join(' L')} L${lower.reverse().join(' L')} Z`);
    upper.length = lower.length = 0;
  }

  let move = true;
  for (let i = 0; i <= intervals; i++) {
    const u = from + (to - from) * i / intervals;
    sample[parametric ? 't' : 'x'] = u;
    const x = parametric ? evaluateMathExpr(raw(a.xExpr), sample) : u;
    const y = evaluateMathExpr(raw(parametric ? a.yExpr : a.expr), sample);
    const pt = project(x, y);
    if (pt) path.push((move ? 'M' : 'L') + pt);
    move = !pt;
    if (a.fillTo === undefined) continue;
    if (parametric) {
      fillSample.t = u;
      fillSample.x = x;
    }
    const base = project(x, a.fillTo === 'axis' ? axis : evaluateMathExpr(raw(a.fillTo), parametric ? fillSample : sample));
    if (pt && base) {
      upper.push(pt);
      lower.push(base);
    } else closeArea();
  }
  closeArea();
  return { d: path.join(' '), areas: areas.join(' ') };
}

export function MkxCurve({ node, scene, box, plane, ink, inheritedStroke, geometry }: NodeProps & {
  box: Box; plane?: MathPlane | undefined; inheritedStroke?: string | undefined; ink: CurveInk;
  geometry?: { d: string; areas: string } | undefined;
}) {
  const { attrs: a } = node;
  const { vars } = scene;
  const { d, areas } = geometry ?? sampleCurve({ node, scene, box, plane });
  const areaStroke = ink.stroke && ink.stroke !== 'none'
    ? ink.stroke : inheritedStroke && inheritedStroke !== 'none' ? inheritedStroke : undefined;
  const areaFill = ink.fill && ink.fill !== 'none' ? ink.fill : areaStroke ?? 'currentColor';
  return <>
    {areas && <path className="mkx-curve-area" d={areas} stroke="none"
      data-sym-tone={ink['data-sym-tone']} data-sym-active={ink['data-sym-active']}
      data-muted={ink['data-muted']} data-highlight={ink['data-highlight']}
      fill={areaFill} fillOpacity={clamp(numeric(a.fillOpacity, vars, 0.18), 0, 1)}
      clipPath={ink.clipPath} opacity={ink.opacity} pointerEvents="none" />}
    <path {...ink} d={d} fill={a.fillTo !== undefined ? 'none' : ink.fill} />
  </>;
}
