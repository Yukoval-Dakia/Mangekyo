import type { FactWrite, ReadContext } from '@mangekyo/kernel';
import { parseAsset } from './views/asset-contract.ts';
import { normalizeKnowledgeName, openKnowledgeName, type KnowledgeEntityKind } from './views/knowledge-entity.ts';
import { pageId, record, revision, text } from './views/parse.ts';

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
