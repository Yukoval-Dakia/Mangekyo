import { defineCommand, factId, isJson, stableId } from '@mangekyo/kernel';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { readIntakeWorkbookDiagram } from '@mangekyo/module-capture/views/intake-question-cards';
import { openArithmeticPractice } from '@mangekyo/module-content/views/arithmetic-practice';
import { storagePurpose, textMaterial } from '../views/library-values.ts';
import { closedPosttest, retentionPaper, retentionPaperType } from '../views/retention-posttest.ts';
import { arithmeticPracticePaper, arithmeticPracticePaperId, practiceCustodyId } from '../views/sealed-practice.ts';
import { practiceCustody, practiceCustodyType, sealedPracticePurpose } from '../views/practice-custody-values.ts';
import { isPositiveRevision } from '../views/validation.ts';
import { creation, object } from '../views/study-values.ts';
import { freezeWorkbookBank } from '../views/workbook-bank.ts';
import {
  saveWorkbookPaperCommand, workbookPaper, workbookPaperType, WorkbookSourceMismatch,
} from '../views/workbook-values.ts';
import { matchesSourceQuestion } from '../views/workbook-source-question.ts';
import { workbookPurposes } from './workbook/purposes.ts';

export default defineCommand({
  type: saveWorkbookPaperCommand, destructive: false,
  schema: {
    parse(input: unknown) {
      const row = object(input);
      if (row.condition === sealedPracticePurpose) {
        return { id: factId(String(row.id)), practice: { question: factId(String(row.questionId)), savedAt: String(row.savedAt) } };
      }
      const sealed = row.condition === closedPosttest;
      if (row.bankDraft !== undefined) {
        const { allowUnverifiedPractice } = row;
        if (sealed || row.data !== undefined || typeof row.id !== 'string' || !isJson(row.bankDraft) ||
            (allowUnverifiedPractice !== undefined && allowUnverifiedPractice !== true) ||
            typeof row.savedAt !== 'string' || new Date(row.savedAt).toISOString() !== row.savedAt) throw new Error('题库组卷输入无效。');
        return {
          id: factId(row.id), bankDraft: row.bankDraft, savedAt: row.savedAt, sealed,
          ...(allowUnverifiedPractice ? { allowUnverifiedPractice } : {}),
        };
      }
      const { expectedIntakeRev } = row;
      if (expectedIntakeRev !== undefined && (!isPositiveRevision(expectedIntakeRev) || sealed)) throw new Error('题卡版本无效。');
      return { ...creation(sealed ? retentionPaper : workbookPaper).parse(input), sealed, expectedIntakeRev };
    },
  },
  write: async (ctx, input) => {
    const { id } = input;
    if ('practice' in input && input.practice) {
      const { practice } = input;
      const question = await openArithmeticPractice(ctx.read, practice.question, undefined, storagePurpose);
      if (!question || id !== await arithmeticPracticePaperId(practice.question)) {
        throw new WorkbookSourceMismatch('来源题没有可发行的封闭练习版本。');
      }
      arithmeticPracticePaper(question, practice.savedAt);
      const { id: sourceId, rev } = question.source.ref;
      return [{
        kind: 'create', id: await practiceCustodyId(id), factType: practiceCustodyType, purpose: [storagePurpose, 'teaching'],
        data: practiceCustody({ kind: 'sealed', question: { id: sourceId, rev }, paper: { id, rev: 1 }, savedAt: practice.savedAt }),
      }];
    }
    const { sealed } = input;
    const isBank = 'bankDraft' in input;
    const data = isBank
      ? await freezeWorkbookBank(ctx.read, id, input.bankDraft, input.savedAt, input.allowUnverifiedPractice === true) : input.data;
    if (!data || (!isBank && data.questions.some(q => q.kind === 'bank'))) {
      throw new WorkbookSourceMismatch('题库题项须由发放命令冻结。');
    }
    const expectedIntakeRev = 'expectedIntakeRev' in input ? input.expectedIntakeRev : undefined;
    if (expectedIntakeRev !== undefined) {
      if (data.materialId === null) throw new WorkbookSourceMismatch('题卡缺少来源材料。');
      const doc = await ctx.read.fact(factId(stableId('intake-document', data.materialId)), { mode: 'following' });
      if (doc.type !== intakeFactType || doc.ref.rev !== expectedIntakeRev || intakeDocument(doc.value).materialId !== data.materialId) {
        throw new WorkbookSourceMismatch('题卡已更新，请重新核对再生成练习。');
      }
    }
    if (data.materialId !== null) textMaterial((await ctx.read.fact(factId(data.materialId), { mode: 'following' })).value);
    for (const question of data.questions) {
      if (question.kind === 'bank') continue;
      if (question.intakeDiagram && (data.materialId === null || question.intakeDiagram.source.rev !== expectedIntakeRev ||
          !await readIntakeWorkbookDiagram(ctx.read, factId(data.materialId), question.intakeDiagram))) {
        throw new WorkbookSourceMismatch('原卷题图来源已变更，请重新核对。');
      }
      const ref = question.sourceQuestionRef;
      if (question.intakeBasis && (!ref || !expectedIntakeRev ||
          !question.intakeBasis.some(w => w.id === data.materialId) ||
          !question.intakeBasis.some(w => w.type === intakeFactType && w.rev === expectedIntakeRev &&
            w.id === stableId('intake-document', data.materialId!)))) {
        throw new WorkbookSourceMismatch('拍卷题须按当前原件核对后发放。');
      }
      if (!ref) continue;
      const source = await ctx.read.fact(factId(ref.id), { mode: 'pinned', rev: ref.rev });
      if (!matchesSourceQuestion(source, question)) {
        throw new WorkbookSourceMismatch('题面或判分依据无法与来源题版核对。请核对原题，或移除题源后另存独立副本。');
      }
    }
    return [{
      kind: 'create', id, factType: sealed ? retentionPaperType : workbookPaperType, data,
      purpose: workbookPurposes(data, sealed === true).fact,
    }];
  },
});
