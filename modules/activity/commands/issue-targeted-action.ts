import { defineCommand, type FactId, type FactSnapshot, type FactWrite } from '@mangekyo/kernel';
import { intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { captureSourceType } from '@mangekyo/module-capture/views/source';
import { assetType, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import { textbookPageType } from '@mangekyo/module-content/views/textbook-page';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { classroomFact, classroomType } from '../views/classroom-values.ts';
import { materialType, storagePurpose } from '../views/library-values.ts';
import { organizerNoteType } from '../views/organizer-note.ts';
import {
  issueTargetedActionCommand, issueTargetedActionInput, targetedAction, targetedActionType,
  type TargetedClassroomDraft, type TargetedSurfaceRef,
} from '../views/targeted-action-values.ts';
import { allowsPurpose, optionalRecord } from '../views/validation.ts';
import { workbookAttemptType, workbookPaper, workbookPaperType } from '../views/workbook-values.ts';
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
  type: issueTargetedActionCommand,
  destructive: true,
  requiredPurpose: storagePurpose,
  schema: { parse: issueTargetedActionInput },
  async write(ctx, { id, expectedRev, issuance }): Promise<readonly FactWrite[]> {
    const seen = new Map<string, FactSnapshot>();
    const loadStorage = async (targetId: FactId): Promise<FactSnapshot> =>
      ctx.read.fact(targetId, { mode: 'following' });
    const load = async (targetId: FactId): Promise<FactSnapshot> => {
      const cached = seen.get(targetId);
      if (cached) return cached;
      const fact = await ctx.read.fact(targetId, { mode: 'following', requirePurpose: 'teaching' });
      seen.set(targetId, fact);
      return fact;
    };

    const currentFact = await loadStorage(id);
    if (currentFact.type !== targetedActionType || currentFact.ref.rev !== expectedRev) {
      throw new Error('靶向候选版本已变化，请刷新后重试。');
    }
    const current = targetedAction(currentFact.value);
    if (current.stage !== 'candidate' || current.issuance !== null) {
      throw new Error('该靶向候选已发放或不可再次发放。');
    }

    const { anchor } = current;
    const paperFact = await load(anchor.paperId);
    if (
      paperFact.type !== workbookPaperType ||
      paperFact.ref.rev !== anchor.paperRev ||
      paperFact.accessEpoch !== anchor.paperAccessEpoch
    ) {
      throw new Error('原卷版本已漂移，请重新准备靶向候选。');
    }
    assertTeachingAuthorized(paperFact, '原卷未获教学授权或处于好奇隔离。');

    const attemptFact = await load(anchor.attemptId);
    if (
      attemptFact.type !== workbookAttemptType ||
      attemptFact.ref.rev !== anchor.attemptRev ||
      attemptFact.accessEpoch !== anchor.attemptAccessEpoch
    ) {
      throw new Error('原答版本已漂移，请重新准备靶向候选。');
    }
    assertTeachingAuthorized(attemptFact, '原答未获教学授权或处于好奇隔离。');

    if (anchor.sourceQuestionRef) {
      const srcFact = await load(anchor.sourceQuestionRef.id);
      if (
        srcFact.type !== assetType ||
        srcFact.ref.rev !== anchor.sourceQuestionRef.rev ||
        srcFact.accessEpoch !== anchor.sourceQuestionRef.accessEpoch
      ) {
        throw new Error('锚点源题版本或代次已变化。');
      }
      assertTeachingAuthorized(srcFact, '锚点源题未获教学授权或处于好奇隔离。');
      questionAsset(srcFact.value);
    }

    for (const conceptId of anchor.conceptIds) {
      const cFact = await load(conceptId);
      const cVal = optionalRecord(cFact.value);
      if (cFact.type !== assetType || cVal?.kind !== 'concept' || cVal.mergedInto) {
        throw new Error('锚点知识点已失效或合并。');
      }
      assertTeachingAuthorized(cFact, '锚点知识点未获教学授权或处于好奇隔离。');
    }

    const surfaceFact = await load(anchor.surface.id);
    if (!matchesSurfaceType(anchor.surface.kind, surfaceFact) || surfaceFact.ref.rev !== anchor.surface.rev) {
      throw new Error('目标表面类型或版本已变化。');
    }
    assertTeachingAuthorized(surfaceFact, '目标表面未获教学授权或处于好奇隔离。');

    for (const item of current.items ?? []) {
      const qFact = await load(item.questionId);
      if (qFact.type !== assetType || qFact.ref.rev !== item.rev || qFact.accessEpoch !== item.accessEpoch) {
        throw new Error('候选题目版本或代次已变化。');
      }
      assertTeachingAuthorized(qFact, '候选题目未获教学授权或处于好奇隔离。');
      questionAsset(qFact.value);
      if (item.edgeId) {
        const edgeFact = await load(item.edgeId);
        if (
          edgeFact.type !== knowledgeEdgeType ||
          edgeFact.ref.rev !== item.edgeRev ||
          edgeFact.accessEpoch !== item.edgeAccessEpoch
        ) {
          throw new Error('候选知识边版本或代次已变化。');
        }
        assertTeachingAuthorized(edgeFact, '候选知识边未获教学授权或处于好奇隔离。');
      }
    }

    if (current.classroomDraft) {
      for (const conceptId of current.classroomDraft.conceptIds) {
        const cFact = await load(conceptId);
        const cVal = optionalRecord(cFact.value);
        if (cFact.type !== assetType || cVal?.kind !== 'concept' || cVal.mergedInto) {
          throw new Error('靶向课堂知识点已失效或合并。');
        }
        assertTeachingAuthorized(cFact, '靶向课堂知识点未获教学授权或处于好奇隔离。');
      }
      if (current.classroomDraft.currentObject) {
        const obj = current.classroomDraft.currentObject;
        const oFact = await load(obj.id);
        if (
          !matchesClassroomObjectType(obj.kind, oFact) ||
          oFact.ref.rev !== obj.rev ||
          oFact.accessEpoch !== obj.accessEpoch
        ) {
          throw new Error('靶向课堂挂载对象类型、版本或代次已变化。');
        }
        assertTeachingAuthorized(oFact, '靶向课堂挂载对象未获教学授权或处于好奇隔离。');
      }
    }

    for (const b of current.basis) {
      const bFact = await load(b.id);
      if (bFact.type !== b.type || bFact.ref.rev !== b.rev || bFact.accessEpoch !== b.accessEpoch) {
        throw new Error('靶向候选依据版本或代次已变化。');
      }
      assertTeachingAuthorized(bFact, '靶向候选依据未获教学授权或处于好奇隔离。');
    }

    if (issuance.kind === 'paper') {
      if (current.kind === 'targeted_classroom') throw new Error('靶向课堂不能绑定试卷发放。');
      const issued = await loadStorage(issuance.paperId);
      if (issued.type !== workbookPaperType || issued.ref.rev !== issuance.paperRev || isCuriosityIsolated(issued)) {
        throw new Error('实际发放的练习卷不存在、版本不匹配或不可用。');
      }
      const issuedPaper = workbookPaper(issued.value);
      const expectedItems = current.items ?? [];
      if (issuedPaper.questions.length !== expectedItems.length) {
        throw new Error('实际发放的练习卷题数与候选不一致。');
      }
      for (const [idx, item] of expectedItems.entries()) {
        const q = issuedPaper.questions[idx];
        if (q?.sourceQuestionRef?.id !== item.questionId || q.sourceQuestionRef.rev !== item.rev) {
          throw new Error('实际发放的练习卷题目与候选不一致。');
        }
      }
    } else {
      if (current.kind !== 'targeted_classroom') throw new Error('微卷或变式不能绑定课堂发放。');
      const issued = await load(issuance.classroomId);
      if (issued.type !== classroomType || issued.ref.rev !== issuance.classroomRev) {
        throw new Error('实际发放的靶向课堂不存在或版本不匹配。');
      }
      assertTeachingAuthorized(issued, '实际发放的靶向课堂未获教学授权或处于好奇隔离。');
      const room = classroomFact(issued.value);
      if (room.sessionId !== issuance.sessionId) {
        throw new Error('实际发放的靶向课堂会话与回执不匹配。');
      }
    }

    return [{
      kind: 'correct',
      id,
      expectedRev,
      data: { ...current, stage: 'issued', issuance },
    }];
  },
});
