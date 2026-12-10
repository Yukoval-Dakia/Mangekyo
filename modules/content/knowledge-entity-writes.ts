import type { CommandContext, FactWrite, ReadContext } from '@mangekyo/kernel';
import { assetType, parseAsset } from './views/asset-contract.ts';
import { edgePurposes, readKnowledgeUse, sourceUse } from './views/knowledge-edge.ts';
import {
  knowledgeNameId, knowledgeNameType, normalizeKnowledgeName, openKnowledgeEntity, openKnowledgeName, parseKnowledgeEntity,
  type KnowledgeEntityKind,
} from './views/knowledge-entity.ts';
import { choice, compact, fields, hasPurpose, list, pageId, record, revision, text } from './views/parse.ts';

export function parseCreateKnowledgeEntity(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'entity', 'purpose', 'resolution', 'summary', 'restore', 'assetExists', 'nameSticky');
  const entity = parseKnowledgeEntity(value.entity);
  if (entity.merged_into !== null) throw new Error('请通过合并命令建立实体重定向。');
  const purpose = choice(value.purpose ?? 'storage', ['storage', 'teaching'] as const, '规范实体用途');
  const resolution = record(value.resolution);
  fields(resolution, 'decision', 'reason', 'candidates', 'sourceUses');
  if (resolution.decision !== 'no-match') throw new Error('已有匹配时应连接现有实体。');
  const candidates = list(resolution.candidates).map(sourceUse);
  const sources = list(resolution.sourceUses).map(sourceUse);
  if (candidates.length > 32 || !sources.length || sources.length > 32) throw new Error('规范实体需要已打开的来源和有界的候选集合。');
  const summary = value.summary == null ? undefined : text(value.summary, '概念摘要', true).trim();
  if (summary && summary.length > 600) throw new Error('概念摘要超过 600 字。');
  return {
    id: pageId(value.id), entity, purpose, candidates, sources, reason: text(resolution.reason, '无匹配依据'),
    ...compact({ summary: summary || undefined }), restore: value.restore === true,
    assetExists: value.assetExists === true, nameSticky: value.nameSticky === true,
  };
}

export async function createKnowledgeEntity(
  ctx: CommandContext,
  { id, entity, purpose, candidates, sources, summary, restore, assetExists, nameSticky }: ReturnType<typeof parseCreateKnowledgeEntity>,
): Promise<readonly FactWrite[]> {
  const uses = await Promise.all(sources.map(use => readKnowledgeUse(ctx, use)));
  const names = [entity.canonicalName, ...entity.aliases].map(normalizeKnowledgeName);
  if (!restore) for (const name of names) {
    if (await openKnowledgeName(ctx.read, entity.kind, name)) throw new Error('已有同名实体，请使用现有身份。');
  }
  for (const candidate of candidates) {
    const opened = await readKnowledgeUse(ctx, candidate);
    if (opened.type === 'activity.workspaceEntry') {
      const legacy = record(opened.value);
      if (entity.kind === 'concept' && legacy.kind === 'concept' && names.includes(normalizeKnowledgeName(text(legacy.title, '旧概念名称')))) {
        throw new Error('已有同名概念，请使用现有身份。');
      }
      continue;
    }
    const canonical = await openKnowledgeEntity(ctx.read, opened.ref.id);
    if (canonical.entity.kind === entity.kind &&
        [canonical.entity.canonicalName, ...canonical.entity.aliases].some(name => names.includes(normalizeKnowledgeName(name)))) {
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

export function parseMergeKnowledgeEntity(input: unknown) {
  const value = record(input);
  fields(value, 'id', 'expectedRev', 'into', 'targetRev');
  const id = pageId(value.id);
  const into = pageId(value.into);
  if (id === into) throw new Error('规范实体不能合并到自身。');
  return { id, expectedRev: revision(value.expectedRev), into, targetRev: revision(value.targetRev) };
}

export async function mergeKnowledgeEntity(
  ctx: CommandContext, { id, expectedRev, into, targetRev }: ReturnType<typeof parseMergeKnowledgeEntity>, kind: 'correct' | 'revise' = 'correct',
): Promise<readonly FactWrite[]> {
  const source = await ctx.read.fact(id, { mode: 'following' });
  const target = await openKnowledgeEntity(ctx.read, into);
  if (source.type !== assetType || source.ref.rev !== expectedRev || target.snapshot.ref.rev !== targetRev || target.redirects.length) {
    throw new Error('合并需要两个当前的规范实体修订。');
  }
  const { entity } = await openKnowledgeEntity(ctx.read, id, expectedRev);
  if (entity.merged_into !== null || entity.kind !== target.entity.kind) throw new Error('仅能合并尚未重定向且类别相同的实体。');
  if (!source.purpose.every(p => hasPurpose(target.snapshot.purpose, p))) throw new Error('合并目标没有覆盖来源实体的允许用途。');
  return [{ kind, id, expectedRev, data: { ...parseAsset(source.value), merged_into: into } }];
}

export const addKnowledgeAliasCommand = 'content.addKnowledgeAlias';
export const removeKnowledgeAliasCommand = 'content.removeKnowledgeAlias';
export const restoreKnowledgeEntityCommand = 'content.restoreKnowledgeEntity';
/** Companion `revise` variants for silent gardening: they never latch `sticky` on an unedited companion-born entity. */
export const normalizeEquivalentEntityCommand = 'content.normalizeEquivalentEntity';
export const restoreNormalizedEntityCommand = 'content.restoreNormalizedEntity';

export function parseKnowledgeAliasInput(value: unknown) {
  const input = record(value);
  const alias = text(input.alias, '实体别名').trim();
  if ([...alias].length > 240) throw new Error('实体别名无效。');
  return { id: pageId(input.id), expectedRev: revision(input.expectedRev), alias };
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

export function parseKnowledgeRestoreInput(value: unknown) {
  const input = record(value);
  return { id: pageId(input.id), expectedRev: revision(input.expectedRev) };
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
