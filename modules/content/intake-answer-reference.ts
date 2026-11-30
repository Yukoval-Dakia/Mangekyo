import { factId, listFactIds, stableId, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import { confirmIntakeQuestionsCommand } from './intake-question-bank.ts';
import { fields, pageId, record, revision, text } from './parse.ts';

export const intakeAnswerReferenceType = 'content.intakeAnswerReference';
export const intakeAnswerReferenceId = (questionId: FactId) => factId(stableId(intakeAnswerReferenceType, questionId));
export async function planIntakeBankErasure(tx: ReadTransaction, materialId: FactId,
  plan: { readonly ids: readonly FactId[]; readonly commandTypes: readonly string[] },
) {
  const references = await listFactIds(tx, { types: [intakeAnswerReferenceType], jsonField: ['materialId', materialId], includeRetracted: true });
  return { ids: [...plan.ids, ...references], commandTypes: [...plan.commandTypes, confirmIntakeQuestionsCommand] };
}

export function intakeAnswerReference(value: unknown) {
  const row = record(value);
  fields(row, 'materialId', 'questionId', 'questionRev', 'answer');
  const answer = text(row.answer, '参考答案').trim();
  if (answer.length > 500) throw new Error('参考答案超过 500 字。');
  return { materialId: pageId(row.materialId), questionId: pageId(row.questionId), questionRev: revision(row.questionRev), answer };
}
