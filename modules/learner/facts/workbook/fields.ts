import { factId, type Revision } from '@mangekyo/kernel';
import type { WorkbookReviewTarget } from '../../views/workbook-review-values.ts';

export function reviewObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('复查记录格式无效。');
  return value as Record<string, unknown>;
}

export function text(value: unknown, label: string, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || !value.isWellFormed() || value.includes('\0'))
    throw new Error(label + '无效。');
  return value.trim();
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  const match = allowed.find(entry => entry === value);
  if (match === undefined) throw new Error(label + '无效。');
  return match;
}

export function reviewRevision(value: unknown): Revision {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('作答版本无效。');
  return value as Revision;
}

export function instant(value: unknown) {
  const timestamp = text(value, '记录时间', 40);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(timestamp) ||
      !Number.isFinite(Date.parse(timestamp)) || new Date(timestamp).toISOString() !== timestamp)
    throw new Error('记录时间无效。');
  return timestamp;
}

export function versionRef(value: unknown) {
  const row = reviewObject(value);
  return { id: reviewFactId(row.id), rev: reviewRevision(row.rev) };
}

export function reviewFactId(value: unknown) {
  if (typeof value !== 'string') throw new Error('记录标识无效。');
  return factId(value);
}

export function attemptBinding(value: unknown, target: WorkbookReviewTarget) {
  const attemptRef = versionRef(value);
  if (attemptRef.id !== target.attemptId) throw new Error('作答引用与复查记录不符。');
  return attemptRef;
}
