import { factId, listFactIds, stableId, type FactId, type ReadTransaction } from '@mangekyo/kernel';
import { assetType } from './asset-contract.ts';
import { confirmIntakeQuestionsCommand } from './intake-question-bank.ts';
import { knowledgeNameType } from './knowledge-entity.ts';
import { knowledgeEdgeType } from './knowledge-edge.ts';
import { fields, pageId, record, revision, text } from './parse.ts';

export const intakeAnswerReferenceType = 'content.intakeAnswerReference';
export const intakeAnswerReferenceId = (questionId: FactId) => factId(stableId(intakeAnswerReferenceType, questionId));

const activeFactRev = `SELECT f.id FROM facts f JOIN fact_revs r
  ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE f.learner_id=$1 AND f.type=$2`;

export async function planIntakeBankErasure(
  tx: ReadTransaction, materialId: FactId,
  plan: { readonly ids: readonly FactId[]; readonly commandTypes: readonly string[] },
) {
  const queryIds = async (type: string, filter: string, param: string | readonly string[]) =>
    (await tx.query<{ id: string }>(`${activeFactRev} AND ${filter}`, [tx.learner, type, param])).rows.map(row => factId(row.id));
  const [references, questions, concepts] = await Promise.all([
    listFactIds(tx, { types: [intakeAnswerReferenceType], jsonField: ['materialId', materialId], includeRetracted: true }),
    queryIds(assetType, `r.data->>'kind'='question' AND EXISTS (SELECT FROM jsonb_array_elements(r.data->'basis') basis WHERE basis->>'id'=$3)`, materialId),
    queryIds(assetType, `r.data->>'kind'='concept' AND jsonb_array_length(r.data->'basis')=1 AND r.data->'basis'->0->>'id'=$3`, materialId),
  ]);
  const deletedEntities = [...questions, ...concepts];
  const [names, edges] = await Promise.all([
    concepts.length ? queryIds(knowledgeNameType, `r.data->>'entityId'=ANY($3::text[])`, concepts) : Promise.resolve([]),
    deletedEntities.length ? queryIds(knowledgeEdgeType, `EXISTS (SELECT FROM jsonb_array_elements(r.data->'sourceUses') use WHERE use->>'id'=ANY($3::text[]))`, deletedEntities) : Promise.resolve([]),
  ]);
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
