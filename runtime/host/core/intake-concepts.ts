import {
  createAuthorizedFactReader, isFactUnavailable, listFactsStatus, listLiveFactRows, listTombstonedIds,
  type CommandId, type FactId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { intakeDocument, intakeFactType } from '@mangekyo/module-capture/views/intake-document';
import { AssetBasisError } from '@mangekyo/module-content/views/asset-contract';
import {
  resolveKnowledgeEntity, sameDiscipline, type ResolvableEntityInput,
} from '@mangekyo/module-content/views/entity-resolver';
import {
  assetType, IntakeQuestionConfirmConflict, materialType, resolveIntakeConceptEntity,
  type ConfirmIntakeQuestionsInput, type IntakeConceptMatch,
} from '@mangekyo/module-content/views/intake-question-bank';
import { conceptNameKey, knowledgeNameId, openKnowledgeEntity } from '@mangekyo/module-content/views/knowledge-entity';
import { extractDiscipline } from '@mangekyo/module-content/views/knowledge-graph-overview';
import { compact, findFact, isPlainObject } from '@mangekyo/module-content/views/parse';
import { createExternalSourceReader } from './external-source-host.ts';
import { intakeIdFor } from './identity.ts';
import { listMemoryHolds } from './memory-holds.ts';

// 存量拍卷没有学科标签。按原件批量读取结构化学科，暂缓的见证不可当成无学科。
export async function conceptScopes(
  tx: ReadTransaction, rows: readonly { id: FactId; data: unknown }[], purpose: string, held: ReadonlySet<string>,
) {
  const sources = new Map<FactId, FactId>();
  const scopes = new Map<FactId, string | null>();
  for (const { id, data } of rows) {
    if (held.has(id) || !isPlainObject(data) || data.kind !== 'concept') continue;
    const direct = extractDiscipline(data);
    if (direct) scopes.set(id, direct);
    else if (Array.isArray(data.basis)) {
      const ref = data.basis.find(b => b.type === materialType || b.type === intakeFactType);
      if (ref) sources.set(id, ref.type === materialType ? intakeIdFor(ref.id) : ref.id);
    }
  }
  const ids = [...new Set(sources.values())];
  const docs = ids.length ? await listLiveFactRows(tx, { types: [intakeFactType], ids, purpose }) : [];
  const subjects = new Map(docs.filter(d => !held.has(d.id)).map(d =>
    [d.id, intakeDocument(d.data).extraction.drafts?.subject]));
  for (const [id, source] of sources) {
    const subject = subjects.get(source);
    if (held.has(source)) scopes.set(id, null);
    else if (subject) scopes.set(id, subject);
  }
  return scopes;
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
  const rows = await listLiveFactRows(tx, { types: [assetType], purpose, jsonField: ['kind', 'concept'] });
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
    else {
      try {
        if ((await resolveIntakeConceptEntity(read, name)).opened) throw conflict();
      } catch (error) {
        if (!isFactUnavailable(error) && !(error instanceof AssetBasisError)) throw error;
      }
      claims.set(key, await knowledgeNameId('concept', name));
    }
  }
  // 新概念统一按本次确认生成。旧键只判断占用，命令和回执不再以存储权限读回隐藏实体。
  const ids = [...claims.values()];
  const reserved = new Set([
    ...(await listFactsStatus(tx, ids)).map(row => row.id), ...await listTombstonedIds(tx, 'fact', ids),
  ]);
  for (const [key, id] of claims) matches.set(key, { confirmationId, claimName: !reserved.has(id) });
  return { data: { ...input, items }, matches };
}
