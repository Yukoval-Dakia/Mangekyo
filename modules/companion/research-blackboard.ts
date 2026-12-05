import type { Json, Revision } from '@mangekyo/kernel';

export const blackboardEntryType = 'companion.blackboardEntry';
export const blackboardLeaseType = 'companion.blackboardLease';
export const recordBlackboardCommand = 'companion.recordBlackboard';

export type BlackboardEntryKind = 'finding' | 'dismissal' | 'question';
export type BlackboardEntry = {
  readonly kind: BlackboardEntryKind;
  readonly summary: string;
  readonly detail?: string;
  readonly refs: readonly { readonly id: string; readonly rev: number }[];
  readonly ownerRunId: string;
  readonly entryVersion: 1;
  readonly cooldownUntilMs?: number;
  readonly draft?: { readonly pageId: string; readonly input: Record<string, Json> };
};

export type BlackboardLeaseValue = {
  readonly scopeKey: string;
  readonly ownerRunId: string;
  readonly acquiredAtMs: number;
  readonly leaseTtlMs: number;
  readonly leaseVersion: 1;
  readonly released?: true;
};

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function positiveMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseRefs(value: unknown): readonly { readonly id: string; readonly rev: number }[] {
  if (!Array.isArray(value)) return [];
  const refs: { id: string; rev: number }[] = [];
  for (const item of value.slice(0, 24)) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as Record<string, unknown>;
    if (isNonEmptyString(raw.id) && typeof raw.rev === 'number' && Number.isSafeInteger(raw.rev) && raw.rev > 0) {
      refs.push({ id: raw.id, rev: raw.rev });
    }
  }
  return refs;
}

export function blackboardEntry(value: unknown): BlackboardEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('白板条目格式无效。');
  const raw = value as Record<string, unknown>;
  if (raw.kind !== 'finding' && raw.kind !== 'dismissal' && raw.kind !== 'question') throw new Error('白板条目类型无效。');
  if (!isNonEmptyString(raw.summary)) throw new Error('白板条目缺少摘要。');
  if (!isNonEmptyString(raw.ownerRunId)) throw new Error('白板条目缺少归属运行。');
  let draft: BlackboardEntry['draft'];
  if (raw.draft !== undefined) {
    const candidate = raw.draft as BlackboardEntry['draft'];
    if (raw.kind !== 'question' || !candidate || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(candidate.pageId) ||
        !candidate.input || typeof candidate.input !== 'object' || Array.isArray(candidate.input) ||
        JSON.stringify(candidate.input).length > 128_000) throw new Error('待复查草稿格式无效。');
    draft = candidate;
  }
  return {
    kind: raw.kind,
    ...(draft ? { draft } : {}),
    summary: raw.summary.trim().slice(0, 600),
    ...(isNonEmptyString(raw.detail) ? { detail: raw.detail.trim().slice(0, 4_000) } : {}),
    refs: parseRefs(raw.refs),
    ownerRunId: raw.ownerRunId,
    entryVersion: 1,
    ...(positiveMs(raw.cooldownUntilMs) ? { cooldownUntilMs: raw.cooldownUntilMs } : {}),
  };
}

export function blackboardLease(value: unknown): BlackboardLeaseValue {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('白板租约格式无效。');
  const raw = value as Record<string, unknown>;
  if (!isNonEmptyString(raw.scopeKey)) throw new Error('白板租约缺少作用域。');
  if (!isNonEmptyString(raw.ownerRunId)) throw new Error('白板租约缺少归属运行。');
  if (!positiveMs(raw.acquiredAtMs) || !positiveMs(raw.leaseTtlMs)) throw new Error('白板租约时间无效。');
  return {
    scopeKey: raw.scopeKey,
    ownerRunId: raw.ownerRunId,
    acquiredAtMs: raw.acquiredAtMs,
    leaseTtlMs: raw.leaseTtlMs,
    leaseVersion: 1,
    ...(raw.released === true ? { released: true } : {}),
  };
}

/** A dismissal entry suppresses the same dedupe scope until its cooldown expires. */
export function dismissalIsActive(cooldownUntilMs: number | undefined, nowMs: number): boolean {
  return cooldownUntilMs !== undefined && cooldownUntilMs > nowMs;
}

export type BlackboardRecordInput =
  | { readonly action: 'append'; readonly id: string; readonly entry: BlackboardEntry }
  | { readonly action: 'amend'; readonly id: string; readonly expectedRev: Revision; readonly entry: BlackboardEntry };

export function parseBlackboardRecordInput(value: unknown): BlackboardRecordInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('白板写入格式无效。');
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) throw new Error('白板写入缺少稳定标识。');
  const entry = blackboardEntry(raw.entry);
  if (raw.action === 'append') return { action: 'append', id, entry };
  if (raw.action === 'amend') {
    const expectedRev = typeof raw.expectedRev === 'number' && Number.isSafeInteger(raw.expectedRev) && raw.expectedRev > 0
      ? raw.expectedRev
      : null;
    if (expectedRev === null) throw new Error('白板修订缺少版本。');
    return { action: 'amend', id, expectedRev: expectedRev as Revision, entry };
  }
  throw new Error('未知的白板写入操作。');
}

export function serializeBlackboardEntry(entry: BlackboardEntry): Json {
  return JSON.parse(JSON.stringify(entry)) as Json;
}
