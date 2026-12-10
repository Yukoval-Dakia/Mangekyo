import { defineCommand, factId, isFactNotFound, type FactWrite, type Revision } from '@mangekyo/kernel';
import {
  inquiryAdmissionDecision, inquiryBacklogEntry, inquiryBacklogEntryType, parseProposeInquiryInput, proposeInquiryCommand,
  serializeInquiryBacklogEntry,
} from '../views/inquiry-backlog.ts';
import { researchPurpose } from '../views/research.ts';

class InquiryInputError extends Error {}

export default defineCommand({
  type: proposeInquiryCommand,
  destructive: false,
  schema: { parse: parseProposeInquiryInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    let existing: ReturnType<typeof inquiryBacklogEntry> | null = null;
    let existingRev: Revision | null = null;
    try {
      const fact = await ctx.read.fact(factId(input.id), { mode: 'following' });
      if (fact.type !== inquiryBacklogEntryType) throw new InquiryInputError('议程标识被其他对象占用。');
      existingRev = fact.ref.rev;
      existing = inquiryBacklogEntry(fact.value);
    } catch (error) {
      if (!isFactNotFound(error)) throw error;
    }
    const decision = inquiryAdmissionDecision(existing, input.queuedCount);
    if (decision === 'reject_full') throw new InquiryInputError('研究议程已满，请先消化或撤销既有条目。');
    if (decision === 'reject_closed') throw new InquiryInputError('该研究线索已关闭，不重复排队。');
    if (existing !== null && input.existingRev !== existingRev) throw new InquiryInputError('研究议程条目版本已变更。');

    if (decision === 'create') {
      return [{
        kind: 'create',
        id: factId(input.id),
        factType: inquiryBacklogEntryType,
        purpose: ['storage', researchPurpose],
        data: serializeInquiryBacklogEntry({ ...input.entry, attempts: 0, status: 'queued', inquiryVersion: 1 }),
      }];
    }
    // requeue: refresh rationale/subjects, keep accumulated attempts, back to queued.
    return [{
      kind: 'revise',
      id: factId(input.id),
      expectedRev: existingRev!,
      data: serializeInquiryBacklogEntry({
        ...input.entry,
        attempts: existing!.attempts,
        status: 'queued',
        inquiryVersion: 1,
      }),
    }];
  },
});
