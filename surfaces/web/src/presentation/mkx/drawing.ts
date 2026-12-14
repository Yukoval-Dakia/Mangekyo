import { sanitizeStreamingSvgPath } from '@mangekyo/presentation-runtime/mkx';
import { isRecord } from '../../shared/safe-values.ts';
import { numeric, raw, type NodeProps } from './bindings.ts';
import { caption } from './capture.ts';

export type Point = [number, number];
type Pin = [string, string];
type Edge = { from: Point; to: Point; style: 'solid' | 'dashed' };
type Terminal = { point: Point; pin: Pin; type: string; label: string };
export type Tool = 'point' | 'vector' | 'segment' | 'dashed' | 'wire' | 'polygon';
export const labels = { point: '点', vector: '矢量', segment: '线段', dashed: '虚线', wire: '连线', polygon: '多边形' };

export const family = (tool: Tool) => {
  if (tool === 'wire') return 'circuit';
  if (tool === 'vector') return 'vectors';
  return tool === 'point' ? 'points' : 'diagram';
};

function point(value: unknown): Point | undefined {
  if (Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)) return [value[0], value[1]];
  if (isRecord(value) && typeof value.x === 'number' && typeof value.y === 'number' &&
      Number.isFinite(value.x) && Number.isFinite(value.y)) return [value.x, value.y];
  return;
}

// A labelled Stage circle can identify a terminal as id="part.pin" label="type".
// Unlabelled drawings use one single-pin node per distinct coordinate.
export function terminals({ node, scene }: { node: NodeProps['node']; scene: Pick<NodeProps['scene'], 'vars'> }): Terminal[] {
  return node.children.flatMap((child): Terminal[] => {
    if (child.kind !== 'element' || child.tag !== 'Circle') return [];
    const { id, label, cx, cy } = child.attrs;
    const match = /^(.{1,120})\.([^.]{1,120})$/.exec(raw(id));
    if (!match) return [];
    const point: Point = [numeric(cx, scene.vars), numeric(cy, scene.vars)];
    return [{ point, pin: [match[1]!, match[2]!], type: raw(label) || 'node', label: caption(child, scene.vars) }];
  });
}

function location(value: unknown, ports: Terminal[]) {
  if (!Array.isArray(value)) return;
  const found = ports.find(({ pin }) => pin[0] === value[0] && pin[1] === value[1]);
  if (found) return found.point;
  if (typeof value[0] === 'string' && value[1] === 'p') return point(value[0].split(',').map(Number));
  return;
}

export function readDrawing(data: Record<string, unknown>, ports: Terminal[]) {
  const points = Array.isArray(data.points) ? data.points.flatMap(p => {
    const xy = point(p);
    return xy ? [xy] : [];
  }) : [];
  const rows = data.segments ?? data.vectors ?? data.wires;
  const edges = Array.isArray(rows) ? rows.flatMap((line): Edge[] => {
    if (!isRecord(line)) return [];
    const end = (p: unknown) => data.kind === 'circuit' ? location(p, ports) : point(p);
    const from = end(line.from);
    const to = end(line.to);
    return from && to ? [{ from, to, style: line.style === 'dashed' ? 'dashed' : 'solid' }] : [];
  }) : [];
  return { edges, points };
}

export function circuit(edges: Edge[], ports: Terminal[]) {
  const components = new Map<string, { id: string; type: string; pins: string[] }>();
  function register([id, name]: Pin, type: string) {
    const entry = components.get(id) ?? { id, type, pins: [] as string[] };
    if (!entry.pins.includes(name)) entry.pins.push(name);
    components.set(id, entry);
  }
  for (const port of ports) register(port.pin, port.type);
  function endpoint(p: Point): Pin {
    const match = ports.find(port => String(port.point) === String(p));
    if (match) return match.pin;
    const pin: Pin = [String(p), 'p'];
    register(pin, 'node');
    return pin;
  }
  const wires = edges.map(edge => ({ from: endpoint(edge.from), to: endpoint(edge.to) }));
  if (components.size > 48 || components.size + wires.length > 128 || [...components.values()].some(c => c.pins.length > 16)) return;
  return { kind: 'circuit', components: [...components.values()], wires };
}

type Segment = { x0: number; y0: number; x1: number; y1: number; len: number; acc: number };
export type Matrix = readonly [number, number, number, number, number, number];
export const ID_MATRIX: Matrix = [1, 0, 0, 1, 0, 0];

export function mulMatrix(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function invertMatrix(m: Matrix): Matrix | undefined {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det || !Number.isFinite(det)) return;
  return [
    m[3] / det,
    -m[1] / det,
    -m[2] / det,
    m[0] / det,
    (m[2] * m[5] - m[3] * m[4]) / det,
    (m[1] * m[4] - m[0] * m[5]) / det,
  ];
}

export function applyMatrix(m: Matrix, p: { x: number; y: number }) {
  return { x: m[0] * p.x + m[2] * p.y + m[4], y: m[1] * p.x + m[3] * p.y + m[5] };
}

export function parseSvgTransform(spec: string | undefined): Matrix {
  if (!spec) return ID_MATRIX;
  let result: Matrix = ID_MATRIX;
  for (const match of spec.matchAll(/(translate|rotate|scale|matrix|skewX|skewY)\(([^)]+)\)/g)) {
    const fn = match[1]!;
    const v = match[2]!.trim().split(/[\s,]+/).map(Number);
    if (!v.length || v.some(n => !Number.isFinite(n))) continue;
    let next: Matrix = ID_MATRIX;
    if (fn === 'translate') next = [1, 0, 0, 1, v[0] ?? 0, v[1] ?? 0];
    else if (fn === 'scale') next = [v[0] ?? 1, 0, 0, v[1] ?? v[0] ?? 1, 0, 0];
    else if (fn === 'matrix' && v.length === 6) next = [v[0]!, v[1]!, v[2]!, v[3]!, v[4]!, v[5]!];
    else if (fn === 'skewX') next = [1, 0, Math.tan((v[0] ?? 0) * Math.PI / 180), 1, 0, 0];
    else if (fn === 'skewY') next = [1, Math.tan((v[0] ?? 0) * Math.PI / 180), 0, 1, 0, 0];
    else if (fn === 'rotate') {
      const rad = (v[0] ?? 0) * Math.PI / 180;
      const [cos, sin] = [Math.cos(rad), Math.sin(rad)];
      const [cx, cy] = [v[1] ?? 0, v[2] ?? 0];
      next = [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
    }
    result = mulMatrix(result, next);
  }
  return result;
}

const PATH_ARITY: Record<string, number> = { M: 2, L: 2, T: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, A: 7, Z: 0 };

function appendArc(
  push: (x: number, y: number) => void,
  x1: number, y1: number, rxIn: number, ryIn: number, phiDeg: number, large: number, sweep: number, x2: number, y2: number,
) {
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (!rx || !ry || (x1 === x2 && y1 === y2)) return push(x2, y2);
  const phi = phiDeg * Math.PI / 180;
  const [cos, sin] = [Math.cos(phi), Math.sin(phi)];
  const [dx, dy] = [(x1 - x2) / 2, (y1 - y2) / 2];
  const [x1p, y1p] = [cos * dx + sin * dy, -sin * dx + cos * dy];
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) {
    const s = Math.sqrt(lam);
    rx *= s;
    ry *= s;
  }
  const [rx2, ry2, x1p2, y1p2] = [rx * rx, ry * ry, x1p * x1p, y1p * y1p];
  const den = rx2 * y1p2 + ry2 * x1p2;
  const coef = (large === sweep ? -1 : 1) * Math.sqrt(den ? Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2) / den : 0);
  const [cxp, cyp] = [coef * (rx * y1p / ry), coef * (-ry * x1p / rx)];
  const [cx, cy] = [cos * cxp - sin * cyp + (x1 + x2) / 2, sin * cxp + cos * cyp + (y1 + y2) / 2];
  const angle = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  if (sweep && dt < 0) dt += 2 * Math.PI;
  const steps = Math.max(16, Math.ceil(Math.abs(dt) / (Math.PI / 24)));
  for (let i = 1; i <= steps; i++) {
    const t = t1 + dt * i / steps;
    push(cx + cos * rx * Math.cos(t) - sin * ry * Math.sin(t), cy + sin * rx * Math.cos(t) + cos * ry * Math.sin(t));
  }
}

export function sampleSvgPath(input: string) {
  const d = sanitizeStreamingSvgPath(input);
  if (!d) return;
  const segments: Segment[] = [];
  let [cx, cy, sx, sy, cpx, cpy, qpx, qpy, total] = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  let first: Point | undefined;
  let pos = 0;
  let cmd = '';
  let prev = '';
  const numRe = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
  const skip = () => { while (pos < d.length && /[\s,]/.test(d[pos]!)) pos++; };
  const push = (x: number, y: number) => {
    const len = Math.hypot(x - cx, y - cy);
    if (len > 0) {
      segments.push({ x0: cx, y0: cy, x1: x, y1: y, len, acc: total });
      total += len;
    }
    cx = x;
    cy = y;
  };
  while (pos < d.length) {
    skip();
    if (pos >= d.length) break;
    const ch = d[pos]!;
    if (Object.hasOwn(PATH_ARITY, ch.toUpperCase())) {
      cmd = ch;
      pos++;
    }
    const upper = cmd.toUpperCase();
    const rel = cmd !== upper;
    const arity = PATH_ARITY[upper]!;
    const vals: number[] = [];
    for (let i = 0; i < arity; i++) {
      skip();
      if (upper === 'A' && (i === 3 || i === 4)) {
        vals.push(Number(d[pos++]));
        continue;
      }
      numRe.lastIndex = pos;
      const m = numRe.exec(d);
      if (!m) break;
      vals.push(Number(m[0]));
      pos = numRe.lastIndex;
    }
    if (vals.length < arity) break;
    const ax = (v: number) => (rel ? cx + v : v);
    const ay = (v: number) => (rel ? cy + v : v);
    if (upper === 'M') {
      cx = ax(vals[0]!);
      cy = ay(vals[1]!);
      sx = cx;
      sy = cy;
      first ??= [cx, cy];
      cmd = rel ? 'l' : 'L';
    } else if (upper === 'L') push(ax(vals[0]!), ay(vals[1]!));
    else if (upper === 'H') push(ax(vals[0]!), cy);
    else if (upper === 'V') push(cx, ay(vals[0]!));
    else if (upper === 'Z') push(sx, sy);
    else if (upper === 'Q' || upper === 'T') {
      const [x1, y1] = upper === 'Q' ? [ax(vals[0]!), ay(vals[1]!)]
        : prev === 'Q' || prev === 'T' ? [2 * cx - qpx, 2 * cy - qpy] : [cx, cy];
      const [x2, y2] = upper === 'Q' ? [ax(vals[2]!), ay(vals[3]!)] : [ax(vals[0]!), ay(vals[1]!)];
      const [x0, y0] = [cx, cy];
      for (let i = 1; i <= 16; i++) {
        const t = i / 16;
        const u = 1 - t;
        push(u * u * x0 + 2 * u * t * x1 + t * t * x2, u * u * y0 + 2 * u * t * y1 + t * t * y2);
      }
      qpx = x1;
      qpy = y1;
    } else if (upper === 'C' || upper === 'S') {
      const [x1, y1] = upper === 'C' ? [ax(vals[0]!), ay(vals[1]!)]
        : prev === 'C' || prev === 'S' ? [2 * cx - cpx, 2 * cy - cpy] : [cx, cy];
      const [x2, y2, x3, y3] = upper === 'C'
        ? [ax(vals[2]!), ay(vals[3]!), ax(vals[4]!), ay(vals[5]!)]
        : [ax(vals[0]!), ay(vals[1]!), ax(vals[2]!), ay(vals[3]!)];
      const [x0, y0] = [cx, cy];
      for (let i = 1; i <= 16; i++) {
        const t = i / 16;
        const u = 1 - t;
        push(u ** 3 * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t ** 3 * x3,
          u ** 3 * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t ** 3 * y3);
      }
      cpx = x2;
      cpy = y2;
    } else if (upper === 'A') {
      appendArc(push, cx, cy, vals[0]!, vals[1]!, vals[2]!, vals[3]!, vals[4]!, ax(vals[5]!), ay(vals[6]!));
    }
    prev = upper;
  }
  if (!first) return;
  return {
    segments,
    at(t: number) {
      const clamped = Math.max(0, Math.min(1, t));
      if (!total) return { x: first[0], y: first[1] };
      const dist = clamped * total;
      const seg = segments.find(s => dist <= s.acc + s.len) ?? segments[segments.length - 1]!;
      const u = seg.len ? Math.max(0, Math.min(1, (dist - seg.acc) / seg.len)) : 0;
      return { x: seg.x0 + (seg.x1 - seg.x0) * u, y: seg.y0 + (seg.y1 - seg.y0) * u };
    },
    nearestT(p: { x: number; y: number }) {
      if (!total) return 0;
      let [bestDist, bestT] = [Infinity, 0];
      for (const s of segments) {
        const [dx, dy] = [s.x1 - s.x0, s.y1 - s.y0];
        const u = Math.max(0, Math.min(1, ((p.x - s.x0) * dx + (p.y - s.y0) * dy) / (s.len * s.len)));
        const d2 = Math.hypot(p.x - (s.x0 + dx * u), p.y - (s.y0 + dy * u));
        if (d2 < bestDist) {
          bestDist = d2;
          bestT = (s.acc + u * s.len) / total;
        }
      }
      return bestT;
    },
  };
}
