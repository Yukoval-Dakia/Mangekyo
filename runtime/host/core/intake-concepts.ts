import {
  createAuthorizedFactReader, isFactUnavailable, listFactsStatus, listLiveFactRows, listTombstonedIds,
  type CommandId, type FactId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { AssetBasisError, questionAsset } from '@mangekyo/module-content/views/asset-contract';
import {
  resolveKnowledgeEntity, sameDiscipline, type ResolvableEntityInput,
} from '@mangekyo/module-content/views/entity-resolver';
import {
  assetType, conceptDiscipline, conceptIntakeIds, IntakeQuestionConfirmConflict,
  intakeQuestionConceptEdgeId, intakeQuestionId, materialType, refreshIntakeQuestionSourcesCommand,
  type ConfirmIntakeQuestionsInput, type IntakeConceptMatch,
} from '@mangekyo/module-content/views/intake-question-bank';
import { intakeGraphSteps, syncIntakeQuestionGraphCommand } from '@mangekyo/module-content/views/intake-question-graph';
import {
  conceptNameKey, knowledgeNameId, knowledgeNameType, openKnowledgeEntity, parseKnowledgeName,
} from '@mangekyo/module-content/views/knowledge-entity';
import { compact, findFact, hasPurpose, isPlainObject } from '@mangekyo/module-content/views/parse';
import { createExternalSourceReader } from './external-source-host.ts';
import { intakeIdFor, RequestError, stableId, storageRead } from './identity.ts';
import type { LearnerHost } from './learner-host.ts';
import { listMemoryHolds } from './memory-holds.ts';

// 存量拍卷没有学科标签。按原件批量读取结构化学科，暂缓的见证不可当成无学科。
export async function conceptScopes(
  tx: ReadTransaction, rows: readonly { id: FactId; data: unknown; purpose: readonly string[] }[],
  purpose: string, held: ReadonlySet<string>,
) {
  const concepts = rows.filter(row => !held.has(row.id) && isPlainObject(row.data) && row.data.kind === 'concept')
    .map(row => ({ row, sources: conceptIntakeIds(row.data) }));
  const ids = [...new Set(concepts.flatMap(({ sources }) => [...sources]))];
  const docs = ids.length ? await listLiveFactRows(tx, { types: [intakeFactType], ids, purpose }) : [];
  const documents = new Map(docs.filter(d => !held.has(d.id)).map(d => [d.id, d]));
  const scopes = new Map<FactId, string | null>();
  for (const { row, sources } of concepts) {
    const scope = conceptDiscipline(row.data, row.purpose, sources, documents);
    if (scope !== undefined) scopes.set(row.id, scope);
  }
  return scopes;
}

export async function reservedConceptNames(tx: ReadTransaction, ids: readonly FactId[]) {
  return new Set([
    ...(await listFactsStatus(tx, ids)).map(row => row.id), ...await listTombstonedIds(tx, 'fact', ids),
  ]);
}

export class IntakeConceptConflict extends RequestError {
  constructor(readonly conflicts: readonly { id: FactId; title: string }[]) {
    super(409, '下列概念尚未获准关联本题教学用途。' + conflicts.map(c => c.title).join('、'), 'intake_concept_conflict');
  }
}

// 仅处理明确核准答案的独立拍卷题。后续校验失败时整笔事务回滚。
export async function prepareIntakeReference(
  tx: ReadTransaction, input: ConfirmIntakeQuestionsInput, confirmation: CommandId,
  dispatch: ReturnType<LearnerHost['boundHandler']>,
) {
  if (input.purpose !== 'teaching' || !input.items.some(item => item.confirmedAnswer !== undefined)) return;
  const held = await listMemoryHolds(tx), read = storageRead(tx);
  const blocked = () => new IntakeQuestionConfirmConflict('请核对题目、材料和概念的授权或暂缓状态。');
  const intake = intakeIdFor(input.materialId);
  if (held.has(input.materialId) || held.has(intake)) throw blocked();
  for (const item of input.items) {
    if (item.confirmedAnswer === undefined) continue;
    const id = await intakeQuestionId(input.materialId, item.draftId);
    if (held.has(id)) throw blocked();
    const question = await findFact(read, id);
    if (!question) continue;
    if (question.type !== assetType) throw blocked();
    const asset = questionAsset(question.value), sources = asset.basis ?? [];
    if (!sources.some(s => s.type === materialType && s.id === input.materialId) ||
        sources.some(s => s.id !== input.materialId && s.id !== intake)) throw blocked();
    let expectedRev = question.ref.rev;
    const apply = async (type: string, extra = {}, step = '') => {
      const result = await dispatch({
        type, purpose: 'storage', requestId: stableId('reference-grant', confirmation, type, id, step),
        input: { id, expectedRev, ...extra },
      });
      expectedRev = result.wrote.find(ref => ref.id === id)?.rev ?? expectedRev;
    };
    if (!hasPurpose(question.purpose, 'teaching')) {
      if (question.accessEpoch !== '0' || expectedRev !== 1 || input.expectedIntakeRev === undefined ||
          question.purpose.length !== 1 || question.purpose[0] !== 'storage') throw blocked();
      await apply('content.setQuestionTeaching', { allowed: true });
    }
    await apply(refreshIntakeQuestionSourcesCommand);
    const edgeIds = [];
    for (const tag of input.linkConcepts ? item.conceptTags ?? [] : []) {
      const nameId = await knowledgeNameId('concept', tag);
      if (held.has(nameId)) throw blocked();
      const name = await findFact(read, nameId);
      if (name?.type !== knowledgeNameType) continue;
      const { entityId } = parseKnowledgeName(name.value);
      const edgeId = await intakeQuestionConceptEdgeId(id, entityId);
      if (held.has(edgeId) || held.has(entityId)) throw blocked();
      if (await findFact(read, edgeId)) edgeIds.push(edgeId);
    }
    if (edgeIds.length) {
      for (const step of intakeGraphSteps) await apply(syncIntakeQuestionGraphCommand, { edgeIds, step }, step);
    }
  }
}

// 与入库共用学习者写锁，不接受客户端指定的实体。
export async function alignIntakeConcepts(
  tx: ReadTransaction, input: ConfirmIntakeQuestionsInput, confirmationId: CommandId,
) {
  const matches = new Map<string, IntakeConceptMatch>();
  if (!input.linkConcepts) return { data: input, matches };
  const names = new Map<string, string>();
  const items = input.items.map(item => {
    if (!item.conceptTags?.length) return item;
    const conceptTags = item.conceptTags.map(tag => {
      const key = conceptNameKey(tag);
      if (!names.has(key)) names.set(key, tag);
      return names.get(key)!;
    });
    return { ...item, conceptTags: [...new Set(conceptTags)] };
  });
  if (!names.size) return { data: input, matches };
  const held = await listMemoryHolds(tx);
  const purpose = input.purpose ?? 'storage';
  const base = createAuthorizedFactReader(tx, purpose, fact => !held.has(fact.ref.id));
  const read = createExternalSourceReader(tx, { purpose, base });
  const conflict = () => new IntakeQuestionConfirmConflict('请核对概念的学科、来源与授权。');
  if (held.has(input.materialId)) throw conflict();
  const doc = await findFact(read, intakeIdFor(input.materialId));
  const discipline = doc ? intakeDocument(doc.value).extraction.drafts?.subject ?? undefined : undefined;
  const candidates = new Map<FactId, ResolvableEntityInput>();
  const rows = await listLiveFactRows(tx, { types: [assetType], purpose, jsonField: ['kind', 'concept'], limit: 4096 });
  const scopes = await conceptScopes(tx, rows, purpose, held);
  for (const row of rows) {
    if (held.has(row.id) || !isPlainObject(row.data)) continue;
    const labels = [row.data.title, ...(Array.isArray(row.data.aliases) ? row.data.aliases : [])];
    if (!labels.some(n => typeof n === 'string' && names.has(conceptNameKey(n)))) continue;
    try {
      const { snapshot, entity, redirects } = await openKnowledgeEntity(read, row.id);
      if (![...redirects, snapshot.ref].every(ref => {
        const scope = scopes.get(ref.id);
        return scope !== null && sameDiscipline({ discipline }, { discipline: scope });
      })) continue;
      const previous = candidates.get(snapshot.ref.id);
      candidates.set(snapshot.ref.id, {
        id: snapshot.ref.id, kind: entity.kind, canonicalName: entity.canonicalName,
        aliases: [...(previous?.aliases ?? entity.aliases), ...labels.filter(n => typeof n === 'string')],
        ...compact({ discipline }),
      });
    } catch (error) {
      if (!isFactUnavailable(error) && !(error instanceof AssetBasisError)) throw error;
    }
  }
  const catalog = [...candidates.values()];
  const claims = new Map<string, FactId>();
  for (const [key, name] of names) {
    const result = resolveKnowledgeEntity({ kind: 'concept', name, ...compact({ discipline }) }, catalog);
    if (result.decision === 'needs_agent_disambiguation') throw conflict();
    if (result.decision === 'exact_link' && result.targetId) matches.set(key, result.targetId);
    else claims.set(key, await knowledgeNameId('concept', name));
  }
  // 新概念统一按本次确认生成。旧键只判断占用，命令和回执不再以存储权限读回隐藏实体。
  const reserved = await reservedConceptNames(tx, [...claims.values()]);
  if (purpose === 'teaching' && items.some(item => item.confirmedAnswer !== undefined)) {
    const local = storageRead(tx);
    const conflicts = [];
    for (const [key, nameId] of claims) {
      if (!reserved.has(nameId)) continue;
      if (held.has(nameId)) throw conflict();
      const name = await findFact(local, nameId);
      if (name?.type !== knowledgeNameType) throw conflict();
      const { entityId } = parseKnowledgeName(name.value);
      if (held.has(entityId)) throw conflict();
      const entity = await findFact(local, entityId);
      if (entity?.type !== assetType || !isPlainObject(entity.value) || entity.value.kind !== 'concept') throw conflict();
      if (!hasPurpose(entity.purpose, 'teaching')) {
        if ([...conceptIntakeIds(entity.value)].some(id => held.has(id))) throw conflict();
        if (typeof entity.value.title !== 'string' || conceptNameKey(entity.value.title) !== key) throw conflict();
        conflicts.push({ id: entityId, title: entity.value.title });
      }
    }
    if (conflicts.length) throw new IntakeConceptConflict(conflicts);
  }
  for (const [key, id] of claims) matches.set(key, { confirmationId, claimName: !reserved.has(id) });
  return { data: { ...input, items }, matches };
}
