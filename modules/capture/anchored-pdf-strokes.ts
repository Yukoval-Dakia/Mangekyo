import { AnchoredPdfError, anchoredPdfMaxPages } from './anchored-pdf.ts';
import { paperInteger } from './paper-anchor.ts';
import { captureObject } from './parse.ts';

type Point = { readonly x: number; readonly y: number; readonly t: number; readonly pressure?: number };
type Interval = { readonly kind: 'erase' | 'pause'; readonly start: number; readonly end: number };

/** Points use physical PDF points from the top left. Times are milliseconds from trace start. */
export type StrokeTrace = {
  readonly version: 1;
  readonly pages: readonly {
    readonly page: number;
    readonly strokes: readonly { readonly ink: 'black' | 'red' | 'eraser'; readonly points: readonly Point[] }[];
    readonly intervals: readonly Interval[];
  }[];
};

function finite(value: unknown, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max)
    throw new AnchoredPdfError('笔迹轨迹坐标或时间无效。');
  return value;
}

const maxTime = 86_400_000;
export function readStrokeTrace(input: unknown): StrokeTrace {
  const { version, pages } = captureObject(input);
  if (version !== 1 || !Array.isArray(pages) || pages.length > anchoredPdfMaxPages)
    throw new AnchoredPdfError('笔迹轨迹版本或页数无效。');
  const seen = new Set<number>();
  let totalPoints = 0;
  return { version, pages: pages.map(entry => {
    const { page, strokes, intervals } = captureObject(entry);
    const no = paperInteger(page, 1, anchoredPdfMaxPages, '轨迹页码');
    if (seen.has(no) || !Array.isArray(strokes) || strokes.length > 2000 || !Array.isArray(intervals) || intervals.length > 1000)
      throw new AnchoredPdfError('笔迹轨迹页或笔画数无效。');
    seen.add(no);
    let priorStroke = -1;
    return { page: no, strokes: strokes.map(value => {
      const { ink, points } = captureObject(value);
      if ((ink !== 'black' && ink !== 'red' && ink !== 'eraser') || !Array.isArray(points) || !points.length)
        throw new AnchoredPdfError('笔迹轨迹笔画无效。');
      totalPoints += points.length;
      if (totalPoints > 32_000) throw new AnchoredPdfError('笔迹轨迹点数过多。');
      return { ink, points: points.map((raw, index) => {
        const { x, y, t, pressure } = captureObject(raw);
        const time = finite(t, maxTime);
        if (time < priorStroke) throw new AnchoredPdfError('笔迹时间须按书写顺序提交。');
        priorStroke = time;
        return { x: finite(x, 2400), y: finite(y, 2400), t: time,
          ...(pressure === undefined ? {} : { pressure: finite(pressure, 1) }) };
      }) };
    }), intervals: intervals.map(value => {
      const { kind, start, end } = captureObject(value);
      const first = finite(start, maxTime), last = finite(end, maxTime);
      if ((kind !== 'erase' && kind !== 'pause') || first >= last) throw new AnchoredPdfError('笔迹时间区间无效。');
      return { kind, start: first, end: last };
    }) };
  }) };
}

export function bindPdfStrokeTrace(trace: StrokeTrace | undefined, pages: readonly {
  readonly page: number;
  readonly width: number;
  readonly height: number;
}[]) {
  for (const entry of trace?.pages ?? []) {
    const sheet = pages.find(page => page.page === entry.page);
    if (!sheet || entry.strokes.some(stroke => stroke.points.some(point => point.x > sheet.width || point.y > sheet.height)))
      throw new AnchoredPdfError('笔迹轨迹超出所回传卷面的有效范围。');
  }
}
