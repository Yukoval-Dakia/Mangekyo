const UTC_TS_RE = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d{1,3}))?Z$/;
const MS_TS_RE = /^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const EPOCH_RE = /^(0|[1-9][0-9]*)$/;
const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

export type VerificationRef = { id: string; rev: number; accessEpoch: string };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasKeys(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  if (!required.every(key => Object.hasOwn(value, key))) return false;
  return Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

export function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isPlainObject(value) && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key));
}

export const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const matchesExact = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && pattern.exec(value)?.[0] === value;

export const isSafeInt = (value: unknown, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

export const isBoundedNumber = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

export function isUtcTimestamp(value: unknown, tsCache?: Map<string, boolean>): value is string {
  if (typeof value !== 'string') return false;
  if (tsCache) {
    const cached = tsCache.get(value);
    if (cached !== undefined) return cached;
  }
  const m = UTC_TS_RE.exec(value);
  let ok = false;
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (y !== 0 && mo >= 1 && mo <= 12) {
      const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
      const maxD = mo === 2 && leap ? 29 : DAYS_IN_MONTH[mo]!;
      ok = d >= 1 && d <= maxD && Number(m[4]) <= 23 && Number(m[5]) <= 59 && Number(m[6]) <= 59;
    }
  }
  tsCache?.set(value, ok);
  return ok;
}

export function isCanonicalMsTimestamp(value: unknown): value is string {
  return matchesExact(value, MS_TS_RE) && isUtcTimestamp(value);
}

export const isUlid = (value: unknown): value is string => matchesExact(value, ULID_RE);

export function isVerificationRef(value: unknown): value is VerificationRef {
  return hasExactKeys(value, ['id', 'rev', 'accessEpoch']) && isUlid(value.id)
    && isSafeInt(value.rev, 1) && matchesExact(value.accessEpoch, EPOCH_RE);
}
