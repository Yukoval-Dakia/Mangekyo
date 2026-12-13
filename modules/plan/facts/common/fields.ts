import { isValidIsoDay } from '../../views/validation.ts';

export function object(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('需要对象。');
  return value as Record<string, unknown>;
}
export function boundedText(value: unknown, limit: number, message: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || !value.isWellFormed() || value.includes('\0'))
    throw new Error(message);
  return value;
}
export const text = (value: unknown) => boundedText(value, 4000, '文字字段无效。');
export function oneOf<const T extends string>(value: unknown, allowed: readonly T[]): T {
  const match = allowed.find((item) => item === value);
  if (!match) throw new Error('无法识别的规划选项。');
  return match;
}
export function date(value: unknown) {
  const day = text(value);
  if (!isValidIsoDay(day)) throw new Error('日期无效。');
  return day;
}
export function instant(value: unknown) {
  const at = text(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(at) || !Number.isFinite(Date.parse(at)))
    throw new Error('需要带时区的时间。');
  date(at.slice(0, 10));
  return new Date(at).toISOString();
}
