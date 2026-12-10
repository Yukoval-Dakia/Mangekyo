import { AnchoredPdfError, anchoredPdfMaxPages } from './anchored-pdf.ts';
import { captureInt, captureObject, compact, opt } from './parse.ts';

type Point = { readonly x: number; readonly y: number; readonly t: number; readonly pressure?: number };
type Interval = { readonly kind: 'erase' | 'pause'; readonly start: number; readonly end: number };
type Box = readonly [number, number, number, number];
type HotspotSlot = { readonly slotId: string; readonly itemId?: string; readonly page?: number; readonly bbox: Box };
/** Points use physical PDF points from the top left. Times are milliseconds from trace start. */
export type StrokeTrace = {
  readonly version: 1;
  readonly pages: readonly {
    readonly page: number; readonly intervals: readonly Interval[];
    readonly strokes: readonly { readonly ink: 'black' | 'red' | 'eraser'; readonly points: readonly Point[] }[];
  }[];
};
export type StrokeHotspot = {
  readonly slotId: string; readonly itemId?: string; readonly kind: 'pause' | 'erase';
  readonly durationMs: number; readonly x: number; readonly y: number; readonly count: number; readonly bbox?: Box;
};
const maxTime = 86_400_000;
const check = (ok: unknown, msg: string) => { if (!ok) throw new AnchoredPdfError(msg); };
const finite = (v: unknown, max: number) =>
  (check(typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max, '笔迹轨迹坐标或时间无效。'), v as number);
export function readStrokeTrace(input: unknown): StrokeTrace {
  const { version, pages } = captureObject(input), seen = new Set<number>();
  check(version === 1 && Array.isArray(pages) && pages.length <= anchoredPdfMaxPages, '笔迹轨迹版本或页数无效。');
  let totalPoints = 0;
  return { version: 1, pages: (pages as unknown[]).map(entry => {
    const { page, strokes, intervals } = captureObject(entry), no = captureInt(page, 1, anchoredPdfMaxPages, '轨迹页码');
    const valid = !seen.has(no) && Array.isArray(strokes) && strokes.length <= 2000 && Array.isArray(intervals) && intervals.length <= 1000;
    check(valid, '笔迹轨迹页或笔画数无效。');
    seen.add(no);
    let prior = -1;
    return { page: no, strokes: (strokes as unknown[]).map(value => {
      const { ink, points } = captureObject(value);
      check((ink === 'black' || ink === 'red' || ink === 'eraser') && Array.isArray(points) && points.length, '笔迹轨迹笔画无效。');
      totalPoints += (points as unknown[]).length;
      check(totalPoints <= 32_000, '笔迹轨迹点数过多。');
      return { ink: ink as 'black' | 'red' | 'eraser', points: (points as unknown[]).map(raw => {
        const { x, y, t, pressure } = captureObject(raw), time = finite(t, maxTime);
        check(time >= prior, '笔迹时间须按书写顺序提交。');
        prior = time;
        return compact({ x: finite(x, 2400), y: finite(y, 2400), t: time, pressure: opt(pressure, p => finite(p, 1)) });
      }) };
    }), intervals: (intervals as unknown[]).map(value => {
      const { kind, start, end } = captureObject(value), first = finite(start, maxTime), last = finite(end, maxTime);
      check((kind === 'erase' || kind === 'pause') && first < last, '笔迹时间区间无效。');
      return { kind: kind as 'erase' | 'pause', start: first, end: last };
    }) };
  }) };
}
export function bindPdfStrokeTrace(
  trace: StrokeTrace | undefined, pages: readonly { readonly page: number; readonly width: number; readonly height: number }[],
) {
  for (const entry of trace?.pages ?? []) {
    const sh = pages.find(p => p.page === entry.page);
    check(sh && !entry.strokes.some(s => s.points.some(p => p.x > sh.width || p.y > sh.height)), '笔迹轨迹超出所回传卷面的有效范围。');
  }
}
const r4 = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 1e4) / 1e4;
const mid = (p: readonly Point[]) => ({ x: p.reduce((s, v) => s + v.x, 0) / p.length, y: p.reduce((s, v) => s + v.y, 0) / p.length });
const distBox = (x: number, y: number, [l, t, r, b]: Box) =>
  Math.hypot(x < l ? l - x : x > r ? x - r : 0, y < t ? t - y : y > b ? y - b : 0);
export function summarizeStrokeHotspots(
  trace: StrokeTrace | undefined, slots: readonly HotspotSlot[], size?: { readonly width: number; readonly height: number },
): readonly StrokeHotspot[] {
  if (!trace?.pages.length || !slots.length) return [];
  const map = new Map<string, StrokeHotspot & { sx: number; sy: number }>();
  const record = (ps: readonly HotspotSlot[], kind: 'pause' | 'erase', ms: number, pt?: { x: number; y: number }) => {
    const slot = pt && ps.reduce<{ s?: HotspotSlot; d: number }>((best, s) => {
      const d = distBox(pt.x, pt.y, s.bbox);
      return d < best.d ? { s, d } : best;
    }, { d: 36 }).s;
    if (!slot || !pt) return;
    const [l, t, r, b] = slot.bbox, k = `${slot.itemId ?? ''}#${slot.slotId}#${kind}`;
    const nx = r4((pt.x - l) / Math.max(1, r - l)), ny = r4((pt.y - t) / Math.max(1, b - t)), cur = map.get(k);
    const bbox = size?.width && size.height
      ? [r4(l / size.width), r4(t / size.height), r4(r / size.width), r4(b / size.height)] as const : undefined;
    map.set(k, cur ? { ...cur, durationMs: cur.durationMs + ms, sx: cur.sx + nx, sy: cur.sy + ny, count: cur.count + 1 }
      : compact({ slotId: slot.slotId, itemId: slot.itemId, kind, durationMs: ms, x: nx, y: ny, sx: nx, sy: ny, count: 1, bbox }));
  };
  for (const entry of trace.pages) {
    const ps = slots.filter(s => s.page === undefined || s.page === entry.page);
    if (!ps.length) continue;
    const pts = entry.strokes.flatMap(s => s.points.map(p => ({ ...p, ink: s.ink })));
    const erases = entry.intervals.filter(i => i.kind === 'erase');
    for (const iv of entry.intervals) {
      const ms = Math.round(iv.end - iv.start);
      if (iv.kind === 'pause' && ms <= 2500) continue;
      const win = iv.kind === 'erase' ? pts.filter(p => p.t >= iv.start && p.t <= iv.end) : [], er = win.filter(p => p.ink === 'eraser');
      record(ps, iv.kind, ms, er.length ? mid(er) : win.length ? mid(win)
        : pts.filter(p => p.t <= (iv.kind === 'pause' ? iv.start : iv.end)).at(-1) ?? pts.find(p => p.t >= iv.start) ?? pts[0]);
    }
    for (const s of entry.strokes) {
      if (s.ink !== 'eraser' || !s.points.length) continue;
      const t0 = s.points[0]!.t, t1 = s.points.at(-1)!.t;
      if (!erases.some(iv => iv.start <= t1 && iv.end >= t0)) record(ps, 'erase', Math.round(Math.max(0, t1 - t0)), mid(s.points));
    }
  }
  return [...map.values()].map(({ sx, sy, ...h }) => ({ ...h, x: r4(sx / h.count), y: r4(sy / h.count) }));
}
