import { defineCommand } from '@mangekyo/kernel';
import {
  correctIntakeCommand, correctIntakeInput, correctIntakeExtractionText, intakeUpdateWrites, readEditableIntake,
  type CorrectIntakeInput, type IntakeExtraction,
} from '../views/intake-document.ts';
import { validateStructuredPaperDrafts, type StructuredPaperStudentAnswer } from '../views/vision-paper-ocr.ts';

function correctAnswer(extraction: IntakeExtraction, input: Extract<CorrectIntakeInput, { draftId: string }>): IntakeExtraction {
  const drafts = extraction.drafts;
  const question = drafts?.questions.find(candidate => candidate.draftId === input.draftId);
  if (extraction.status === 'pending' || !drafts || !question ||
      (input.partId !== undefined && !question.parts?.some(part => part.partId === input.partId))) {
    throw new Error('题卡已变化，请重新核对。');
  }
  const answer: StructuredPaperStudentAnswer = input.text === null
    ? { status: 'absent', text: null, learnerCorrected: true }
    : { status: 'present', text: input.text, learnerCorrected: true };
  const parts = input.partId === undefined
    ? question.parts
    : question.parts!.map(part => (part.partId === input.partId ? { ...part, studentAnswer: answer } : part));
  const remainingUnclearPart = parts?.some(part => part.studentAnswer?.status === 'unclear') ?? false;
  const corrected = input.partId === undefined
    ? { ...question, studentAnswer: answer, unclearSegments: [], needsClarification: false }
    : { ...question, parts: parts!, ...(remainingUnclearPart ? {} : { unclearSegments: [] }), needsClarification: false };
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
    const { document, archived, material } = await readEditableIntake(ctx, input, msg => new Error(msg), '原文版本已经变更。');
    const extraction = 'draftId' in input ? correctAnswer(archived.extraction, input)
      : correctIntakeExtractionText(archived.extraction, input.text);
    return intakeUpdateWrites(material, input.intakeId, document.ref.rev, { ...archived, extraction });
  },
});
