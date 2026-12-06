export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const isUlid = (value: unknown): value is string =>
  typeof value === 'string' && ULID_PATTERN.test(value);

export function readTrimmed(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export const readNonEmptyString = (value: unknown, fallback = ''): string =>
  typeof value === 'string' && value.trim().length > 0 ? value : fallback;

export function pickString(record: Record<string, unknown>, ...keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const clean = readTrimmed(record[key]);
    if (clean !== undefined) return clean;
  }
  return undefined;
}

export const readNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export function readSafeInt(value: unknown, min?: number): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return undefined;
  return min !== undefined && value < min ? undefined : value;
}

export const readBoolean = (value: unknown, fallback = false): boolean =>
  typeof value === 'boolean' ? value : fallback;

export const clampUnit = (value: number): number => Math.max(0, Math.min(1, value));

export function readStringList(value: unknown, dedupe = false): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    const clean = readTrimmed(entry);
    if (clean && (!dedupe || !items.includes(clean))) items.push(clean);
  }
  return items;
}

export function readArray<T>(value: unknown, mapper: (entry: unknown, index: number) => T | null | undefined): T[] {
  if (!Array.isArray(value)) return [];
  const result: T[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const mapped = mapper(value[i], i);
    if (mapped !== null && mapped !== undefined) result.push(mapped);
  }
  return result;
}

export function safeParseJson<T = unknown>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as T; } catch { return null; }
}

export const normalizeConceptTags = (tags: readonly string[] | undefined, max = 6): string[] =>
  [...new Set(tags?.map((tag) => tag.trim()).filter(Boolean) ?? [])].slice(0, max);

export type QuickPaperResult =
  | { readonly kind: 'paper'; readonly paperId: string; readonly href?: string }
  | { readonly kind: 'empty'; readonly message: string };

export function parseQuickPaperResponse(result: unknown, emptyFallback = '该知识点暂时还没有可自测的题目。'): QuickPaperResult {
  if (!isRecord(result)) throw new Error('抽题响应格式无法识别。');
  if (result.kind === 'empty') return { kind: 'empty', message: pickString(result, 'reason', 'message') ?? emptyFallback };
  const nestedId = isRecord(result.paper) ? result.paper.id : undefined;
  const paperId = readTrimmed(result.paperId ?? nestedId ?? result.id);
  if (!paperId) throw new Error('抽题响应未包含试卷标识。');
  const href = readTrimmed(result.href);
  return { kind: 'paper', paperId, ...(href ? { href } : {}) };
}

export type StructuredBankAnswerRow = {
  readonly slotId: string;
  readonly path: string;
  readonly value: Record<string, unknown>;
};

export function parseStructuredBankAnswerRows(raw: string, emptyAsArray = false): StructuredBankAnswerRow[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return emptyAsArray ? [] : null;
  if (!trimmed.startsWith('[')) return null;
  const parsed = safeParseJson<unknown>(trimmed);
  if (!Array.isArray(parsed)) return null;
  const rows: StructuredBankAnswerRow[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry) || typeof entry.slotId !== 'string' || typeof entry.path !== 'string' || !isRecord(entry.value)) return null;
    rows.push({ slotId: entry.slotId, path: entry.path, value: entry.value });
  }
  return rows;
}
