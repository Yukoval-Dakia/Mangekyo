import { isFactMemoryHeld, type CommandContext, type FactWrite, type ReadContext } from '@mangekyo/kernel';
import type { parseKnowledgeAliasInput, parseKnowledgeRestoreInput } from './input.ts';
import { assetType, parseAsset } from '../../views/asset-contract.ts';
import type { parseCreateKnowledgeEntity, parseMergeKnowledgeEntity } from '../../facts/knowledge-entity/proposal.ts';
import { sameDiscipline } from '../../views/entity-resolver.ts';
import { materialType, readIntakeDocument } from '../../views/intake-question-bank.ts';
import { extractDiscipline } from '../../views/knowledge-graph-overview.ts';
import { readKnowledgeUse } from '../../views/knowledge-edge.ts';
import {
  conceptNameKey, knowledgeNameId, knowledgeNameType, normalizeKnowledgeName, openKnowledgeEntity, openKnowledgeName,
  type KnowledgeEntityKind,
} from '../../views/knowledge-entity.ts';
import { checkMergePurposes, KnowledgeMergeConflict } from '../../views/graph-evolution.ts';
import { record, text } from '../../views/parse.ts';
import { edgePurposes } from '../knowledge-edge/purposes.ts';

export async function createKnowledgeEntity(
  ctx: CommandContext,
  { id, entity, purpose, candidates, sources, summary, restore, assetExists, nameSticky }: ReturnType<typeof parseCreateKnowledgeEntity>,
): Promise<readonly FactWrite[]> {
  const uses = await Promise.all(sources.map(use => readKnowledgeUse(ctx, use)));
  const names = [entity.canonicalName, ...entity.aliases].map(normalizeKnowledgeName);
  const keys = new Set(names.map(conceptNameKey));
  if (!restore) for (const name of names) {
    if (await openKnowledgeName(ctx.read, entity.kind, name)) throw new Error('已有同名实体，请使用现有身份。');
  }
  for (const candidate of candidates) {
    const opened = await readKnowledgeUse(ctx, candidate);
    if (opened.type === 'activity.workspaceEntry') {
      const legacy = record(opened.value);
      if (entity.kind === 'concept' && legacy.kind === 'concept' &&
          keys.has(conceptNameKey(text(legacy.title, '旧概念名称')))) {
        throw new Error('已有同名概念，请使用现有身份。');
      }
      continue;
    }
    const canonical = await openKnowledgeEntity(ctx.read, opened.ref.id);
    if (canonical.entity.kind === entity.kind &&
        [canonical.entity.canonicalName, ...canonical.entity.aliases].some(name => keys.has(conceptNameKey(name)))) {
      throw new Error('已有同名实体，请使用现有身份。');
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
  const asset = { kind: 'create' as const, id, factType: assetType, data: { ...canonical, title, blocks, basis }, purpose: allowed };
  return [...(restore && assetExists ? [] : [asset]), ...claims];
}

// 早期拍卷概念只冻结了材料见证，合并时仍需核对原件的结构化学科。
async function mergeDiscipline(read: ReadContext, value: unknown) {
  const direct = extractDiscipline(value);
  if (direct) return direct;
  const asset = parseAsset(value);
  const material = asset.kind === 'concept' && asset.basis?.find(source => source.type === materialType);
  if (!material) return;
  const { intake, discipline } = await readIntakeDocument(read, material.id);
  if (intake && await isFactMemoryHeld(read, intake.ref.id)) throw new KnowledgeMergeConflict('拍卷来源已暂缓。');
  return discipline;
}

export async function mergeKnowledgeEntity(
  ctx: CommandContext, { id, expectedRev, into, targetRev }: ReturnType<typeof parseMergeKnowledgeEntity>, kind: 'correct' | 'revise' = 'correct',
): Promise<readonly FactWrite[]> {
  if (await isFactMemoryHeld(ctx.read, id) || await isFactMemoryHeld(ctx.read, into))
    throw new KnowledgeMergeConflict('暂缓概念不能合并。');
  const source = await ctx.read.fact(id, { mode: 'following' });
  const target = await openKnowledgeEntity(ctx.read, into);
  if (source.type !== assetType || source.ref.rev !== expectedRev || target.snapshot.ref.rev !== targetRev || target.redirects.length) {
    throw new KnowledgeMergeConflict('合并需要两个当前的规范实体修订。');
  }
  const { entity } = await openKnowledgeEntity(ctx.read, id, expectedRev);
  if (entity.merged_into !== null || entity.kind !== target.entity.kind) throw new Error('仅能合并尚未重定向且类别相同的实体。');
  checkMergePurposes(source.purpose, target.snapshot.purpose);
  const left = await mergeDiscipline(ctx.read, source.value);
  const right = await mergeDiscipline(ctx.read, target.snapshot.value);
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
    throw new Error('别名目标须是当前的规范实体。');
  }
  const normalized = normalizeKnowledgeName(alias);
  if (adding) {
    if ([asset.title, ...asset.aliases].map(normalizeKnowledgeName).includes(normalized)) return [];
    const claimed = await openKnowledgeName(read, asset.kind as KnowledgeEntityKind, alias);
    if (claimed && claimed.snapshot.ref.id !== id) throw new Error('已有同名实体，请使用现有身份。');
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
  if (current.ref.rev !== expectedRev || !('merged_into' in asset) || asset.merged_into === null) throw new Error('该实体当前不是重定向实体。');
  return [{ kind, id, expectedRev, data: { ...asset, merged_into: null } }];
}
