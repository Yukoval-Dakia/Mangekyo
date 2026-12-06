import { factId, isRecord, type FactId, type Revision } from '@mangekyo/kernel';

export function captureRecord(input: unknown, message: string): Record<string, unknown> {
  if (!isRecord(input)) throw new Error(message);
  return input;
}

export const captureObject = (input: unknown) => captureRecord(input, '交入记录格式无效。');

export function captureText(input: unknown, label: string, limit: number, allowEmpty = false): string {
  if (typeof input !== 'string' || input.length > limit || !input.isWellFormed() || input.includes('\u0000') ||
      (!allowEmpty && !input.trim())) throw new Error(`${label}无效。`);
  return input;
}

export function captureInt(value: unknown, min: number, max: number, label: string, message?: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(message ?? `${label}无效。`);
  }
  return value;
}

export const captureId = (input: unknown, label: string): FactId => factId(captureText(input, label, 26));
export const captureRev = (value: unknown, message = '原件版本无效。'): Revision =>
  captureInt(value, 1, Number.MAX_SAFE_INTEGER, '', message) as Revision;

export function captureChoice<T extends string>(value: unknown, allowed: readonly T[], message: string): T {
  const match = allowed.find(item => item === value);
  if (match === undefined) throw new Error(message);
  return match;
}

export const opt = <T>(value: unknown, parse: (input: unknown) => T): T | undefined =>
  (value === undefined ? undefined : parse(value));

export function assertUnique<T>(values: readonly T[], keyOf: (item: T) => unknown, message: string): void {
  if (new Set(values.map(keyOf)).size !== values.length) throw new Error(message);
}

export function compact<T extends Record<string, unknown>>(value: T): {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};
export function compact(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

export function captureEpoch(value: unknown, message = '访问代次无效。'): string {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value)) throw new Error(message);
  return value;
}

export function sha256(input: unknown, message = '原件摘要无效。'): string {
  if (typeof input !== 'string' || !/^[0-9a-f]{64}$/.test(input)) throw new Error(message);
  return input;
}

export function captureRef(input: unknown) {
  const row = captureObject(input);
  return { id: captureId(row.id, '原件标识'), rev: captureRev(row.rev, '原件版本无效。') };
}

export function onlyKeys(row: Record<string, unknown>, allowed: readonly string[], message: string): void {
  if (Object.keys(row).some(key => !allowed.includes(key))) throw new Error(message);
}

export function sanitizeText(value: string, limit: number, trim = true): string {
  const cleaned = value.replaceAll('\0', '');
  return (trim ? cleaned.trim() : cleaned).slice(0, limit).toWellFormed();
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string'
    ? new TextEncoder().encode(input)
    : input.buffer instanceof ArrayBuffer
      ? input as Uint8Array<ArrayBuffer>
      : new Uint8Array(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function sha256FactId(parts: unknown): Promise<FactId> {
  return factId((await sha256Hex(JSON.stringify(parts))).slice(0, 26).toUpperCase());
}

export function paperMarker(input: unknown) {
  const { issuanceId, page } = captureObject(input);
  return { issuanceId: captureId(issuanceId, '发卷标识'), page: captureInt(page, 1, 1_000_000, '回收页码') };
}

export function paperAssignment(input: unknown) {
  const row = captureObject(input);
  return compact({
    ...paperMarker(row),
    original: captureInt(row.original, 0, 1_000_000, '回收图片位置'),
    retryId: opt(row.retryId, value => captureId(value, '再做标识')),
  });
}
