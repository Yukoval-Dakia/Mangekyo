import { factId, isFactNotFound, isRecord, type FactId, type FactSnapshot, type ReadContext, type Revision, type Tick } from '@mangekyo/kernel';

export const ulidPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const isoPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const decimalNumberPattern = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;
const fractionNumberPattern = /^([+-]?\d+)\s*\/\s*(\d+)$/;
const scientificMultiplier = /\s*(?:×|\*|·|\\times)\s*10\s*\^\s*(?:\{\s*([+-]?\d+)\s*\}|([+-]?\d+))$/u;
const barePower = /^([+-]?)10\s*\^\s*(?:\{\s*([+-]?\d+)\s*\}|([+-]?\d+))$/u;

export const isPlainObject = isRecord;
export const isStrictPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
export const storable = (value: unknown): value is string =>
  typeof value === 'string' && value.isWellFormed() && !value.includes('\u0000');
export const optionalKey = (value: unknown): string | null => (value === null ? null : key(value));
export const pageId = (value: unknown) => factId(text(value, '事实标识'));
export const hasPurpose = (purposes: readonly string[], purpose: string): boolean =>
  purposes.includes(purpose) || purposes.includes('all');
export const normalizeTextKey = (raw: string): string => raw.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
export const safeSlice = (value: string, maxChars: number): string => Array.from(value).slice(0, maxChars).join('');
export const opt = <T>(value: unknown, parse: (input: unknown) => T): T | undefined => (value === undefined ? undefined : parse(value));
export function dedupeBy<T>(items: Iterable<T>, keyOf: (item: T) => string, keepFirst = false): T[] {
  if (!keepFirst) return [...new Map([...items].map(item => [keyOf(item), item])).values()];
  const seen = new Set<string>();
  return [...items].filter(item => {
    const k = keyOf(item);
    return !seen.has(k) && Boolean(seen.add(k));
  });
}
export const sourceUseOf = ({ ref: { id, rev }, accessEpoch }: FactSnapshot) => ({ id, rev, accessEpoch });
export const findFact = (
  read: { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> }, id: FactId,
): Promise<FactSnapshot | undefined> =>
  read.fact(id, { mode: 'following' }).catch(error => {
    if (isFactNotFound(error)) return undefined;
    throw error;
  });
export function parseWireRef(raw: string): { readonly fact: { readonly id: string; readonly rev: number; readonly type: string }; readonly anchor?: unknown } | undefined {
  try {
    const wire = JSON.parse(raw);
    if (!isPlainObject(wire) || wire.v !== 1 || !isPlainObject(wire.fact)) return undefined;
    const { id, rev, type } = wire.fact;
    if (typeof id !== 'string' || !ulidPattern.test(id) || typeof rev !== 'number' || !Number.isInteger(rev) || rev < 1 || typeof type !== 'string' || !type) return undefined;
    return { fact: { id, rev, type }, anchor: wire.anchor };
  } catch {
    return undefined;
  }
}

export type ContentErrorReason =
  | 'invalid_input' | 'revision_conflict' | 'state_conflict' | 'not_found' | 'access_denied';

export class ContentDomainError extends Error {
  constructor(
    readonly reason: ContentErrorReason,
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ContentDomainError';
  }
}

export const contentInvalid = (message: string, code?: string) =>
  new ContentDomainError('invalid_input', message, code);
export const contentConflict = (message: string, code?: string) =>
  new ContentDomainError('state_conflict', message, code);
export const contentRevisionConflict = (message: string, code?: string) =>
  new ContentDomainError('revision_conflict', message, code);
export const contentNotFound = (message: string, code?: string) => new ContentDomainError('not_found', message, code);
export const contentDenied = (message: string, code?: string) => new ContentDomainError('access_denied', message, code);

export function record(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) throw contentInvalid('教材数据必须是对象。');
  return value;
}
export function fields(value: Record<string, unknown>, ...keys: string[]): void {
  if (Object.keys(value).some(k => !keys.includes(k))) throw contentInvalid('教材数据含有未声明字段。');
}
export function list(value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw contentInvalid('教材数据必须是数组。');
  return value;
}
export function text(value: unknown, label: string, allowEmpty = false): string {
  if (!storable(value) || (!allowEmpty && !value.trim())) throw contentInvalid(`${label}无效。`);
  return value;
}
export function key(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(value)) throw contentInvalid('教材标识无效。');
  return value;
}
export function revision(value: unknown): Revision {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw contentInvalid('教材基版本无效。');
  }
  return value as Revision;
}
export function nonNegInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw contentInvalid(`${label}无效。`);
  return value;
}
export const editSequence = (value: unknown): number => nonNegInt(value, '客户端编辑序号');
export function tick(value: unknown): Tick {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value) as Tick;
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n) return value as Tick;
  throw contentInvalid('来源访问代次无效。');
}
export function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw contentInvalid(`${label}必须是有限数值。`);
  return value;
}
export function positiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw contentInvalid(`${label}必须是正整数。`);
  return value;
}
export function nonNegativeFinite(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw contentInvalid(`${label}必须是非负有限数值。`);
  return value;
}
export function intInRange(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw contentInvalid(`${label}必须是 ${min}..${max} 内的整数。`);
  }
  return value;
}
export function unitInterval(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw contentInvalid(`${label}须在 0–1 之间。`);
  }
  return value;
}
export function uniqueList<T>(values: T[], keyOf: (value: T) => string, label: string): T[] {
  if (new Set(values.map(keyOf)).size !== values.length) throw contentInvalid(`${label}重复。`);
  return values;
}
export function purposeList(value: unknown, label: string): string[] {
  const purposes = value === undefined ? ['storage'] : list(value).map(entry => text(entry, '用途'));
  if (!purposes.length || new Set(purposes).size !== purposes.length) throw contentInvalid(`${label}无效。`);
  return purposes;
}
export function dedupeStrings(items: readonly string[], caseInsensitive = false): string[] {
  const seen = new Set<string>();
  return items.flatMap(raw => {
    const clean = raw.trim();
    const k = caseInsensitive ? clean.toLowerCase() : clean;
    if (!clean || seen.has(k)) return [];
    seen.add(k);
    return [clean];
  });
}
export function charBigramJaccard(left: string, right: string, normalize = normalizeTextKey): number {
  const grams = (raw: string) => {
    const norm = normalize(raw);
    return !norm ? new Set<string>() : norm.length <= 2 ? new Set([norm]) : new Set(Array.from({ length: norm.length - 1 }, (_, i) => norm.slice(i, i + 2)));
  };
  const a = grams(left);
  const b = grams(right);
  if (!a.size || !b.size) return 0;
  const inter = [...a].filter(token => b.has(token)).length;
  return inter / (a.size + b.size - inter);
}
export function requireIso(value: unknown, label: string): string {
  const match = typeof value === 'string' ? isoPattern.exec(value) : null;
  if (!match) throw contentInvalid(`${label}不是合法的 ISO 时间戳。`);
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
  const zone = match[7]!;
  const badZone = zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59);
  if (month < 1 || month > 12 || day < 1 || day > maxDay || hour > 23 || minute > 59 || second > 59 || badZone) {
    throw contentInvalid(`${label}不是合法的 ISO 时间戳。`);
  }
  return value as string;
}
export function choice<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  const match = allowed.find(item => item === value);
  if (match === undefined) throw contentInvalid(`${label}无效。`);
  return match;
}
export const jsonText = (value: unknown): string | undefined =>
  value == null ? undefined : ['string', 'number', 'boolean'].includes(typeof value) ? String(value) : JSON.stringify(value);

export function jsonDeepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((e, i) => jsonDeepEqual(e, right[i]));
  }
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(k => Object.hasOwn(right, k) && jsonDeepEqual(Reflect.get(left, k), Reflect.get(right, k)));
}
export function compact<T extends Record<string, unknown>>(value: T): { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};
export function compact(value: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

export type Rational = { readonly numerator: bigint; readonly denominator: bigint };
export const normalizeScientific = (value: string): string =>
  value.normalize('NFKC').trim().replace(/−/gu, '-')
    .replace(scientificMultiplier, (_, braced: string | undefined, bare: string | undefined) => `e${braced ?? bare}`)
    .replace(barePower, (_, sign: string, braced: string | undefined, bare: string | undefined) => `${sign}1e${braced ?? bare}`);

function makeRational(numerator: bigint, denominator: bigint): Rational {
  if (denominator === 0n) throw new Error('有理分数的分母不能为 0。');
  return denominator < 0n ? { numerator: -numerator, denominator: -denominator } : { numerator, denominator };
}
function decimalRational(raw: string): Rational | null {
  const match = decimalNumberPattern.exec(raw.trim());
  if (!match) return null;
  const [, sign = '', integer = '', fraction, leading = '', exponent = ''] = match;
  const digits = integer + (fraction ?? leading);
  const shift = Number(exponent || 0) - (fraction ?? leading).length;
  if (!digits || !Number.isSafeInteger(shift) || Math.abs(shift) > 512 || digits.replace(/^0+/, '').length > 512) return null;
  const coefficient = BigInt((sign === '-' ? '-' : '') + digits);
  return makeRational(coefficient * 10n ** BigInt(Math.max(0, shift)), 10n ** BigInt(Math.max(0, -shift)));
}
export function rationalOf(value: number | string): Rational | null {
  if (typeof value === 'number') return Number.isFinite(value) ? decimalRational(String(value)) : null;
  const trimmed = value.trim();
  const fraction = fractionNumberPattern.exec(trimmed);
  if (!fraction) return decimalRational(trimmed);
  if (fraction[1]!.replace(/^[+-]/, '').replace(/^0+/, '').length > 512 || fraction[2]!.replace(/^0+/, '').length > 512) return null;
  const denominator = BigInt(fraction[2]!);
  return denominator === 0n ? null : makeRational(BigInt(fraction[1]!), denominator);
}
export function numericAnswerRational(value: number | string): Rational | null {
  if (typeof value === 'number') return rationalOf(value);
  if (value.length > 2_000) return null;
  const normalized = normalizeScientific(value);
  if (!normalized.includes('/')) return rationalOf(normalized);
  const [left, right, extra] = normalized.split('/');
  if (left === undefined || right === undefined || extra !== undefined) return null;
  const numerator = decimalRational(left);
  const denominator = decimalRational(right);
  return numerator && denominator && denominator.numerator !== 0n
    ? makeRational(numerator.numerator * denominator.denominator, numerator.denominator * denominator.numerator)
    : null;
}
export const compareRationals = (left: Rational, right: Rational): number => {
  const diff = left.numerator * right.denominator - right.numerator * left.denominator;
  return diff < 0n ? -1 : diff > 0n ? 1 : 0;
};
export const addRationals = (left: Rational, right: Rational): Rational =>
  makeRational(left.numerator * right.denominator + right.numerator * left.denominator, left.denominator * right.denominator);
export const subtractRationals = (left: Rational, right: Rational): Rational =>
  addRationals(left, { numerator: -right.numerator, denominator: right.denominator });
export const absRational = (value: Rational): Rational =>
  (value.numerator < 0n ? { numerator: -value.numerator, denominator: value.denominator } : value);
export function rationalToNumber(value: Rational): number {
  const raw = Number(value.numerator) / Number(value.denominator);
  if (Number.isFinite(raw)) return raw;
  const approx = Number((value.numerator * 1_000_000_000_000n) / value.denominator) / 1e12;
  return Number.isFinite(approx) ? approx : (value.numerator < 0n ? -Infinity : Infinity);
}
