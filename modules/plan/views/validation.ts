export const DAY_MS = 86_400_000;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function integer(value: unknown, min: number, max: number, message = '数值超出范围。') {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error(message);
  return value;
}

export function isValidIsoDay(value: string): boolean {
  const m = ISO_DAY_RE.exec(value);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
export function safeTimeZone(value: string | undefined, fallback = 'UTC'): string {
  const zone = value?.trim() || fallback;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(0);
    return zone;
  } catch {
    return 'UTC';
  }
}
export function localDay(value: string, timeZone: string): string | undefined {
  const trimmed = value.trim();
  if (isValidIsoDay(trimmed)) return trimmed;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return undefined;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
    const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
    const day = `${pick('year')}-${pick('month')}-${pick('day')}`;
    return isValidIsoDay(day) ? day : undefined;
  } catch {
    return undefined;
  }
}
export function dayDistance(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / DAY_MS);
}
export const clamp = (v: number, lo: number, hi: number): number => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo);
export const roundTo = (v: number, factor: number): number => Math.round(v * factor) / factor;
export const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
export const trimmedStr = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
export function cleanBounded(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const noNull = value.replaceAll('\0', '');
  const wellFormed = typeof noNull.toWellFormed === 'function' ? noNull.toWellFormed() : noNull;
  const trimmed = wellFormed.replace(/\s+/g, ' ').trim();
  if (trimmed.length <= maxLength) return trimmed;
  const end = trimmed.charCodeAt(maxLength - 1) >= 0xd800 && trimmed.charCodeAt(maxLength - 1) <= 0xdbff ? maxLength - 1 : maxLength;
  return trimmed.slice(0, end).trimEnd();
}
