import type { CommandContext, FactId, FactRevisionBasis } from '@mangekyo/kernel';
import { allowsPurpose } from '../../views/validation.ts';
import {
  parseWorkbookAttachmentSource, WorkbookAttachmentError, type WorkbookQuestionAttachments,
} from '../../views/workbook-attachments.ts';

export async function authorizeWorkbookSubmissionAttachments(
  ctx: CommandContext, paperId: FactId,
  attachments: WorkbookQuestionAttachments | undefined, requiredPurposes: readonly string[],
): Promise<readonly FactRevisionBasis[] | undefined> {
  if (!attachments) return undefined;
  const basisById = new Map<FactId, FactRevisionBasis>();
  for (const [questionId, entries] of Object.entries(attachments)) {
    for (const entry of entries) {
      const snapshot = await ctx.read.fact(entry.originalId, { mode: 'following' });
      if (snapshot.ref.learner !== ctx.learner) throw new WorkbookAttachmentError('denied', '单题附件不属于当前学习者。');
      if (snapshot.ref.rev !== entry.rev) throw new WorkbookAttachmentError('changed', '单题图片原件版本或权限已变更，请重新上传后再交卷。');
      if (!parseWorkbookAttachmentSource(snapshot, paperId, questionId)) {
        throw new WorkbookAttachmentError('changed', '所选原件不是本题有效的图片附件。');
      }
      if (requiredPurposes.some(req => !allowsPurpose(snapshot.purpose, req))) {
        throw new WorkbookAttachmentError('denied', '单题图片原件缺少本次作答所需的用途授权。');
      }
      const existing = basisById.get(entry.originalId);
      if (existing && (existing.rev !== entry.rev || existing.epoch !== snapshot.accessEpoch)) {
        throw new WorkbookAttachmentError('changed', '同一原件在本次提交中的版本不一致。');
      }
      basisById.set(entry.originalId, { id: entry.originalId, rev: entry.rev, epoch: snapshot.accessEpoch });
    }
  }
  return [...basisById.values()].sort((a, b) => a.id.localeCompare(b.id));
}
