import inquiryFact from '../facts/inquiry-backlog-entry.ts';

export const inquiryBacklogEntryType = inquiryFact.type;
export const inquiryBacklogEntry = inquiryFact.schema.parse;
export const proposeInquiryCommand = 'companion.proposeInquiry';
export const MAX_QUEUED_INQUIRIES = 50;

export type InquiryBacklogEntry = ReturnType<typeof inquiryBacklogEntry>;
export type InquiryKind = InquiryBacklogEntry['kind'];
export type InquiryStatus = InquiryBacklogEntry['status'];

export function inquiryAdmissionDecision(existing: InquiryBacklogEntry | null, queuedCount: number): 'create' | 'requeue' | 'reject_full' | 'reject_closed' {
  if (existing === null) return queuedCount < MAX_QUEUED_INQUIRIES ? 'create' : 'reject_full';
  return existing.status === 'dismissed' || existing.status === 'verified' ? 'reject_closed' : 'requeue';
}
