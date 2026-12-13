import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { readForCreation } from './research/current-fact.ts';
import { isNonEmptyStr, isNonNegInt, optionalRev, requireObj, toJson } from '../facts/shared/values.ts';
import {
  inquiryAdmissionDecision, inquiryBacklogEntry, inquiryBacklogEntryType, MAX_QUEUED_INQUIRIES,
  proposeInquiryCommand, type InquiryBacklogEntry,
} from '../views/inquiry-backlog.ts';
import { researchPurpose } from '../views/research.ts';

function parseProposeInquiryInput(value: unknown) {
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

class InquiryInputError extends Error {}

export default defineCommand({
  type: proposeInquiryCommand,
  destructive: false,
  schema: { parse: parseProposeInquiryInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const id = factId(input.id);
    const fact = await readForCreation(ctx.read, id);
    if (fact && fact.type !== inquiryBacklogEntryType) throw new InquiryInputError('议程标识被其他对象占用。');
    const existing = fact && inquiryBacklogEntry(fact.value);
    const decision = inquiryAdmissionDecision(existing, input.queuedCount);
    if (decision === 'reject_full') throw new InquiryInputError('研究议程已满，请先消化或撤销既有条目。');
    if (decision === 'reject_closed') throw new InquiryInputError('该研究线索已关闭，不重复排队。');
    if (fact && input.existingRev !== fact.ref.rev) throw new InquiryInputError('研究议程条目版本已变更。');

    const data = toJson<InquiryBacklogEntry>({
      ...input.entry, attempts: existing?.attempts ?? 0, status: 'queued', inquiryVersion: 1,
    });
    return fact === null
      ? [{ kind: 'create', id, factType: inquiryBacklogEntryType, purpose: ['storage', researchPurpose], data }]
      : [{ kind: 'revise', id, expectedRev: fact.ref.rev, data }];
  },
});
