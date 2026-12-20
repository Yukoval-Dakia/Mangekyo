import { defineCommand, type FactWrite } from '@mangekyo/kernel';
import { assetType, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { storagePurpose } from '../views/library-values.ts';
import {
  prepareTargetedActionCommand, prepareTargetedActionInput, targetedActionType,
} from '../views/targeted-action-values.ts';
import { allowsPurpose } from '../views/validation.ts';
import { questionOf } from '../views/workbook-read-helpers.ts';
import { workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType } from '../views/workbook-values.ts';

export default defineCommand({
  type: prepareTargetedActionCommand,
  destructive: false,
  requiredPurpose: storagePurpose,
  schema: { parse: prepareTargetedActionInput },
  async write(ctx, { id, data }): Promise<readonly FactWrite[]> {
    const { anchor } = data;
    const paperFact = await ctx.read.fact(anchor.paperId, { mode: 'following' });
    if (
      paperFact.type !== workbookPaperType ||
      paperFact.ref.rev !== anchor.paperRev ||
      paperFact.accessEpoch !== anchor.paperAccessEpoch ||
      !allowsPurpose(paperFact.purpose, 'teaching')
    ) {
      throw new Error('锚点原卷版本或授权已变化。');
    }
    const paper = workbookPaper(paperFact.value);
    if (!questionOf(paper, anchor.itemId)) throw new Error('锚点题位不存在于当前原卷版本。');
    const attemptFact = await ctx.read.fact(anchor.attemptId, { mode: 'following' });
    if (
      attemptFact.type !== workbookAttemptType ||
      attemptFact.ref.rev !== anchor.attemptRev ||
      attemptFact.accessEpoch !== anchor.attemptAccessEpoch ||
      !allowsPurpose(attemptFact.purpose, 'teaching')
    ) {
      throw new Error('锚点作答版本或授权已变化。');
    }
    const attempt = workbookAttempt(attemptFact.value);
    if (attempt.paperId !== anchor.paperId || !questionOf(attempt.paper, anchor.itemId)) {
      throw new Error('锚点作答与原卷题位不匹配。');
    }
    if (anchor.surface.id !== anchor.paperId) {
      const surfaceFact = await ctx.read.fact(anchor.surface.id, { mode: 'following' });
      if (surfaceFact.ref.rev !== anchor.surface.rev || !allowsPurpose(surfaceFact.purpose, 'teaching')) {
        throw new Error('目标表面版本或授权已变化。');
      }
    }
    for (const item of data.items ?? []) {
      const qFact = await ctx.read.fact(item.questionId, { mode: 'following' });
      if (
        qFact.type !== assetType ||
        qFact.ref.rev !== item.rev ||
        qFact.accessEpoch !== item.accessEpoch ||
        !allowsPurpose(qFact.purpose, 'teaching')
      ) {
        throw new Error('候选题目版本或授权已变化。');
      }
      questionAsset(qFact.value);
      if (item.edgeId) {
        const edgeFact = await ctx.read.fact(item.edgeId, { mode: 'following' });
        if (
          edgeFact.type !== knowledgeEdgeType ||
          edgeFact.ref.rev !== item.edgeRev ||
          edgeFact.accessEpoch !== item.edgeAccessEpoch ||
          !allowsPurpose(edgeFact.purpose, 'teaching')
        ) {
          throw new Error('候选变式或概念关联边已变化。');
        }
      }
    }
    if (data.classroomDraft) {
      for (const conceptId of data.classroomDraft.conceptIds) {
        const cFact = await ctx.read.fact(conceptId, { mode: 'following' });
        if (cFact.type !== assetType || !allowsPurpose(cFact.purpose, 'teaching')) {
          throw new Error('靶向课堂概念未获教学授权。');
        }
      }
      if (data.classroomDraft.currentObject) {
        const obj = data.classroomDraft.currentObject;
        const oFact = await ctx.read.fact(obj.id, { mode: 'following' });
        if (
          oFact.ref.rev !== obj.rev ||
          oFact.accessEpoch !== obj.accessEpoch ||
          !allowsPurpose(oFact.purpose, 'teaching')
        ) {
          throw new Error('靶向课堂挂载材料版本或授权已变化。');
        }
      }
    }
    return [{
      kind: 'create',
      id,
      factType: targetedActionType,
      data,
      purpose: [storagePurpose],
    }];
  },
});
