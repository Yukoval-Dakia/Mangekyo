import { parseQuestionDraft, questionPurpose } from '../../facts/question/draft.ts';
import { arithmeticPractice, arithmeticQuestion } from '../../views/arithmetic-practice.ts';
import { fields, pageId, record, revision } from '../../views/parse.ts';

export function parseQuestionWrite(input: unknown) {
  const value = record(input);
  if (value.arithmeticPractice !== undefined) {
    const id = pageId(value.id);
    const purpose = questionPurpose(value.purpose);
    fields(value, 'id', 'arithmeticPractice', 'purpose');
    const practice = arithmeticPractice(value.arithmeticPractice);
    return { id, asset: arithmeticQuestion(practice).asset, teaching: purpose !== 'storage', arithmeticPractice: practice };
  }
  const draft = parseQuestionDraft(value);
  if (draft.expectedRev !== undefined) return draft;
  return { id: draft.id, asset: draft.asset, teaching: draft.purpose === 'teaching' };
}

export function parseQuestionUndo(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'priorRev');
  return {
    id: pageId(value.id), expectedRev: revision(value.expectedRev),
    priorRev: value.priorRev === null ? null : revision(value.priorRev),
  };
}
