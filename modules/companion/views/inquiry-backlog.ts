import type { Json, Revision } from '@mangekyo/kernel';
import { isNonEmptyStr, isNonNegInt, optionalRev, requireObj, stringList, toJson } from './faculty-parse.ts';

export const inquiryBacklogEntryType = 'companion.inquiryBacklogEntry';
export const proposeInquiryCommand = 'companion.proposeInquiry';
export const MAX_QUEUED_INQUIRIES = 50;

export type InquiryKind =
  | 'reverify_stale_exam_spec' | 'reconcile_school_vs_official_rubric' | 'investigate_repeatedly_failing_concept'
  | 'resolve_textbook_contradiction' | 'revive_orphaned_knowledge' | 'free_exploration';
export type InquiryStatus = 'queued' | 'advancing' | 'verified' | 'dismissed';
export type InquiryBacklogEntry = {
  readonly dedupKey: string; readonly kind: InquiryKind; readonly subjectIds: readonly string[];
  readonly rationale: string; readonly suggestedSmallBudget: number;
  readonly attempts: number; readonly status: InquiryStatus; readonly inquiryVersion: 1;
};
export type ProposeInquiryInput = {
  readonly id: string;
  readonly entry: Omit<InquiryBacklogEntry, 'attempts' | 'status' | 'inquiryVersion'>;
  readonly existingRev?: Revision;
  readonly queuedCount: number;
};

const INQUIRY_KINDS = new Set<string>([
  'reverify_stale_exam_spec', 'reconcile_school_vs_official_rubric', 'investigate_repeatedly_failing_concept',
  'resolve_textbook_contradiction', 'revive_orphaned_knowledge', 'free_exploration',
]);
const STATUSES = new Set<string>(['queued', 'advancing', 'verified', 'dismissed']);

export function inquiryBacklogEntry(value: unknown): InquiryBacklogEntry {
  const raw = requireObj(value, '研究议程条目格式无效。');
  if (!isNonEmptyStr(raw.dedupKey)) throw new Error('研究议程条目缺少去重键。');
  if (typeof raw.kind !== 'string' || !INQUIRY_KINDS.has(raw.kind)) throw new Error('研究议程条目类型无效。');
  if (!isNonEmptyStr(raw.rationale)) throw new Error('研究议程条目缺少理由。');
  if (typeof raw.suggestedSmallBudget !== 'number' || !(raw.suggestedSmallBudget > 0) || raw.suggestedSmallBudget > 10) {
    throw new Error('研究议程条目预算无效。');
  }
  if (!isNonNegInt(raw.attempts)) throw new Error('研究议程条目尝试次数无效。');
  if (typeof raw.status !== 'string' || !STATUSES.has(raw.status)) throw new Error('研究议程条目状态无效。');
  return {
    dedupKey: raw.dedupKey.trim().slice(0, 200),
    kind: raw.kind as InquiryKind,
    subjectIds: stringList(raw.subjectIds, 12),
    rationale: raw.rationale.trim().slice(0, 600),
    suggestedSmallBudget: Math.round(raw.suggestedSmallBudget * 100) / 100,
    attempts: raw.attempts,
    status: raw.status as InquiryStatus,
    inquiryVersion: 1,
  };
}

export function parseProposeInquiryInput(value: unknown): ProposeInquiryInput {
  const raw = requireObj(value, '研究议程提议格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  if (!id) throw new Error('研究议程提议缺少稳定标识。');
  const { dedupKey, kind, subjectIds, rationale, suggestedSmallBudget } = inquiryBacklogEntry({
    ...(raw.entry as Record<string, unknown> ?? {}), attempts: 0, status: 'queued',
  });
  const existingRev = optionalRev(raw.existingRev);
  return {
    id,
    entry: { dedupKey, kind, subjectIds, rationale, suggestedSmallBudget },
    ...(existingRev !== undefined ? { existingRev } : {}),
    queuedCount: isNonNegInt(raw.queuedCount) ? raw.queuedCount : MAX_QUEUED_INQUIRIES,
  };
}

export function inquiryAdmissionDecision(existing: InquiryBacklogEntry | null, queuedCount: number): 'create' | 'requeue' | 'reject_full' | 'reject_closed' {
  if (existing === null) return queuedCount < MAX_QUEUED_INQUIRIES ? 'create' : 'reject_full';
  return existing.status === 'dismissed' || existing.status === 'verified' ? 'reject_closed' : 'requeue';
}

export const serializeInquiryBacklogEntry: (entry: InquiryBacklogEntry) => Json = toJson;
