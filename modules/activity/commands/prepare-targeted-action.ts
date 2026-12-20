import { defineCommand, type FactId, type FactSnapshot, type FactWrite } from '@mangekyo/kernel';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { assetType, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { classroomType } from '../views/classroom-values.ts';
import { materialType, storagePurpose } from '../views/library-values.ts';
import { organizerNoteType } from '../views/organizer-note.ts';
import {
  prepareTargetedActionCommand, prepareTargetedActionInput, targetedActionType,
  type TargetedClassroomDraft, type TargetedSurfaceRef,
} from '../views/targeted-action-values.ts';
import { allowsPurpose, optionalRecord } from '../views/validation.ts';
import { feedbackOf, questionOf } from '../views/workbook-read-helpers.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
} from '../views/workbook-values.ts';
import { workspaceEntry, workspaceEntryType } from '../views/workspace-entry-values.ts';

function assertTeachingAuthorized(fact: FactSnapshot, message: string): void {
  if (!allowsPurpose(fact.purpose, 'teaching') || isCuriosityIsolated(fact)) {
    throw new Error(message);
  }
}

function matchesSurfaceType(kind: TargetedSurfaceRef['kind'], fact: FactSnapshot): boolean {
  if (kind === 'paper') return fact.type === workbookPaperType;
  if (kind === 'classroom') return fact.type === classroomType;
  return fact.type === materialType || fact.type === intakeFactType || fact.type === captureSourceType;
}

function matchesClassroomObjectType(
  kind: NonNullable<TargetedClassroomDraft['currentObject']>['kind'],
  fact: FactSnapshot,
): boolean {
  if (kind === 'attempt') return fact.type === workbookAttemptType;
  if (kind === 'material') {
    return fact.type === materialType || fact.type === intakeFactType || fact.type === captureSourceType;
  }
  return fact.type === textbookPageType || fact.type === organizerNoteType ||
    (fact.type === workspaceEntryType && workspaceEntry(fact.value).kind === 'page');
}

export default defineCommand({
  type: prepareTargetedActionCommand,
  destructive: false,
  requiredPurpose: storagePurpose,
  schema: { parse: prepareTargetedActionInput },
  async write(ctx, { id, data }): Promise<readonly FactWrite[]> {
    const seen = new Map<string, FactSnapshot>();
    const load = async (targetId: FactId): Promise<FactSnapshot> => {
      const cached = seen.get(targetId);
      if (cached) return cached;
      const fact = await ctx.read.fact(targetId, { mode: 'following', requirePurpose: 'teaching' });
      seen.set(targetId, fact);
      return fact;
    };

    const { anchor } = data;
    const paperFact = await load(anchor.paperId);
    if (
      paperFact.type !== workbookPaperType ||
      paperFact.ref.rev !== anchor.paperRev ||
      paperFact.accessEpoch !== anchor.paperAccessEpoch
    ) {
      throw new Error('锚点原卷版本或授权已变化。');
    }
    assertTeachingAuthorized(paperFact, '锚点原卷未获教学授权或处于好奇隔离。');
    const paper = workbookPaper(paperFact.value);
    const paperItem = questionOf(paper, anchor.itemId);
    if (!paperItem) throw new Error('锚点题位不存在于当前原卷版本。');

    const attemptFact = await load(anchor.attemptId);
    if (
      attemptFact.type !== workbookAttemptType ||
      attemptFact.ref.rev !== anchor.attemptRev ||
      attemptFact.accessEpoch !== anchor.attemptAccessEpoch
    ) {
      throw new Error('锚点作答版本或授权已变化。');
    }
    assertTeachingAuthorized(attemptFact, '锚点作答未获教学授权或处于好奇隔离。');
    const attempt = workbookAttempt(attemptFact.value);
    const feedback = feedbackOf(attempt, anchor.itemId);
    if (
      attempt.paperId !== anchor.paperId ||
      !sameWorkbookJson(attempt.paper, paper) ||
      !questionOf(attempt.paper, anchor.itemId) ||
      !feedback ||
      (feedback.result !== 'incorrect' && feedback.result !== 'partial' && feedback.result !== 'pending')
    ) {
      throw new Error('锚点作答与当前薄弱题位不匹配。');
    }

    if (paperItem.sourceQuestionRef && (
      !anchor.sourceQuestionRef ||
      anchor.sourceQuestionRef.id !== paperItem.sourceQuestionRef.id ||
      anchor.sourceQuestionRef.rev !== paperItem.sourceQuestionRef.rev
    )) {
      throw new Error('锚点源题引用与原卷题位不一致。');
    }
    if (anchor.sourceQuestionRef) {
      const srcFact = await load(anchor.sourceQuestionRef.id);
      if (
        srcFact.type !== assetType ||
        srcFact.ref.rev !== anchor.sourceQuestionRef.rev ||
        srcFact.accessEpoch !== anchor.sourceQuestionRef.accessEpoch
      ) {
        throw new Error('锚点源题版本或授权已变化。');
      }
      assertTeachingAuthorized(srcFact, '锚点源题未获教学授权或处于好奇隔离。');
      questionAsset(srcFact.value);
    }

    for (const conceptId of anchor.conceptIds) {
      const cFact = await load(conceptId);
      const cVal = optionalRecord(cFact.value);
      if (cFact.type !== assetType || cVal?.kind !== 'concept' || cVal.mergedInto) {
        throw new Error('锚点知识点无效或已合并。');
      }
      assertTeachingAuthorized(cFact, '锚点知识点未获教学授权或处于好奇隔离。');
    }

    const surfaceFact = await load(anchor.surface.id);
    if (!matchesSurfaceType(anchor.surface.kind, surfaceFact) || surfaceFact.ref.rev !== anchor.surface.rev) {
      throw new Error('目标表面类型或版本已变化。');
    }
    assertTeachingAuthorized(surfaceFact, '目标表面未获教学授权或处于好奇隔离。');

    const requiredBasisIds = new Set<string>([
      anchor.paperId,
      anchor.attemptId,
      anchor.surface.id,
      ...(anchor.sourceQuestionRef ? [anchor.sourceQuestionRef.id] : []),
      ...anchor.conceptIds,
    ]);

    for (const item of data.items ?? []) {
      const qFact = await load(item.questionId);
      if (
        qFact.type !== assetType ||
        qFact.ref.rev !== item.rev ||
        qFact.accessEpoch !== item.accessEpoch
      ) {
        throw new Error('候选题目版本或授权已变化。');
      }
      assertTeachingAuthorized(qFact, '候选题目未获教学授权或处于好奇隔离。');
      questionAsset(qFact.value);
      requiredBasisIds.add(item.questionId);
      if (item.edgeId) {
        const edgeFact = await load(item.edgeId);
        if (
          edgeFact.type !== knowledgeEdgeType ||
          edgeFact.ref.rev !== item.edgeRev ||
          edgeFact.accessEpoch !== item.edgeAccessEpoch
        ) {
          throw new Error('候选变式或概念关联边已变化。');
        }
        assertTeachingAuthorized(edgeFact, '候选关联边未获教学授权或处于好奇隔离。');
        requiredBasisIds.add(item.edgeId);
      }
    }

    if (data.classroomDraft) {
      for (const conceptId of data.classroomDraft.conceptIds) {
        const cFact = await load(conceptId);
        const cVal = optionalRecord(cFact.value);
        if (cFact.type !== assetType || cVal?.kind !== 'concept' || cVal.mergedInto) {
          throw new Error('靶向课堂概念无效或已合并。');
        }
        assertTeachingAuthorized(cFact, '靶向课堂概念未获教学授权或处于好奇隔离。');
        requiredBasisIds.add(conceptId);
      }
      if (data.classroomDraft.currentObject) {
        const obj = data.classroomDraft.currentObject;
        const oFact = await load(obj.id);
        if (
          !matchesClassroomObjectType(obj.kind, oFact) ||
          oFact.ref.rev !== obj.rev ||
          oFact.accessEpoch !== obj.accessEpoch
        ) {
          throw new Error('靶向课堂挂载对象类型、版本或代次已变化。');
        }
        assertTeachingAuthorized(oFact, '靶向课堂挂载对象未获教学授权或处于好奇隔离。');
        requiredBasisIds.add(obj.id);
      }
    }

    const basisById = new Map(data.basis.map(b => [b.id, b]));
    for (const reqId of requiredBasisIds) {
      if (!basisById.has(reqId as FactId)) {
        throw new Error('靶向候选依据清单缺少必需引用。');
      }
    }
    for (const b of data.basis) {
      const bFact = await load(b.id);
      if (bFact.type !== b.type || bFact.ref.rev !== b.rev || bFact.accessEpoch !== b.accessEpoch) {
        throw new Error('靶向候选依据版本或代次已变化。');
      }
      assertTeachingAuthorized(bFact, '靶向候选依据未获教学授权或处于好奇隔离。');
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
