import { defineCommand } from '@mangekyo/kernel';
import { failedPageExtraction } from '../facts/intake/extraction.ts';
import {
  correctIntakeCommand, correctIntakeInput, IntakeCorrectionConflict,
  type CorrectIntakeInput, type IntakeExtraction,
} from '../views/intake-document.ts';
import { compact } from '../views/parse.ts';
import { validateStructuredPaperDrafts, type StructuredPaperStudentAnswer } from '../views/vision-paper-ocr.ts';
import { intakeUpdateWrites, readEditableIntake } from './intake/updates.ts';

function correctIntakeExtraction(extraction: IntakeExtraction, input: CorrectIntakeInput): IntakeExtraction {
  if ('draftId' in input) return correctAnswer(extraction, input);
  const { text } = input;
  const warning = '这段文字由你手动填写或更正。';
  return compact({
    ...extraction, status: 'corrected' as const, method: 'learner' as const, text, error: null,
    warnings: [warning], truncated: false, characterCount: text.length,
    stage: extraction.status === 'pending' ? 'ready' as const : extraction.stage,
    pageExtractions: extraction.pageExtractions?.map(page => page.status === 'pending'
      ? failedPageExtraction(page.page, page.method, '已保存更正正文，停止本页自动识别。') : page),
  });
}

function correctAnswer(extraction: IntakeExtraction, input: Extract<CorrectIntakeInput, { draftId: string }>): IntakeExtraction {
  const drafts = extraction.drafts;
  const question = drafts?.questions.find(candidate => candidate.draftId === input.draftId);
  if (extraction.status === 'pending' || !drafts || !question ||
      (input.partId !== undefined && !question.parts?.some(part => part.partId === input.partId))) {
    throw new IntakeCorrectionConflict('题卡已变化，请重新核对。', 'intake_card_changed');
  }
  const answer: StructuredPaperStudentAnswer = input.text === null
    ? { status: 'absent', text: null, learnerCorrected: true }
    : { status: 'present', text: input.text, learnerCorrected: true };
  const parts = input.partId === undefined
    ? question.parts
    : question.parts!.map(part => (part.partId === input.partId ? { ...part, studentAnswer: answer } : part));
  // 更正本人作答不能确认题干、图示或截断片段。
  const before = input.partId === undefined ? question.studentAnswer.text
    : question.parts!.find(part => part.partId === input.partId)?.studentAnswer?.text ?? null;
  const edit = { before, after: input.text, partId: input.partId, learnerCorrected: true };
  const corrected = {
    ...question,
    ...(input.partId === undefined ? { studentAnswer: answer } : { parts }),
    ...(before !== input.text && { corrections: [...(question.corrections ?? []), edit] }),
  };
  return {
    ...extraction,
    drafts: validateStructuredPaperDrafts({ ...drafts, questions: drafts.questions.map(item => (item === question ? corrected : item)) }),
  };
}

export default defineCommand({
  type: correctIntakeCommand,
  destructive: true,
  schema: { parse: correctIntakeInput },
  write: async (ctx, input) => {
    const { document, archived, material } = await readEditableIntake(
      ctx, input, msg => new IntakeCorrectionConflict(msg, 'intake_version_changed'), '原文版本已经变更。',
    );
    const extraction = correctIntakeExtraction(archived.extraction, input);
    return intakeUpdateWrites(material, input.intakeId, document.ref.rev, { ...archived, extraction });
  },
});
