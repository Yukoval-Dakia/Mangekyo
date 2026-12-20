import { defineFact } from '@mangekyo/kernel';
import { isNonEmptyStr, isNonNegInt, isPosInt, requireObj, stringList } from './shared/values.ts';

type InquiryKind =
  | 'reverify_stale_exam_spec'
  | 'reconcile_school_vs_official_rubric'
  | 'investigate_repeatedly_failing_concept'
  | 'resolve_textbook_contradiction'
  | 'revive_orphaned_knowledge'
  | 'free_exploration';
type InquiryStatus = 'queued' | 'advancing' | 'verified' | 'dismissed';
type InquiryOutcome = 'handed_off' | 'completed' | 'skipped' | 'rejected';
type InquiryWitnessRef = { readonly id: string; readonly rev: number; readonly epoch: string };
type InquiryBacklogEntry = {
  readonly dedupKey: string;
  readonly kind: InquiryKind;
  readonly subjectIds: readonly string[];
  readonly rationale: string;
  readonly suggestedSmallBudget: number;
  readonly attempts: number;
  readonly status: InquiryStatus;
  readonly outcome?: InquiryOutcome;
  readonly outcomeReason?: string;
  readonly handoffRef?: string;
  readonly resolvedAt?: string;
  readonly witnessRefs?: readonly InquiryWitnessRef[];
  readonly inquiryVersion: 1;
};

const INQUIRY_KINDS = new Set<string>([
  'reverify_stale_exam_spec',
  'reconcile_school_vs_official_rubric',
  'investigate_repeatedly_failing_concept',
  'resolve_textbook_contradiction',
  'revive_orphaned_knowledge',
  'free_exploration',
]);
const STATUSES = new Set<string>(['queued', 'advancing', 'verified', 'dismissed']);
const OUTCOMES = new Set<string>(['handed_off', 'completed', 'skipped', 'rejected']);

function parseWitnessRefs(value: unknown): readonly InquiryWitnessRef[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('研究议程见证列表无效。');
  const refs: InquiryWitnessRef[] = [];
  for (const item of value.slice(0, 16)) {
    const rec = requireObj(item, '研究议程见证条目无效。');
    if (!isNonEmptyStr(rec.id) || !isPosInt(rec.rev) || !isNonEmptyStr(rec.epoch)) {
      throw new Error('研究议程见证字段无效。');
    }
    refs.push({ id: rec.id.trim().slice(0, 128), rev: rec.rev, epoch: rec.epoch.trim().slice(0, 64) });
  }
  return refs;
}

function inquiryBacklogEntry(value: unknown): InquiryBacklogEntry {
  const raw = requireObj(value, '研究议程条目格式无效。');
  if (!isNonEmptyStr(raw.dedupKey)) throw new Error('研究议程条目缺少去重键。');
  if (typeof raw.kind !== 'string' || !INQUIRY_KINDS.has(raw.kind)) {
    throw new Error('研究议程条目类型无效。');
  }
  if (!isNonEmptyStr(raw.rationale)) throw new Error('研究议程条目缺少理由。');
  if (
    typeof raw.suggestedSmallBudget !== 'number' ||
    !(raw.suggestedSmallBudget > 0) ||
    raw.suggestedSmallBudget > 10
  ) {
    throw new Error('研究议程条目预算无效。');
  }
  if (!isNonNegInt(raw.attempts)) throw new Error('研究议程条目尝试次数无效。');
  if (typeof raw.status !== 'string' || !STATUSES.has(raw.status)) {
    throw new Error('研究议程条目状态无效。');
  }
  if (raw.outcome !== undefined && (typeof raw.outcome !== 'string' || !OUTCOMES.has(raw.outcome))) {
    throw new Error('研究议程条目处置结果无效。');
  }
  const witnessRefs = parseWitnessRefs(raw.witnessRefs);
  const resolvedAt = isNonEmptyStr(raw.resolvedAt) && Number.isFinite(Date.parse(raw.resolvedAt))
    ? raw.resolvedAt.trim()
    : undefined;
  return {
    dedupKey: raw.dedupKey.trim().slice(0, 200),
    kind: raw.kind as InquiryKind,
    subjectIds: stringList(raw.subjectIds, 12),
    rationale: raw.rationale.trim().slice(0, 600),
    suggestedSmallBudget: Math.round(raw.suggestedSmallBudget * 100) / 100,
    attempts: raw.attempts,
    status: raw.status as InquiryStatus,
    ...(raw.outcome ? { outcome: raw.outcome as InquiryOutcome } : {}),
    ...(isNonEmptyStr(raw.outcomeReason) ? { outcomeReason: raw.outcomeReason.trim().slice(0, 400) } : {}),
    ...(isNonEmptyStr(raw.handoffRef) ? { handoffRef: raw.handoffRef.trim().slice(0, 160) } : {}),
    ...(resolvedAt ? { resolvedAt } : {}),
    ...(witnessRefs?.length ? { witnessRefs } : {}),
    inquiryVersion: 1,
  };
}

export default defineFact({ type: 'companion.inquiryBacklogEntry', schema: { parse: inquiryBacklogEntry } });
