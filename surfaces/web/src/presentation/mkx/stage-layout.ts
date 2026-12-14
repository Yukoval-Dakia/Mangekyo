import type { MkxAttribute, MkxElement } from '@mangekyo/contracts/presentation';
import type { AxisLabel } from './axes.tsx';
import { listValues, numeric, raw, type Values } from './bindings.ts';
import { applyMatrix, invertMatrix, mulMatrix, sampleSvgPath, type Matrix } from './drawing.ts';
import { clamp, type Box } from './MkxDrag.tsx';

type Point = Pick<Box, 'x' | 'y'>;
type Edge = { start: Point; end: Point; control?: Point; movable?: boolean };
type Shape = {
  bounds: Box;
  movable?: boolean;
  hit?: (direction: Point) => Point;
  along?: (t: number) => Point;
};
export type Scope = Map<string, () => Shape | undefined>;
type Frame = {
  attrs: MkxElement['attrs'];
  vars: Values;
  matrix: Matrix;
  scopes: Scope[];
  map: (x: number, y: number) => Point;
};

const delta = (a: Point, b: Point) => ({ x: b.x - a.x, y: b.y - a.y });
const length = (p: Point) => Math.hypot(p.x, p.y);
const shift = (p: Point, v: Point, t = 1) => ({ x: p.x + t * v.x, y: p.y + t * v.y });
const center = (b: Box) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
function normal(v: Point) {
  const size = length(v);
  return size ? { x: v.y / size, y: -v.x / size } : { x: 0, y: -1 };
}
const finite = (p: Point) => Number.isFinite(p.x) && Number.isFinite(p.y);

function bounds(points: Point[]): Box {
  const xs = points.map(p => p.x);
  const ys = points.map(p => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function boundary(shape: Shape, direction: Point) {
  if (shape.hit) return shape.hit(direction);
  const b = shape.bounds;
  const scale = Math.min(direction.x ? b.width / Math.abs(direction.x) : Infinity,
    direction.y ? b.height / Math.abs(direction.y) : Infinity);
  return shift(center(b), direction, Number.isFinite(scale) ? scale / 2 : 0);
}

function hitSegments(origin: Point, segments: { a: Point; b: Point }[], points: Point[], direction: Point) {
  const cross = (a: Point, b: Point) => a.x * b.y - a.y * b.x;
  let farthest = -1;
  for (const s of segments) {
    const edge = delta(s.a, s.b);
    const offset = delta(origin, s.a);
    const det = cross(direction, edge);
    if (det) {
      const t = cross(offset, edge) / det;
      const u = cross(offset, direction) / det;
      if (t >= 0 && u >= 0 && u <= 1) farthest = Math.max(farthest, t);
    }
  }
  if (farthest >= 0) return shift(origin, direction, farthest);
  let best = points[0] ?? origin;
  let score = -Infinity;
  for (const pt of points) {
    const dot = pt.x * direction.x + pt.y * direction.y;
    if (dot > score) {
      score = dot;
      best = pt;
    }
  }
  return best;
}

function polygon(points: Point[]): Shape {
  const box = bounds(points);
  const origin = center(box);
  const segments = points.map((b, i) => ({ a: points[i ? i - 1 : points.length - 1]!, b }));
  return {
    bounds: box,
    hit: direction => hitSegments(origin, segments, points, direction),
  };
}

function ellipse(matrix: Matrix, p: Point, rx: number, ry: number): Shape {
  const origin = applyMatrix(matrix, p);
  const dx = Math.hypot(matrix[0] * rx, matrix[2] * ry);
  const dy = Math.hypot(matrix[1] * rx, matrix[3] * ry);
  const inverse = invertMatrix(matrix);
  return {
    bounds: { x: origin.x - dx, y: origin.y - dy, width: dx * 2, height: dy * 2 },
    hit(direction) {
      if (!inverse || !rx || !ry) return origin;
      const v = delta(p, applyMatrix(inverse, shift(origin, direction)));
      const scale = Math.hypot(v.x / rx, v.y / ry);
      return scale ? shift(origin, direction, 1 / scale) : origin;
    },
  };
}

function roundedRect(matrix: Matrix, box: Box, rx: number, ry: number): Shape {
  const c = center(box);
  const hw = box.width / 2;
  const hh = box.height / 2;
  const crx = Math.min(hw, rx);
  const cry = Math.min(hh, ry);
  const iw = hw - crx;
  const ih = hh - cry;
  const origin = applyMatrix(matrix, c);
  const dx = Math.abs(matrix[0]) * iw + Math.abs(matrix[2]) * ih + Math.hypot(matrix[0] * crx, matrix[2] * cry);
  const dy = Math.abs(matrix[1]) * iw + Math.abs(matrix[3]) * ih + Math.hypot(matrix[1] * crx, matrix[3] * cry);
  const inverse = invertMatrix(matrix);
  return {
    bounds: { x: origin.x - dx, y: origin.y - dy, width: dx * 2, height: dy * 2 },
    hit(direction) {
      if (!inverse || !hw || !hh) return origin;
      const v = delta(c, applyMatrix(inverse, shift(origin, direction)));
      const vx = Math.abs(v.x);
      const vy = Math.abs(v.y);
      if (!vx && !vy) return origin;
      const tBox = Math.min(vx ? hw / vx : Infinity, vy ? hh / vy : Infinity);
      if (tBox * vx <= iw || tBox * vy <= ih) return shift(origin, direction, tBox);
      const ax = vx / crx;
      const ay = vy / cry;
      const bx = iw / crx;
      const by = ih / cry;
      const A = ax * ax + ay * ay;
      const B = ax * bx + ay * by;
      const C = bx * bx + by * by - 1;
      return shift(origin, direction, (B + Math.sqrt(Math.max(0, B * B - A * C))) / A);
    },
  };
}

function polyline(segments: { a: Point; b: Point }[], fallback: Point): Shape {
  const points = segments.length ? segments.flatMap(s => [s.a, s.b]) : [fallback];
  const box = bounds(points);
  const origin = center(box);
  let total = 0;
  const runs = segments.map(s => {
    const len = length(delta(s.a, s.b));
    const run = { ...s, len, acc: total };
    total += len;
    return run;
  });
  const along = (t: number) => {
    if (!total) return points[0]!;
    const dist = clamp(t, 0, 1) * total;
    const run = runs.find(r => dist <= r.acc + r.len) ?? runs[runs.length - 1]!;
    return shift(run.a, delta(run.a, run.b), run.len ? clamp((dist - run.acc) / run.len, 0, 1) : 0);
  };
  return {
    bounds: box,
    along,
    hit: direction => hitSegments(origin, segments, points, direction),
  };
}

function edgeShape({ start, end, control, movable }: Edge): Shape {
  const along = (t: number) => {
    if (!control) return shift(start, delta(start, end), t);
    const a = shift(start, delta(start, control), t);
    const b = shift(control, delta(control, end), t);
    return shift(a, delta(a, b), t);
  };
  const points = [start, end];
  if (control) {
    for (const k of ['x', 'y'] as const) {
      const t = (start[k] - control[k]) / (start[k] - 2 * control[k] + end[k]);
      if (t > 0 && t < 1) points.push(along(t));
    }
  }
  const box = bounds(points);
  const origin = center(box);
  const samples = control ? Array.from({ length: 17 }, (_, i) => along(i / 16)) : [start, end];
  const segments = samples.slice(1).map((b, i) => ({ a: samples[i]!, b }));
  return {
    bounds: box,
    along,
    movable: Boolean(movable),
    hit: direction => hitSegments(origin, segments, samples, direction),
  };
}

function resolve(frame: Frame, attr: MkxAttribute | undefined) {
  const id = raw(attr).replace(/^#/, '');
  for (const scope of frame.scopes) {
    const read = scope.get(id);
    if (read) return read();
  }
  // An outer label may name a repeated shape, but hidden siblings must not borrow a prior iteration's geometry.
  return frame.scopes[0]?.get('#' + id)?.();
}

function connect(frame: Frame): Edge | undefined {
  const { attrs: a, vars, map, matrix } = frame;
  const from = resolve(frame, a.from);
  const to = resolve(frame, a.to);
  const linked = from && to;
  if (!linked && (a.from || a.to) && ![a.x1, a.y1, a.x2, a.y2].every(v => v !== undefined)) return;
  const start = linked ? center(from.bounds) : applyMatrix(matrix, map(numeric(a.x1, vars), numeric(a.y1, vars)));
  const end = linked ? center(to.bounds) : applyMatrix(matrix, map(numeric(a.x2, vars), numeric(a.y2, vars)));
  const v = delta(start, end);
  const bend = numeric(a.bend, vars);
  const control = bend ? shift(shift(start, v, 0.5), normal(v), -bend) : undefined;
  const p = linked ? boundary(from, delta(start, control ?? end)) : start;
  const q = linked ? boundary(to, delta(end, control ?? start)) : end;
  const shorten = raw(a.shorten).trimStart().startsWith('[') ? listValues(a.shorten, vars) : [numeric(a.shorten, vars)];
  const [left = 0, right = left] = shorten.map(n => Number.isFinite(n) ? Math.max(0, n) : 0);
  const first = delta(p, control ?? q);
  const last = delta(q, control ?? p);
  // A straight segment shares its available length. Curved ends must each stop before the control point.
  const scale = !control && left + right > 0 ? Math.min(1, length(first) / (left + right)) : 1;
  const trim = (d: Point, n: number) => Math.min(1, n * scale / (length(d) || 1));
  const edge = { start: shift(p, first, trim(first, left)), end: shift(q, last, trim(last, right)) };
  if (!finite(edge.start) || !finite(edge.end) || (control && !finite(control))) return;
  const movable = Boolean(linked && (from.movable || to.movable));
  return control ? { ...edge, control, movable } : { ...edge, movable };
}

// Match --type-body-sm in tokens.css. The SVG y coordinate is the alphabetic baseline.
const fontSize = 13.5;
function textBox(value: string, anchor: string, matrix: Matrix) {
  let width = 0;
  for (const char of value) width += (char.codePointAt(0)! < 128 ? 0.58 : 1) * fontSize;
  const x = anchor === 'middle' ? -width / 2 : anchor === 'end' ? -width : 0;
  const corners = [x, x + width].flatMap(x => [{ x, y: -0.95 * fontSize }, { x, y: 0.25 * fontSize }]);
  const origin = applyMatrix(matrix, { x: 0, y: 0 });
  return bounds(corners.map(p => delta(origin, applyMatrix(matrix, p))));
}

function constrain(b: Box, view: Box): Box {
  function axis(pos: number, size: number, start: number, span: number) {
    const margin = Math.min(8, span / 3);
    return size + 2 * margin > span ? start + (span - size) / 2 : clamp(pos, start + margin, start + span - margin - size);
  }
  return { ...b, x: axis(b.x, b.width, view.x, view.width), y: axis(b.y, b.height, view.y, view.height) };
}

function overlap(a: Box, b: Box) {
  const dx = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const dy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.max(0, dx) * Math.max(0, dy);
}

function separate(fixed: Box[], moving: Box[], view: Box) {
  const boxes = [...fixed, ...moving];
  let moved = false;
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (let i = fixed.length; i < boxes.length; i++) {
      const a = boxes[i]!;
      // Earlier labels have priority. Compare all four exits together to avoid bouncing between neighbors.
      const prior = boxes.slice(0, i);
      const hits = prior.filter(b => overlap(a, b));
      if (!hits.length) continue;
      const moves = [
        { ...a, y: Math.min(...hits.map(b => b.y)) - a.height - 2 },
        { ...a, y: Math.max(...hits.map(b => b.y + b.height)) + 2 },
        { ...a, x: Math.max(...hits.map(b => b.x + b.width)) + 2 },
        { ...a, x: Math.min(...hits.map(b => b.x)) - a.width - 2 },
      ].map(m => constrain(m, view)).filter(m => hits.every(b => !overlap(m, b)));
      const ranked = moves.map(m => ({
        box: m, distance: length(delta(a, m)), conflicts: prior.reduce((sum, b) => sum + overlap(m, b), 0),
      }));
      const best = ranked.sort((l, r) => l.conflicts - r.conflicts || l.distance - r.distance)[0];
      if (!best) continue;
      Object.assign(a, best.box);
      changed = true;
      moved = true;
    }
    if (!changed) break;
  }
  return moved;
}

const sides: Record<string, Point> = {
  top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 }, right: { x: 1, y: 0 }, left: { x: -1, y: 0 },
};

function position(frame: Frame, box: Box, view: Box, obstacles: Box[]): Box {
  const { attrs: a, vars, matrix, map } = frame;
  const path = resolve(frame, a.on)?.along;
  const t = clamp(numeric(a.t, vars, 0.5), 0, 1);
  const target = resolve(frame, a.at);
  const [x = numeric(a.x, vars), y = numeric(a.y, vars)] = raw(a.at).trimStart().startsWith('[') ? listValues(a.at, vars) : [];
  const fallback = applyMatrix(matrix, map(x, y));
  const offset = numeric(a.offset, vars, path ? 8 : 6);
  const side = raw(a.side);
  function candidate(v: Point) {
    const contact = path ? path(t) : target ? boundary(target, v) : fallback;
    const distance = path ? offset : offset + (Math.abs(v.x) * box.width + Math.abs(v.y) * box.height) / 2;
    const mid = shift(finite(contact) ? contact : center(view), v, distance);
    const proposed = { ...box, x: mid.x - box.width / 2, y: mid.y - box.height / 2 };
    const placed = constrain(proposed, view);
    const conflicts = side === 'auto' ? obstacles.reduce((sum, obstacle) => sum + overlap(placed, obstacle), 0) : 0;
    return { placed, conflicts, drift: length(delta(proposed, placed)) };
  }
  if (side === 'auto') {
    const options = Object.values(sides).map(candidate);
    return options.sort((a, b) => a.conflicts - b.conflicts || a.drift - b.drift)[0]!.placed;
  }
  const tangent = path && delta(path(Math.max(0, t - 0.0001)), path(Math.min(1, t + 0.0001)));
  return candidate(sides[side] ?? (tangent ? normal(tangent) : sides.top!)).placed;
}

// A Repeat iteration shadows outer IDs. Outside a Repeat, the first visible instance wins.
function register(frame: Frame, read: () => Shape | undefined) {
  const id = raw(frame.attrs.id);
  if (!id) return;
  for (const [depth, scope] of frame.scopes.entries()) {
    const key = depth === 0 ? id : '#' + id;
    if (!scope.has(key)) scope.set(key, read);
  }
}

export function stageLayout(view: Box) {
  const fixed: Box[] = [];
  const moving: Box[] = [];
  const obstacles: Box[] = [];
  const pending: { read: () => Shape | undefined; refresh: () => boolean }[] = [];
  let epoch = 0;

  function obstacle(frame: Frame, shape: Shape) {
    obstacles.push(shape.bounds);
    register(frame, () => shape);
  }

  return {
    ellipse(frame: Frame, p: Point, rx: number, ry: number) {
      obstacle(frame, ellipse(frame.matrix, p, rx, ry));
    },
    roundedRect(frame: Frame, box: Box, rx: number, ry: number) {
      obstacle(frame, roundedRect(frame.matrix, box, rx, ry));
    },
    polygon(frame: Frame, points: Point[]) {
      if (points.length) obstacle(frame, polygon(points.map(p => applyMatrix(frame.matrix, p))));
    },
    path(frame: Frame, d: string, localMatrix?: Matrix) {
      if (!frame.attrs.id) return;
      const track = sampleSvgPath(d);
      if (!track) return;
      const m = localMatrix ? mulMatrix(frame.matrix, localMatrix) : frame.matrix;
      const segments = track.segments.map(s => ({
        a: applyMatrix(m, { x: s.x0, y: s.y0 }),
        b: applyMatrix(m, { x: s.x1, y: s.y1 }),
      }));
      const shape = polyline(segments, applyMatrix(m, track.at(0)));
      register(frame, () => shape);
    },
    edge(frame: Frame): () => Edge | undefined {
      let resolving = false;
      let cached: Edge | undefined;
      let cachedEpoch = -1;
      function read() {
        if (resolving) return;
        if (cachedEpoch !== epoch) {
          resolving = true;
          cached = connect(frame);
          cachedEpoch = epoch;
          resolving = false;
        }
        return cached;
      }
      register(frame, () => {
        const edge = read();
        return edge && edgeShape(edge);
      });
      const { attrs: a, vars, map } = frame;
      if (!a.from && !a.to && !a.bend && !a.shorten) {
        const start = map(numeric(a.x1, vars), numeric(a.y1, vars));
        const end = map(numeric(a.x2, vars), numeric(a.y2, vars));
        return () => ({ start, end });
      }
      return () => {
        const edge = read();
        const inverse = invertMatrix(frame.matrix);
        if (!edge || !inverse) return;
        const start = applyMatrix(inverse, edge.start);
        const end = applyMatrix(inverse, edge.end);
        const control = edge.control && applyMatrix(inverse, edge.control);
        if (!finite(start) || !finite(end) || (control && !finite(control))) return;
        return control ? { start, end, control } : { start, end };
      };
    },
    axisLabel(matrix: Matrix, { x, y, dyEm = 0, textAnchor, value }: AxisLabel) {
      if (!value.trim()) return;
      const box = textBox(value, textAnchor, matrix);
      const baseline = applyMatrix(matrix, { x, y: y + dyEm * fontSize });
      const placed = { ...box, ...shift(box, baseline) };
      fixed.push(placed);
      obstacles.push(placed);
    },
    label(frame: Frame, value: string, anchor: string): () => Point {
      const { attrs: a, map, vars, matrix } = frame;
      const local = map(numeric(a.x, vars), numeric(a.y, vars));
      const box = textBox(value, anchor, matrix);
      const movable = a.at !== undefined || a.on !== undefined || a.side === 'auto';
      let placed: Box | undefined;
      let base: Box | undefined;
      let resolving = false;
      function read() {
        if (resolving) return;
        if (!placed) {
          resolving = true;
          base = movable ? position(frame, box, view, obstacles) : { ...box, ...shift(box, applyMatrix(matrix, local)) };
          placed = { ...base };
          (movable ? moving : fixed).push(placed);
          obstacles.push(placed);
          resolving = false;
        }
        return { bounds: placed, movable };
      }
      function refresh() {
        if (!placed || !base || !movable || !(resolve(frame, a.on)?.movable || resolve(frame, a.at)?.movable)) return false;
        const next = position(frame, box, view, obstacles.filter(b => b !== placed));
        if (next.x === base.x && next.y === base.y) return false;
        base = next;
        Object.assign(placed, next);
        return true;
      }
      register(frame, read);
      if (movable) pending.push({ read, refresh });
      else read();
      return () => {
        if (!movable || !placed) return local;
        const inverse = invertMatrix(matrix);
        const point = inverse && applyMatrix(inverse, delta(box, placed));
        return point && finite(point) ? point : local;
      };
    },
    settle() {
      for (const item of pending) item.read();
      let dirty = separate(fixed, moving, view);
      for (let round = 0; round < 3 && dirty; round++) {
        epoch++;
        let moved = false;
        for (const item of pending) if (item.refresh()) moved = true;
        if (!moved) break;
        dirty = separate(fixed, moving, view) || moved;
      }
      epoch++;
    },
  };
}
