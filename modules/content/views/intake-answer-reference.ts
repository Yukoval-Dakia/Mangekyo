import { factId, listFactIds, readCurrentFactValues, stableId, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import { assetType } from './asset-contract.ts';
import { confirmIntakeQuestionsCommand } from './intake-question-bank.ts';
import { knowledgeNameType } from './knowledge-entity.ts';
import { knowledgeEdgeType } from './knowledge-edge.ts';
import { fields, isPlainObject, pageId, record, revision, text } from './parse.ts';

export const intakeAnswerReferenceType = 'content.intakeAnswerReference';
export const intakeAnswerReferenceId = (questionId: FactId) => factId(stableId(intakeAnswerReferenceType, questionId));

export async function planIntakeBankErasure(
  tx: ReadTransaction, materialId: FactId,
  plan: { readonly ids: readonly FactId[]; readonly commandTypes: readonly string[] },
) {
  const [references, assetIds] = await Promise.all([
    listFactIds(tx, { types: [intakeAnswerReferenceType], jsonField: ['materialId', materialId], includeRetracted: true }),
    listFactIds(tx, { types: [assetType], includeRetracted: true }),
  ]);
  const questions: FactId[] = [];
  const concepts: FactId[] = [];
  for (const { id, value } of await readCurrentFactValues(tx, assetIds)) {
    if (!isPlainObject(value) || !Array.isArray(value.basis)) continue;
    if (value.kind === 'question' && value.basis.some(basis => isPlainObject(basis) && basis.id === materialId)) questions.push(id);
    else if (value.kind === 'concept' && value.basis.length === 1 && isPlainObject(value.basis[0]) && value.basis[0].id === materialId) concepts.push(id);
  }
  const deletedEntities = [...questions, ...concepts];
  const conceptSet = new Set<string>(concepts);
  const deletedSet = new Set<string>(deletedEntities);
  const [nameIds, edgeIds] = await Promise.all([
    concepts.length ? listFactIds(tx, { types: [knowledgeNameType], includeRetracted: true }) : Promise.resolve([]),
    deletedEntities.length ? listFactIds(tx, { types: [knowledgeEdgeType], includeRetracted: true }) : Promise.resolve([]),
  ]);
  const [nameRows, edgeRows] = await Promise.all([readCurrentFactValues(tx, nameIds), readCurrentFactValues(tx, edgeIds)]);
  const names = nameRows.filter(({ value }) => isPlainObject(value) && typeof value.entityId === 'string' && conceptSet.has(value.entityId)).map(row => row.id);
  const edges = edgeRows.filter(({ value }) => isPlainObject(value) && Array.isArray(value.sourceUses) &&
    value.sourceUses.some(use => isPlainObject(use) && typeof use.id === 'string' && deletedSet.has(use.id))).map(row => row.id);
  return {
    ids: [...new Set([...plan.ids, ...references, ...deletedEntities, ...names, ...edges])],
    commandTypes: [...new Set([...plan.commandTypes, confirmIntakeQuestionsCommand])],
  };
}

export function intakeAnswerReference(value: unknown) {
  const row = record(value);
  fields(row, 'materialId', 'questionId', 'questionRev', 'answer');
  const answer = text(row.answer, '参考答案').trim();
  if (answer.length > 500) throw new Error('参考答案超过 500 字。');
  return { materialId: pageId(row.materialId), questionId: pageId(row.questionId), questionRev: revision(row.questionRev), answer };
}
