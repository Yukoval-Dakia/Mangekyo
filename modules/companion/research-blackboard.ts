import type { Json, Revision } from '@mangekyo/kernel';
import { isNonEmptyStr, isPosInt, optionalRev, requireObj, toJson } from './faculty-parse.ts';
import { isUlidToken } from './views/recall-budget.ts';

export const blackboardEntryType = 'companion.blackboardEntry';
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
export type BlackboardRecordInput =
  | { readonly action: 'append'; readonly id: string; readonly entry: BlackboardEntry }
  | { readonly action: 'amend'; readonly id: string; readonly expectedRev: Revision; readonly entry: BlackboardEntry };

export function blackboardEntry(value: unknown): BlackboardEntry {
  const raw = requireObj(value, '白板条目格式无效。');
  if (raw.kind !== 'finding' && raw.kind !== 'dismissal' && raw.kind !== 'question') throw new Error('白板条目类型无效。');
  if (!isNonEmptyStr(raw.summary)) throw new Error('白板条目缺少摘要。');
  if (!isNonEmptyStr(raw.ownerRunId)) throw new Error('白板条目缺少归属运行。');
  let draft: BlackboardEntry['draft'];
  if (raw.draft !== undefined) {
    const candidate = raw.draft as BlackboardEntry['draft'];
    if (raw.kind !== 'question' || !candidate || !isUlidToken(candidate.pageId) ||
        !candidate.input || typeof candidate.input !== 'object' || Array.isArray(candidate.input) ||
        JSON.stringify(candidate.input).length > 128_000) throw new Error('待复查草稿格式无效。');
    draft = candidate;
  }
  const refs = Array.isArray(raw.refs)
    ? raw.refs.slice(0, 24).flatMap(item => {
      if (typeof item !== 'object' || item === null) return [];
      const r = item as Record<string, unknown>;
      return isNonEmptyStr(r.id) && isPosInt(r.rev) ? [{ id: r.id, rev: r.rev }] : [];
    }) : [];
  return {
    kind: raw.kind,
    ...(draft ? { draft } : {}),
    summary: raw.summary.trim().slice(0, 600),
    ...(isNonEmptyStr(raw.detail) ? { detail: raw.detail.trim().slice(0, 4_000) } : {}),
    refs,
    ownerRunId: raw.ownerRunId,
    entryVersion: 1,
    ...(isPosInt(raw.cooldownUntilMs) ? { cooldownUntilMs: raw.cooldownUntilMs } : {}),
  };
}

export function dismissalIsActive(cooldownUntilMs: number | undefined, nowMs: number): boolean {
  return cooldownUntilMs !== undefined && cooldownUntilMs > nowMs;
}

export function parseBlackboardRecordInput(value: unknown): BlackboardRecordInput {
  const raw = requireObj(value, '白板写入格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  if (!id) throw new Error('白板写入缺少稳定标识。');
  const entry = blackboardEntry(raw.entry);
  if (raw.action === 'append') return { action: 'append', id, entry };
  if (raw.action === 'amend') {
    const expectedRev = optionalRev(raw.expectedRev);
    if (expectedRev === undefined) throw new Error('白板修订缺少版本。');
    return { action: 'amend', id, expectedRev, entry };
  }
  throw new Error('未知的白板写入操作。');
}

export const serializeBlackboardEntry: (entry: BlackboardEntry) => Json = toJson;
