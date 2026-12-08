import { isRecord, type ArtifactPreset } from '../../../packages/contracts/presentation.ts';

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
