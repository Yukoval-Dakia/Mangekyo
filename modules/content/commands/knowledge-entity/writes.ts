import {
  isFactMemoryHeld, isFactUnavailable, type CommandContext, type FactId, type FactSnapshot, type FactWrite,
  type ReadContext,
} from '@mangekyo/kernel';
import type { parseKnowledgeAliasInput, parseKnowledgeRestoreInput } from './input.ts';
import { AssetBasisError, assetType, parseAsset } from '../../views/asset-contract.ts';
import type { parseCreateKnowledgeEntity, parseMergeKnowledgeEntity } from '../../facts/knowledge-entity/proposal.ts';
import { sameDiscipline } from '../../views/entity-resolver.ts';
import { conceptDiscipline, conceptIntakeIds, type ReceiptConceptClaim } from '../../views/intake-question-bank.ts';
import { intakeDiagramSourceType } from '../../views/question-public-capture.ts';
import { readKnowledgeUse } from '../../views/knowledge-edge.ts';
import {
  conceptNameKey, knowledgeNameId, knowledgeNameType, normalizeKnowledgeName, openKnowledgeEntity, openKnowledgeName,
  type KnowledgeEntityKind,
} from '../../views/knowledge-entity.ts';
import { checkMergePurposes, KnowledgeMergeConflict } from '../../views/graph-evolution.ts';
import { compact, contentConflict, record, text } from '../../views/parse.ts';
import { edgePurposes } from '../knowledge-edge/purposes.ts';

export async function createKnowledgeEntity(
  ctx: CommandContext & { read: { receiptConcept?: ReceiptConceptClaim } },
  { id, entity, purpose, candidates, sources, summary, restore, assetExists, nameSticky }: ReturnType<typeof parseCreateKnowledgeEntity>,
): Promise<readonly FactWrite[]> {
  const uses = await Promise.all(sources.map(use => readKnowledgeUse(ctx, use)));
  // 仅交入宿主在写锁内绑定占用判断，普通创建和恢复保持名称唯一约束。
  const receipt = ctx.read.receiptConcept;
  const names = receipt?.claimName === false ? []
    : [entity.canonicalName, ...entity.aliases].map(normalizeKnowledgeName);
  const keys = new Set(names.map(conceptNameKey));
  if (!restore) for (const name of names) {
    if (await openKnowledgeName(ctx.read, entity.kind, name)) {
      throw contentConflict('已有同名实体，请使用现有身份。', 'duplicate_entity_name');
    }
  }
  for (const candidate of candidates) {
    const opened = await readKnowledgeUse(ctx, candidate);
    if (opened.type === 'activity.workspaceEntry') {
      const legacy = record(opened.value);
      if (entity.kind === 'concept' && legacy.kind === 'concept' &&
          keys.has(conceptNameKey(text(legacy.title, '旧概念名称')))) {
        throw contentConflict('已有同名概念，请使用现有身份。', 'duplicate_entity_name');
      }
      continue;
    }
    const canonical = await openKnowledgeEntity(ctx.read, opened.ref.id);
    if (canonical.entity.kind === entity.kind &&
        [canonical.entity.canonicalName, ...canonical.entity.aliases].some(name => keys.has(conceptNameKey(name)))) {
      throw contentConflict('已有同名实体，请使用现有身份。', 'duplicate_entity_name');
    }
  }
  const currentSources = purpose === 'teaching' ? await Promise.all(sources.map(s => ctx.read.fact(s.id, { mode: 'following' }))) : [];
  const allowed = edgePurposes(purpose, [...uses, ...currentSources]);
  const claims = await Promise.all(names.map(async normalized => ({
    kind: 'create' as const, id: await knowledgeNameId(entity.kind, normalized),
    factType: knowledgeNameType, data: { kind: entity.kind, normalized, entityId: id }, purpose: allowed,
    ...(restore ? { recreateIfRetracted: true as const } : {}),
    ...(restore && nameSticky ? { sticky: true as const } : {}),
  })));
  const { canonicalName: title, ...canonical } = entity;
  const basis = uses.map(fact => ({ id: fact.ref.id, rev: fact.ref.rev, epoch: fact.accessEpoch, type: fact.type }));
  const blocks = summary ? [{ id: 'summary', parentId: null, body: { kind: 'text' as const, text: summary } }] : [];
  const data = { ...canonical, title, blocks, basis, ...compact({ discipline: receipt?.discipline }) };
  const asset = { kind: 'create' as const, id, factType: assetType, data, purpose: allowed };
  return [...(restore && assetExists ? [] : [asset]), ...claims];
}

function mergeSourceError(error: unknown): never {
  if (isFactUnavailable(error) || error instanceof AssetBasisError)
    throw new KnowledgeMergeConflict('合并来源不可用。');
  throw error;
}

async function mergeDiscipline(read: ReadContext, { value, purpose }: FactSnapshot) {
  const sources = conceptIntakeIds(value);
  const documents = new Map<FactId, { data: unknown; purpose: readonly string[] }>();
  for (const id of sources) {
    if (await isFactMemoryHeld(read, id)) throw new KnowledgeMergeConflict('原件已暂缓。');
    // 快照携带修订时的用途，须用 requirePurpose 同时核验当前授权。
    for (const requirePurpose of purpose) {
      const doc = await read.fact(id, { mode: 'following', requirePurpose }).catch(mergeSourceError);
      if (doc.type !== intakeDiagramSourceType) throw new KnowledgeMergeConflict('原件类型不符。');
      documents.set(id, { data: doc.value, purpose: doc.purpose });
    }
  }
  const discipline = conceptDiscipline(value, purpose, sources, documents);
  if (discipline === null) throw new KnowledgeMergeConflict('概念的学科或原件授权不一致。');
  return discipline;
}

export async function mergeKnowledgeEntity(
  ctx: CommandContext, { id, expectedRev, into, targetRev }: ReturnType<typeof parseMergeKnowledgeEntity>, kind: 'correct' | 'revise' = 'correct',
): Promise<readonly FactWrite[]> {
  if (await isFactMemoryHeld(ctx.read, id) || await isFactMemoryHeld(ctx.read, into))
    throw new KnowledgeMergeConflict('暂缓概念不能合并。');
  const source = await ctx.read.fact(id, { mode: 'following' });
  const target = await openKnowledgeEntity(ctx.read, into).catch(mergeSourceError);
  if (source.type !== assetType || source.ref.rev !== expectedRev || target.snapshot.ref.rev !== targetRev || target.redirects.length) {
    throw new KnowledgeMergeConflict('合并需要两个当前的规范实体修订。');
  }
  const { entity } = await openKnowledgeEntity(ctx.read, id, expectedRev).catch(mergeSourceError);
  if (entity.merged_into !== null || entity.kind !== target.entity.kind) {
    throw contentConflict('仅能合并尚未重定向且类别相同的实体。', 'entity_state_conflict');
  }
  checkMergePurposes(source.purpose, target.snapshot.purpose);
  const left = await mergeDiscipline(ctx.read, source);
  const right = await mergeDiscipline(ctx.read, target.snapshot);
  if (!sameDiscipline({ discipline: left }, { discipline: right }))
    throw new KnowledgeMergeConflict('两个概念的学科不一致。');
  return [{ kind, id, expectedRev, data: { ...parseAsset(source.value), merged_into: into } }];
}

/** Alias edits use `revise`, so the kernel only admits unedited companion-born entities; learner-authored concepts are never rewritten. */
export async function writeKnowledgeAliases(
  read: Pick<ReadContext, 'fact'>, { id, expectedRev, alias }: ReturnType<typeof parseKnowledgeAliasInput>, adding: boolean,
): Promise<readonly FactWrite[]> {
  const current = await read.fact(id, { mode: 'following' });
  const asset = parseAsset(current.value);
  if (current.ref.rev !== expectedRev || !('aliases' in asset) || !('merged_into' in asset) || asset.merged_into !== null) {
    throw contentConflict('别名目标须是当前的规范实体。', 'entity_state_conflict');
  }
  const normalized = normalizeKnowledgeName(alias);
  if (adding) {
    if ([asset.title, ...asset.aliases].map(normalizeKnowledgeName).includes(normalized)) return [];
    const claimed = await openKnowledgeName(read, asset.kind as KnowledgeEntityKind, alias);
    if (claimed && claimed.snapshot.ref.id !== id) {
      throw contentConflict('已有同名实体，请使用现有身份。', 'duplicate_entity_name');
    }
    return [{ kind: 'revise', id, expectedRev, data: { ...asset, aliases: [...asset.aliases, alias] } }];
  }
  const aliases = asset.aliases.filter(entry => normalizeKnowledgeName(entry) !== normalized);
  return aliases.length === asset.aliases.length ? [] : [{ kind: 'revise', id, expectedRev, data: { ...asset, aliases } }];
}

/** Reverse a gardening redirect: the entity itself is restored; repointed references keep their own undo. */
export async function writeKnowledgeRestore(
  read: Pick<ReadContext, 'fact'>, { id, expectedRev }: ReturnType<typeof parseKnowledgeRestoreInput>,
  kind: 'correct' | 'revise' = 'correct',
): Promise<readonly FactWrite[]> {
  const current = await read.fact(id, { mode: 'following' });
  const asset = parseAsset(current.value);
  if (current.ref.rev !== expectedRev || !('merged_into' in asset) || asset.merged_into === null) {
    throw contentConflict('该实体当前不是重定向实体。', 'entity_state_conflict');
  }
  return [{ kind, id, expectedRev, data: { ...asset, merged_into: null } }];
}
