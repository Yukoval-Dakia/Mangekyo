import { defineFact, type Json } from '@mangekyo/kernel';
import { isNonEmptyStr, isPosInt, requireObj } from './shared/values.ts';
import { isUlidToken } from '../views/recall-budget.ts';

type BlackboardEntryKind = 'finding' | 'dismissal' | 'question';
type BlackboardEntry = {
  readonly kind: BlackboardEntryKind;
  readonly summary: string;
  readonly detail?: string;
  readonly refs: readonly { readonly id: string; readonly rev: number }[];
  readonly ownerRunId: string;
  readonly entryVersion: 1;
  readonly cooldownUntilMs?: number;
  readonly draft?: { readonly pageId: string; readonly input: Record<string, Json> };
};

function blackboardEntry(value: unknown): BlackboardEntry {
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

export default defineFact({ type: 'companion.blackboardEntry', schema: { parse: blackboardEntry } });
