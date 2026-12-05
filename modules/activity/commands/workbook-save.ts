import { defineCommand, factId, isJson, stableId } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/facts/intake-document';
import { readIntakeWorkbookDiagram } from '@mangekyo/module-capture/facts/intake-question-cards';
import { openArithmeticPractice } from '@mangekyo/module-content/facts/arithmetic-practice';
import { storagePurpose } from '../library-values.ts';
import { textMaterial } from '../library-values.ts';
import {
  workspaceEntry,
  workspaceEntryType,
} from '../workspace-values.ts';
import { closedPosttest, retentionPaper, retentionPaperType, retentionTeachingPurpose } from '../retention-posttest.ts';
import { creation, object } from '../values.ts';
import { freezeWorkbookBank } from '../workbook-bank.ts';
import { arithmeticPracticePaper, arithmeticPracticePaperId, practiceCustody, practiceCustodyId, practiceCustodyType, sealedPracticePurpose } from '../sealed-practice.ts';
import { assetType, questionAsset, questionPrompt } from '@mangekyo/module-content/facts/asset-contract';
import {
  saveWorkbookPaperCommand,
  workbookAssessmentPurpose,
  workbookPaper,
  WorkbookSourceMismatch,
  workbookPaperType,
  type WorkbookQuestion,
} from '../workbook-values.ts';

function matchesWorkspaceQuestion(
  entry: ReturnType<typeof workspaceEntry>, question: WorkbookQuestion,
): boolean {
  if (entry.kind !== 'question' || question.kind === 'bank') return false;
  if (entry.body !== question.prompt) return false;
  if (question.kind === 'numeric') {
    const answer = typeof entry.answer === 'string' ? entry.answer.trim() : '';
    return answer !== '' && Number(answer) === question.answer;
  }
  if (question.kind === 'exact') {
    const answer = typeof entry.answer === 'string' ? entry.answer.trim() : '';
    return question.answers.length === 1 && question.answers[0] === answer;
  }
  return typeof entry.rubric === 'string' && entry.rubric.trim() === question.rubric;
}

export default defineCommand({
  type: saveWorkbookPaperCommand, destructive: false,
  schema: { parse(input: unknown) {
    const row = object(input);
    if (row.condition === sealedPracticePurpose) return {
      id:factId(String(row.id)), practice:{question:factId(String(row.questionId)),savedAt:String(row.savedAt)},
    };
    const sealed = row.condition === closedPosttest;
    if (row.bankDraft !== undefined) {
      if (sealed || row.data !== undefined || typeof row.id !== 'string' || !isJson(row.bankDraft) ||
          typeof row.savedAt !== 'string' || new Date(row.savedAt).toISOString() !== row.savedAt)
        throw new Error('题库组卷输入无效。');
      return { id: factId(row.id), bankDraft: row.bankDraft, savedAt: row.savedAt, sealed };
    }
    const expectedIntakeRev = row.expectedIntakeRev;
    if (expectedIntakeRev !== undefined &&
        (typeof expectedIntakeRev !== 'number' || !Number.isSafeInteger(expectedIntakeRev) || expectedIntakeRev < 1 || sealed)) {
      throw new Error('题卡版本无效。');
    }
    return { ...creation(sealed ? retentionPaper : workbookPaper).parse(input), sealed, expectedIntakeRev };
  } },
  write: async (ctx, input) => {
    if ('practice' in input && input.practice) {
      const {id, practice} = input;
      const question = await openArithmeticPractice(ctx.read,practice.question,undefined,storagePurpose);
      if (!question || id !== await arithmeticPracticePaperId(practice.question))
        throw new WorkbookSourceMismatch('来源题没有可发行的封闭练习版本。');
      const {id:sourceId,rev} = question.source.ref;
      arithmeticPracticePaper(question,practice.savedAt);
      return [{kind:'create',id:await practiceCustodyId(id),factType:practiceCustodyType,
        data:practiceCustody({kind:'sealed',question:{id:sourceId,rev},paper:{id,rev:1},savedAt:practice.savedAt}),
        purpose:[storagePurpose,'teaching']}];
    }
    const { id, sealed } = input;
    const data = input.bankDraft === undefined ? input.data : await freezeWorkbookBank(ctx.read, id, input.bankDraft, input.savedAt);
    if (!data || (input.bankDraft === undefined && data.questions.some(question => question.kind === 'bank')))
      throw new WorkbookSourceMismatch('题库题项须由发放命令冻结。');
    const expectedIntakeRev = 'expectedIntakeRev' in input ? input.expectedIntakeRev : undefined;
    if (expectedIntakeRev !== undefined) {
      if (data.materialId === null) throw new WorkbookSourceMismatch('题卡缺少来源材料。');
      const document = await ctx.read.fact(factId(stableId('intake-document', data.materialId)), { mode: 'following' });
      if (document.type !== intakeFactType || document.ref.rev !== expectedIntakeRev ||
          intakeDocument(document.value).materialId !== data.materialId)
        throw new WorkbookSourceMismatch('题卡已更新，请重新核对再生成练习。');
    }
    if (data.materialId !== null) {
      const source = await ctx.read.fact(factId(data.materialId), { mode: 'following' });
      textMaterial(source.value);
    }
    for (const question of data.questions) {
      if (question.kind === 'bank') continue;
      if (question.intakeDiagram && (data.materialId === null || question.intakeDiagram.source.rev !== expectedIntakeRev ||
          !await readIntakeWorkbookDiagram(ctx.read, factId(data.materialId), question.intakeDiagram)))
        throw new WorkbookSourceMismatch('原卷题图来源已变更，请重新核对。');
      const ref = question.sourceQuestionRef;
      if (!ref) continue;
      const source = await ctx.read.fact(factId(ref.id), { mode: 'pinned', rev: ref.rev });
      if (source.type === workspaceEntryType) {
        if (!matchesWorkspaceQuestion(workspaceEntry(source.value), question)) {
          throw new WorkbookSourceMismatch('引用的来源题目与冻结题项不一致。');
        }
        continue;
      }
      if (source.type !== assetType) {
        throw new WorkbookSourceMismatch('来源题目引用类型无效。');
      }
      try {
        if (questionPrompt(questionAsset(source.value)).trim() !== question.prompt.trim()) {
          throw new WorkbookSourceMismatch('引用的来源题目与冻结题项不一致。');
        }
      } catch (error) {
        if (error instanceof WorkbookSourceMismatch) throw error;
        throw new WorkbookSourceMismatch('引用的来源题目与冻结题项不一致。');
      }
    }
    return [
      {
        kind: 'create', id, factType: sealed ? retentionPaperType : workbookPaperType, data,
        purpose: sealed ? [storagePurpose, retentionTeachingPurpose]
          : data.assessmentRelease ? [storagePurpose, workbookAssessmentPurpose] : [storagePurpose],
      },
    ];
  },
});
