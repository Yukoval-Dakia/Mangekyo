import type { Json, Revision } from '@mangekyo/kernel';

export const inquiryBacklogEntryType = 'companion.inquiryBacklogEntry';
export const proposeInquiryCommand = 'companion.proposeInquiry';

export const MAX_QUEUED_INQUIRIES = 50;

export type InquiryKind =
  | 'reverify_stale_exam_spec'
  | 'reconcile_school_vs_official_rubric'
  | 'investigate_repeatedly_failing_concept'
  | 'resolve_textbook_contradiction'
  | 'revive_orphaned_knowledge'
  | 'free_exploration';

export type InquiryStatus = 'queued' | 'advancing' | 'verified' | 'dismissed';

export type InquiryBacklogEntry = {
  readonly dedupKey: string;
  readonly kind: InquiryKind;
  readonly subjectIds: readonly string[];
  readonly rationale: string;
  readonly suggestedSmallBudget: number;
  readonly attempts: number;
  readonly status: InquiryStatus;
  readonly inquiryVersion: 1;
};

const INQUIRY_KINDS: readonly InquiryKind[] = [
  'reverify_stale_exam_spec',
  'reconcile_school_vs_official_rubric',
  'investigate_repeatedly_failing_concept',
  'resolve_textbook_contradiction',
  'revive_orphaned_knowledge',
  'free_exploration',
];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function inquiryBacklogEntry(value: unknown): InquiryBacklogEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('研究议程条目格式无效。');
  const raw = value as Record<string, unknown>;
  if (!isNonEmptyString(raw.dedupKey)) throw new Error('研究议程条目缺少去重键。');
  if (!INQUIRY_KINDS.some(kind => kind === raw.kind)) throw new Error('研究议程条目类型无效。');
  if (!isNonEmptyString(raw.rationale)) throw new Error('研究议程条目缺少理由。');
  if (typeof raw.suggestedSmallBudget !== 'number' || !(raw.suggestedSmallBudget > 0) || raw.suggestedSmallBudget > 10) {
    throw new Error('研究议程条目预算无效。');
  }
  if (typeof raw.attempts !== 'number' || !Number.isSafeInteger(raw.attempts) || raw.attempts < 0) {
    throw new Error('研究议程条目尝试次数无效。');
  }
  if (raw.status !== 'queued' && raw.status !== 'advancing' && raw.status !== 'verified' && raw.status !== 'dismissed') {
    throw new Error('研究议程条目状态无效。');
  }
  const subjectIds = Array.isArray(raw.subjectIds)
    ? raw.subjectIds.filter(isNonEmptyString).map(id => id.trim()).slice(0, 12)
    : [];
  return {
    dedupKey: raw.dedupKey.trim().slice(0, 200),
    kind: raw.kind as InquiryKind,
    subjectIds,
    rationale: raw.rationale.trim().slice(0, 600),
    suggestedSmallBudget: Math.round(raw.suggestedSmallBudget * 100) / 100,
    attempts: raw.attempts,
    status: raw.status,
    inquiryVersion: 1,
  };
}

export type ProposeInquiryInput = {
  readonly id: string;
  readonly entry: Omit<InquiryBacklogEntry, 'attempts' | 'status' | 'inquiryVersion'>;
  /** Present when the same dedupKey already exists and this command re-queues or refreshes it. */
  readonly existingRev?: Revision;
  readonly queuedCount: number;
};

export function parseProposeInquiryInput(value: unknown): ProposeInquiryInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('研究议程提议格式无效。');
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) throw new Error('研究议程提议缺少稳定标识。');
  const parsed = inquiryBacklogEntry({ ...(raw.entry as Record<string, unknown> ?? {}), attempts: 0, status: 'queued' });
  const existingRev = typeof raw.existingRev === 'number' && Number.isSafeInteger(raw.existingRev) && raw.existingRev > 0
    ? raw.existingRev
    : undefined;
  const queuedCount = typeof raw.queuedCount === 'number' && Number.isSafeInteger(raw.queuedCount) && raw.queuedCount >= 0
    ? raw.queuedCount
    : MAX_QUEUED_INQUIRIES;
  return {
    id,
    entry: {
      dedupKey: parsed.dedupKey,
      kind: parsed.kind,
      subjectIds: parsed.subjectIds,
      rationale: parsed.rationale,
      suggestedSmallBudget: parsed.suggestedSmallBudget,
    },
    ...(existingRev !== undefined ? { existingRev: existingRev as Revision } : {}),
    queuedCount,
  };
}

/** Backlog admission: bounded queue, and a dismissed entry stays out unless its rationale materially changed. */
export function inquiryAdmissionDecision(
  existing: InquiryBacklogEntry | null,
  queuedCount: number,
): 'create' | 'requeue' | 'reject_full' | 'reject_closed' {
  if (existing === null) return queuedCount < MAX_QUEUED_INQUIRIES ? 'create' : 'reject_full';
  if (existing.status === 'dismissed') return 'reject_closed';
  if (existing.status === 'verified') return 'reject_closed';
  return 'requeue';
}

export function serializeInquiryBacklogEntry(entry: InquiryBacklogEntry): Json {
  return JSON.parse(JSON.stringify(entry)) as Json;
}
