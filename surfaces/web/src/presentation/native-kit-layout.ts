import { isRecord, type AnnotatedTextNodeV2, type ArtifactPreset, type GraphNodeV2 } from '@mangekyo/contracts/presentation';

type GraphItem = GraphNodeV2['nodes'][number];

export function isPresetActive(preset: ArtifactPreset, state: Readonly<Record<string, unknown>>): boolean {
  const entries = Object.entries(preset.values);
  return entries.length > 0 && entries.every(([key, expected]) => {
    if (!Object.hasOwn(state, key)) return false;
    const actual = state[key];
    return typeof expected === 'number' && typeof actual === 'number'
      ? Number.isFinite(actual) && Math.abs(actual - expected) <= 1e-6 : actual === expected;
  });
}

export function formatTick(value: number): string {
  if (!Number.isFinite(value)) return '';
  if (Math.abs(value) < 1e-9) return '0';
  const abs = Math.abs(value);
  return abs >= 1000 || abs < 0.01 ? value.toExponential(1) : Number(value.toFixed(2)).toString();
}

export function buildAxisTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || count < 2) return [];
  if (Math.abs(max - min) < 1e-9) return [min];
  return Array.from({ length: count }, (_, i) => min + ((max - min) * i) / (count - 1));
}

function parsePointPair(item: unknown, allowObject: boolean): [number, number] | null {
  const pair = Array.isArray(item) && item.length >= 2
    ? [Number(item[0]), Number(item[1])]
    : allowObject && isRecord(item) ? [Number(item.x), Number(item.y)] : null;
  return pair && Number.isFinite(pair[0]) && Number.isFinite(pair[1]) ? [pair[0]!, pair[1]!] : null;
}

const collectPairs = (items: readonly unknown[], allowObject: boolean): [number, number][] =>
  items.flatMap(item => {
    const p = parsePointPair(item, allowObject);
    return p ? [p] : [];
  });

function extractPointPairs(raw: unknown): [number, number][] {
  if (Array.isArray(raw)) return collectPairs(raw, true);
  if (!isRecord(raw)) return [];
  if (Array.isArray(raw.points)) return extractPointPairs(raw.points);
  if (Array.isArray(raw.data)) return extractPointPairs(raw.data);
  if (Array.isArray(raw.x) && Array.isArray(raw.y)) {
    const xs = raw.x;
    const ys = raw.y;
    const len = Math.min(xs.length, ys.length);
    return collectPairs(Array.from({ length: len }, (_, i) => [xs[i], ys[i]]), false);
  }
  if (Array.isArray(raw.series)) {
    for (const entry of raw.series) {
      const pts = extractPointPairs(entry);
      if (pts.length) return pts;
    }
  }
  return [];
}

export function resolveFieldRefPoints(
  fieldRef: string, seriesId: string, calcSnapshots?: Readonly<Record<string, unknown>>,
): [number, number][] {
  if (!calcSnapshots || !fieldRef) return [];
  let target: unknown = Object.hasOwn(calcSnapshots, fieldRef) ? calcSnapshots[fieldRef] : undefined;
  if (target === undefined && fieldRef.includes('.')) {
    let cursor: unknown = calcSnapshots;
    for (const part of fieldRef.split('.')) {
      if (isRecord(cursor) && Object.hasOwn(cursor, part)) cursor = cursor[part];
      else if (Array.isArray(cursor) && /^\d+$/.test(part)) cursor = cursor[Number(part)];
      else {
        cursor = undefined;
        break;
      }
    }
    target = cursor;
  }
  if (isRecord(target) && Array.isArray(target.series)) {
    const matched = target.series.find(entry => isRecord(entry) && entry.id === seriesId);
    const pts = matched ? extractPointPairs(matched) : [];
    if (pts.length) return pts;
  }
  return extractPointPairs(target);
}

export const readSketchPoints = (raw: unknown): [number, number][] =>
  Array.isArray(raw) ? collectPairs(raw, false).slice(0, 6) : [];

export function graphEdgeGeometry(from: { x: number; y: number }, to: { x: number; y: number }) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return null;
  const t = Math.min(0.45, 1 / Math.max(Math.abs(dx) / 66, Math.abs(dy) / 22));
  const [x1, y1, x2, y2] = [from.x + dx * t, from.y + dy * t, to.x - dx * t, to.y - dy * t];
  const flip = dx / dist > 0 || (dx === 0 && -dy / dist < 0) ? -1 : 1;
  return { x1, y1, x2, y2, lx: (x1 + x2) / 2 + (-dy / dist) * flip * 11, ly: (y1 + y2) / 2 + (dx / dist) * flip * 11 };
}

function buildAdjacency(node: GraphNodeV2) {
  const indeg = new Map(node.nodes.map(n => [n.id, 0]));
  const out = new Map(node.nodes.map(n => [n.id, [] as string[]]));
  for (const e of node.edges) {
    if (!out.has(e.from) || !indeg.has(e.to)) continue;
    out.get(e.from)!.push(e.to);
    indeg.set(e.to, indeg.get(e.to)! + 1);
  }
  return { indeg, out };
}

function bfsFillLevels(
  pool: readonly GraphItem[], out: ReadonlyMap<string, string[]>,
  seeds: readonly string[], baseLv: number, level: Map<string, number>,
) {
  const bfs = [...seeds];
  for (const id of seeds) level.set(id, baseLv);
  for (let head = 0; head < bfs.length; head++) {
    const curr = bfs[head]!;
    const nextLv = (level.get(curr) ?? baseLv) + 1;
    for (const next of out.get(curr) ?? []) {
      if (!level.has(next)) {
        level.set(next, nextLv);
        bfs.push(next);
      }
    }
    if (head + 1 === bfs.length) {
      const missed = pool.find(n => !level.has(n.id));
      if (missed) {
        level.set(missed.id, baseLv);
        bfs.push(missed.id);
      }
    }
  }
}

function groupByLevel(nodes: readonly GraphItem[], level: ReadonlyMap<string, number>) {
  const groups = new Map<number, GraphItem[]>();
  for (const n of nodes) {
    const lv = level.get(n.id) ?? 0;
    const arr = groups.get(lv);
    if (arr) arr.push(n);
    else groups.set(lv, [n]);
  }
  return groups;
}

function layoutLayered(node: GraphNodeV2, vertical: boolean) {
  const { indeg, out } = buildAdjacency(node);
  const roots = node.nodes.filter(n => indeg.get(n.id) === 0).map(n => n.id);
  const level = new Map<string, number>();
  if (vertical) {
    const seeds = roots.length ? roots : node.nodes.length ? [node.nodes[0]!.id] : [];
    bfsFillLevels(node.nodes, out, seeds, 0, level);
  } else {
    const queue = [...roots];
    for (const id of queue) level.set(id, 0);
    for (let head = 0; head < queue.length; head++) {
      const curr = queue[head]!;
      const nextLv = (level.get(curr) ?? 0) + 1;
      for (const next of out.get(curr) ?? []) {
        level.set(next, Math.max(level.get(next) ?? 0, nextLv));
        const deg = indeg.get(next)! - 1;
        indeg.set(next, deg);
        if (deg === 0) queue.push(next);
      }
    }
    // Cycle-safe fallback: assign unvisited nodes incrementally via BFS rather than piling at lv=0.
    const remaining = node.nodes.filter(n => !level.has(n.id));
    if (remaining.length) bfsFillLevels(remaining, out, [remaining[0]!.id], level.size ? Math.max(...level.values()) + 1 : 0, level);
  }
  const layers = groupByLevel(node.nodes, level);
  const maxLv = Math.max(0, ...layers.keys());
  const maxBand = Math.max(1, ...[...layers.values()].map(a => a.length));
  const W = vertical ? Math.max(380, maxBand * 164 + 40) : Math.max(360, (maxLv + 1) * 196);
  const H = vertical ? Math.max(160, (maxLv + 1) * 92 + 32) : Math.max(140, maxBand * 74 + 32);
  const coords = new Map<string, { x: number; y: number }>();
  for (const [lv, arr] of layers) {
    if (vertical) {
      const y = maxLv === 0 ? H / 2 : 52 + lv * ((H - 104) / maxLv);
      arr.forEach((item, idx) => coords.set(item.id, { x: ((idx + 1) * W) / (arr.length + 1), y }));
    } else {
      const x = maxLv === 0 ? W / 2 : 86 + lv * ((W - 172) / maxLv);
      arr.forEach((item, idx) => coords.set(item.id, { x, y: ((idx + 1) * H) / (arr.length + 1) }));
    }
  }
  return { W, H, coords };
}

function layoutForce(node: GraphNodeV2) {
  const count = node.nodes.length;
  const W = Math.max(420, Math.min(820, 260 + count * 48));
  const H = Math.max(260, Math.min(540, 180 + count * 34));
  const [cx, cy, rx, ry] = [W / 2, H / 2, Math.max(80, W * 0.34), Math.max(60, H * 0.34)];
  const ids = node.nodes.map(n => n.id);
  const indexById = new Map(ids.map((id, i) => [id, i]));
  const pos = ids.map((_, i) => {
    if (count <= 1) return { x: cx, y: cy };
    const angle = (2 * Math.PI * i) / count - Math.PI / 2;
    return { x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry };
  });
  const validEdges = node.edges
    .map(e => [indexById.get(e.from), indexById.get(e.to)] as const)
    .filter((pair): pair is readonly [number, number] => pair[0] !== undefined && pair[1] !== undefined && pair[0] !== pair[1]);

  const springLen = 156;
  for (let step = 0; step < 40; step++) {
    const disp = ids.map(() => ({ x: 0, y: 0 }));
    const addForce = (i: number, j: number, fx: number, fy: number) => {
      disp[i]!.x += fx;
      disp[i]!.y += fy;
      disp[j]!.x -= fx;
      disp[j]!.y -= fy;
    };
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        const dx = pos[i]!.x - pos[j]!.x;
        const dy = pos[i]!.y - pos[j]!.y;
        const dist = Math.hypot(dx, dy) || 0.5;
        const force = ((springLen * springLen) / (dist * dist)) * 14 + (Math.abs(dx) < 144 && Math.abs(dy) < 54 ? 22 : 0);
        addForce(i, j, (dx / dist) * force, (dy / dist) * force);
      }
    }
    for (const [u, v] of validEdges) {
      const dx = pos[v]!.x - pos[u]!.x;
      const dy = pos[v]!.y - pos[u]!.y;
      const dist = Math.hypot(dx, dy) || 0.5;
      const pull = ((dist - springLen) * 0.08) / dist;
      addForce(u, v, dx * pull, dy * pull);
    }
    const maxStep = Math.max(4, 28 * (1 - step / 44));
    for (let i = 0; i < count; i++) {
      disp[i]!.x += (cx - pos[i]!.x) * 0.03;
      disp[i]!.y += (cy - pos[i]!.y) * 0.03;
      const mag = Math.hypot(disp[i]!.x, disp[i]!.y) || 1;
      const move = Math.min(maxStep, mag);
      pos[i]!.x = Math.min(W - 76, Math.max(76, pos[i]!.x + (disp[i]!.x / mag) * move));
      pos[i]!.y = Math.min(H - 34, Math.max(34, pos[i]!.y + (disp[i]!.y / mag) * move));
    }
  }
  return { W, H, coords: new Map(ids.map((id, i) => [id, pos[i]!])) };
}

export const layoutGraph = (node: GraphNodeV2) =>
  node.layout === 'force' ? layoutForce(node) : layoutLayered(node, node.layout === 'tree');

export type AnnotatedPiece = { readonly key: string; readonly text: string; readonly span?: AnnotatedTextNodeV2['segments'][number] };

export function sliceAnnotatedParagraph(
  text: string, pIdx: number, paragraphOffset: number, totalParagraphs: number, segments: AnnotatedTextNodeV2['segments'],
): AnnotatedPiece[] {
  const pEnd = paragraphOffset + text.length;
  const offsetRanges: Array<{ start: number; end: number; span: AnnotatedTextNodeV2['segments'][number] }> = [];
  const usedIds = new Set<string>();
  for (const seg of segments) {
    if (typeof seg.start !== 'number' || typeof seg.end !== 'number' || seg.end <= seg.start) continue;
    const isLocal = seg.start >= 0 && seg.end <= text.length &&
      (totalParagraphs === 1 || (seg.text ? text.slice(seg.start, seg.end) === seg.text : pIdx === 0));
    const start = isLocal ? seg.start : seg.start >= paragraphOffset && seg.end <= pEnd ? seg.start - paragraphOffset : -1;
    const end = isLocal ? seg.end : seg.start >= paragraphOffset && seg.end <= pEnd ? seg.end - paragraphOffset : -1;
    if (start >= 0 && end > start) {
      offsetRanges.push({ start, end, span: seg });
      usedIds.add(seg.spanId);
    }
  }
  offsetRanges.sort((a, b) => a.start - b.start || a.end - b.end);
  let pieces: AnnotatedPiece[] = [];
  let cursor = 0;
  for (const r of offsetRanges) {
    if (r.start < cursor) continue;
    if (r.start > cursor) pieces.push({ key: `p-${pIdx}-pre-${cursor}`, text: text.slice(cursor, r.start) });
    pieces.push({ key: `p-${pIdx}-${r.span.spanId}-${r.start}`, text: text.slice(r.start, r.end), span: r.span });
    cursor = r.end;
  }
  if (cursor < text.length || !pieces.length) pieces.push({ key: `p-${pIdx}-tail-${cursor}`, text: text.slice(cursor) });
  for (const seg of segments) {
    if (usedIds.has(seg.spanId) || !seg.text) continue;
    pieces = pieces.flatMap(piece => {
      if (piece.span || !piece.text.includes(seg.text!)) return [piece];
      const idx = piece.text.indexOf(seg.text!);
      const tail = piece.text.slice(idx + seg.text!.length);
      return [
        ...(idx > 0 ? [{ key: `${piece.key}-pre`, text: piece.text.slice(0, idx) }] : []),
        { key: `${piece.key}-${seg.spanId}`, text: seg.text!, span: seg },
        ...(tail ? [{ key: `${piece.key}-post`, text: tail }] : []),
      ];
    });
  }
  return pieces;
}

export function scrubStepFor(value: number): number {
  const abs = Math.abs(value);
  return abs > 0 && abs < 1 ? 0.05 : abs < 10 && !Number.isInteger(value) ? 0.1 : abs < 20 ? 0.5 : 1;
}

export const roundScrubValue = (value: number, step: number): number =>
  Number(value.toFixed(step < 0.1 ? 2 : step < 1 ? 1 : 0));

export function formatReactiveScalar(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return Number(value.toFixed(3)).toString();
  if (typeof value === 'boolean') return value ? '是' : '否';
  return typeof value === 'string' ? value : '';
}
