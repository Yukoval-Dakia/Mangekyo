import {
  canonicalJsonString, factId, isFactUnavailable, readLearnerClock,
  type BusWitness, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel';

type ErrorFactory = () => Error;
type TextErrorFactory = (reason: 'type' | 'invalid' | 'storage' | 'length') => Error;
type TextOptions = {
  readonly limit?: number; readonly requireNonempty?: boolean; readonly preserveWhitespace?: boolean;
  readonly trimBeforeStorage?: boolean; readonly storable?: boolean; readonly storageBeforeLength?: boolean;
};

export const INT32_MAX = 2_147_483_647;
export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;
export const QUESTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/;
export const ITEM_ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
export const isStorable = (value: string): boolean => value.isWellFormed() && !value.includes('\u0000');
export const isPositiveRevision = (value: unknown): value is Revision =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
export const isInt32Revision = (value: unknown): value is Revision => isPositiveRevision(value) && value <= INT32_MAX;
export const isUlid = (value: unknown): value is string => typeof value === 'string' && ULID_PATTERN.test(value);
export const isTick = (value: unknown): value is Tick => typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
export const isDurationMs = (value: unknown, min = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= 86_400_000;
export const isValidScore = (score: { earned?: unknown; maximum?: unknown } | null | undefined): score is { earned: number; maximum: number } =>
  Boolean(score && typeof score.maximum === 'number' && Number.isFinite(score.maximum) && score.maximum > 0 &&
    typeof score.earned === 'number' && Number.isFinite(score.earned) && score.earned >= 0 && score.earned <= score.maximum);
export const denialReasonOf = (error: unknown): unknown =>
  error instanceof Error && 'reason' in error ? (error as { readonly reason?: unknown }).reason : undefined;
export const isDenialReason = (error: unknown): boolean =>
  ['purpose', 'retracted', 'recipient', 'changed'].includes(String(denialReasonOf(error)));
export const allowsPurpose = (purposes: readonly string[], purpose: string): boolean =>
  purposes.includes(purpose) || purposes.includes('all');
export const sameJsonValue = (left: unknown, right: unknown): boolean =>
  canonicalJsonString(left, { omitUndefined: true }) === canonicalJsonString(right, { omitUndefined: true });
export const sameRevisionRef = (
  actual: { readonly id: string; readonly rev: number } | undefined,
  expected: { readonly id: string; readonly rev: number },
): boolean => actual?.id === expected.id && actual.rev === expected.rev;
export const optionalRecord = (input: unknown): Record<string, unknown> | undefined =>
  input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
export const recordAt = (input: unknown, ...keys: readonly string[]): Record<string, unknown> | undefined =>
  keys.reduce<Record<string, unknown> | undefined>((cur, key) => optionalRecord(cur?.[key]), optionalRecord(input));
export const asRecords = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.map(optionalRecord).filter((row): row is Record<string, unknown> => row !== undefined) : [];
export const asReadTx = (tx: unknown): ReadTransaction => tx as ReadTransaction;
export const recordParser = (invalid: ErrorFactory) => (input: unknown): Record<string, unknown> => {
  const row = optionalRecord(input);
  if (!row) throw invalid();
  return row;
};
export const exactRecordParser = (invalid: ErrorFactory) => (input: unknown, names: readonly string[]): Record<string, unknown> => {
  const row = optionalRecord(input);
  if (!row || Object.keys(row).length !== names.length || names.some(name => !Object.hasOwn(row, name))) throw invalid();
  return row;
};
export const unknownFieldsParser = (invalid: ErrorFactory) => (value: Record<string, unknown>, allowed: readonly string[]): void => {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw invalid();
};

export function textValue(value: unknown, invalid: TextErrorFactory, options: TextOptions): string {
  if (typeof value !== 'string') throw invalid('type');
  const result = options.preserveWhitespace === false ? value.trim() : value;
  if ((options.requireNonempty ?? true) && !result.trim()) throw invalid('invalid');
  const tooLong = options.limit !== undefined && result.length > options.limit;
  const unstorable = (options.storable ?? true) && !isStorable(options.trimBeforeStorage ? result : value);
  if (options.storageBeforeLength === true ? unstorable : tooLong) throw invalid(options.storageBeforeLength === true ? 'storage' : 'length');
  if (options.storageBeforeLength === true ? tooLong : unstorable) throw invalid(options.storageBeforeLength === true ? 'length' : 'storage');
  return result;
}

export const positiveRevision = (value: unknown, invalid: ErrorFactory): Revision => {
  if (!isPositiveRevision(value)) throw invalid();
  return value;
};
export const int32Revision = (value: unknown, invalid: ErrorFactory): Revision => {
  if (!isInt32Revision(value)) throw invalid();
  return value;
};
export const patternParser = (pattern: RegExp, invalid: ErrorFactory) => (value: unknown): string => {
  if (typeof value !== 'string' || !pattern.test(value)) throw invalid();
  return value;
};
export const factIdParser = (invalid: ErrorFactory) => (value: unknown): FactId => {
  if (typeof value !== 'string') throw invalid();
  return factId(value);
};
export const tryFactId = (value: unknown): FactId | undefined =>
  typeof value === 'string' && value ? tryOr(() => factId(value)) : undefined;
export function parseEnum<T extends string>(value: unknown, choices: readonly T[], invalid: ErrorFactory): T {
  const match = choices.find(option => option === value);
  if (match === undefined) throw invalid();
  return match;
}
export function parseFinite(value: unknown, invalid: ErrorFactory): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid();
  return value === 0 ? 0 : value;
}
export function utcTimestamp(value: unknown, invalid: ErrorFactory, catchInvalidDate = false): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) throw invalid();
  const parsed = new Date(value);
  if ((catchInvalidDate && Number.isNaN(parsed.getTime())) || parsed.toISOString() !== value) throw invalid();
  return value;
}

export const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
export const asText = (value: unknown): string | null => (value == null ? null : String(value));
export const isFactUnavailableOrDenied = (error: unknown): boolean =>
  isFactUnavailable(error) ||
  isDenialReason(error) ||
  (error instanceof Error && (error.name === 'FactReadDeniedError' || error.name === 'FactNotFoundError'));
export const checkedRecordParser =
  (invalidRecord: ErrorFactory, invalidFields: ErrorFactory = invalidRecord) =>
  (input: unknown, allowed: readonly string[]): Record<string, unknown> => {
    const row = optionalRecord(input);
    if (!row) throw invalidRecord();
    if (Object.keys(row).some(key => !allowed.includes(key))) throw invalidFields();
    return row;
  };
export function parseUniqueList<T>(
  value: unknown,
  max: number,
  parseItem: (entry: unknown, index: number) => T,
  keyOf: (item: T) => string,
  invalid: ErrorFactory,
  dup: ErrorFactory = invalid,
  allowEmpty = true,
): T[] {
  if (!Array.isArray(value) || value.length > max || (!allowEmpty && !value.length)) throw invalid();
  const parsed = value.map(parseItem);
  if (new Set(parsed.map(keyOf)).size !== parsed.length) throw dup();
  return parsed;
}
export const compareTicks = (a: string | bigint, b: string | bigint): number => {
  const [left, right] = [typeof a === 'bigint' ? a : BigInt(a), typeof b === 'bigint' ? b : BigInt(b)];
  return left < right ? -1 : left > right ? 1 : 0;
};
export const compareTicksDesc = (a: string | bigint, b: string | bigint): number => compareTicks(b, a);
export const readClockOrZero = (tx: ReadTransaction): Promise<Tick> => readLearnerClock(tx).catch(() => '0' as Tick);
export const compareAscii = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const compareCreatedId = (a: { readonly createdTick: string; readonly id: string }, b: { readonly createdTick: string; readonly id: string }) =>
  a.createdTick === b.createdTick ? compareAscii(a.id, b.id) : compareTicks(a.createdTick, b.createdTick);
export function pushToMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
export function memoAsync<Args extends unknown[], Value>(fn: (...args: Args) => Promise<Value>) {
  const cache = new Map<string, Promise<Value>>();
  return (...args: Args) => {
    const key = JSON.stringify(args);
    let pending = cache.get(key);
    if (!pending) cache.set(key, pending = fn(...args));
    return pending;
  };
}
export function tryOr<T>(fn: () => T): T | undefined {
  try { return fn(); }
  catch { return undefined; }
}
export async function catchUnavailable<T>(
  run: () => Promise<T>,
  unavailable: (error: unknown) => boolean = isFactUnavailable,
): Promise<T | undefined> {
  try { return await run(); }
  catch (error) {
    if (unavailable(error)) return undefined;
    throw error;
  }
}
export async function openFactOrNull(
  read: { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> },
  id: FactId, options: Parameters<ReadContext['fact']>[1] = { mode: 'following' },
  unavailable: (error: unknown) => boolean = isFactUnavailable,
): Promise<FactSnapshot | undefined> {
  return catchUnavailable(() => read.fact(id, options), unavailable);
}
export const openAttachmentReader = (
  read: { fact(...args: Parameters<ReadContext['fact']>): Promise<FactSnapshot> },
  unavailable: (error: unknown) => boolean = isFactUnavailable,
) => async (id: FactId): Promise<FactSnapshot | null> => (await openFactOrNull(read, id, { mode: 'following' }, unavailable)) ?? null;
export const busWitnessOf = (
  fact: Pick<FactSnapshot<unknown>, 'ref' | 'accessEpoch' | 'type'>, mode: 'pinned' | 'following' = 'following',
): BusWitness => ({ learner: fact.ref.learner, id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch, type: fact.type, mode });
export function witnessCollector(initial: readonly BusWitness[] = []) {
  const map = new Map(initial.map(w => [JSON.stringify([w.learner, w.id, w.rev, w.accessEpoch, w.type, w.mode]), w]));
  const add = (w: BusWitness) => { map.set(JSON.stringify([w.learner, w.id, w.rev, w.accessEpoch, w.type, w.mode]), w); };
  return {
    add,
    track: (fact: Pick<FactSnapshot<unknown>, 'ref' | 'accessEpoch' | 'type'>, mode: 'pinned' | 'following' = 'following') =>
      add(busWitnessOf(fact, mode)),
    values: () => [...map.values()],
  };
}
export const factRefMeta = (fact: Pick<FactSnapshot<unknown>, 'ref' | 'type'>) => ({ id: fact.ref.id, rev: fact.ref.rev, type: fact.type });
export const scoreToVerdict = (earned: number, maximum: number): 'correct' | 'partial' | 'incorrect' =>
  earned === maximum ? 'correct' : earned > 0 ? 'partial' : 'incorrect';

type ScoreCriterion = { readonly criterionId: string; readonly maximum: number | null };
type ScoreOutcome = { readonly itemId: string; readonly criterionId: string; readonly state: string; readonly earned?: number };

export function scoreReleaseItem(
  criteria: readonly ScoreCriterion[], outcomes: readonly ScoreOutcome[], itemId: string,
  mode: 'scored-only' | 'strict' | 'all-scored' = 'strict',
): { readonly earned: number; readonly maximum: number } | undefined {
  const itemOutcomes = outcomes.filter(o => o.itemId === itemId);
  if (mode !== 'strict') {
    const scored = mode === 'scored-only' ? itemOutcomes.filter(o => o.state === 'scored') : itemOutcomes;
    const expected = mode === 'scored-only' ? criteria.filter(c => c.maximum !== null) : criteria;
    if ((mode === 'scored-only' && !expected.length) || scored.length !== expected.length ||
        (mode === 'all-scored' && scored.some(o => o.state !== 'scored'))) return undefined;
    return { earned: scored.reduce((s, o) => s + (o.earned ?? 0), 0), maximum: expected.reduce((s, c) => s + (c.maximum ?? 0), 0) };
  }
  let earned = 0;
  let maximum = 0;
  for (const c of criteria) {
    const matched = itemOutcomes.filter(o => o.criterionId === c.criterionId);
    const o = matched.length === 1 ? matched[0] : undefined;
    if (!o) return undefined;
    if (c.maximum === null) {
      if (o.state !== 'qualitative') return undefined;
      continue;
    }
    if (o.state !== 'scored' || !isValidScore({ earned: o.earned, maximum: c.maximum })) return undefined;
    earned += o.earned!;
    maximum += c.maximum;
  }
  return { earned, maximum };
}
