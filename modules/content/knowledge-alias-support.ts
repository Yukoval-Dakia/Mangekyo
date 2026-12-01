import type { FactWrite, ReadContext } from '@mangekyo/kernel';
import { parseAsset } from './asset.ts';
import { normalizeKnowledgeName, openKnowledgeName, type KnowledgeEntityKind } from './knowledge-entity.ts';
import { pageId, record, revision } from './parse.ts';

export const addKnowledgeAliasCommand = 'content.addKnowledgeAlias';
export const removeKnowledgeAliasCommand = 'content.removeKnowledgeAlias';
export const restoreKnowledgeEntityCommand = 'content.restoreKnowledgeEntity';
/** Companion `revise` variants for silent gardening: they never latch `sticky` on an unedited companion-born entity. */
export const normalizeEquivalentEntityCommand = 'content.normalizeEquivalentEntity';
export const restoreNormalizedEntityCommand = 'content.restoreNormalizedEntity';

export function parseKnowledgeAliasInput(value: unknown) {
  const input = record(value);
  const id = pageId(input.id);
  if (typeof input.alias !== 'string' || !input.alias.trim() || [...input.alias].length > 240 || !input.alias.isWellFormed())
    throw new Error('实体别名无效。');
  return { id, expectedRev: revision(input.expectedRev), alias: input.alias.trim() };
}

/** Alias edits use `revise`, so the kernel only admits unedited companion-born entities; learner-authored concepts are never rewritten. */
export async function writeKnowledgeAliases(read: Pick<ReadContext, 'fact'>, { id, expectedRev, alias }: ReturnType<typeof parseKnowledgeAliasInput>, adding: boolean): Promise<readonly FactWrite[]> {
  const current = await read.fact(id, { mode: 'following' });
  const asset = parseAsset(current.value);
  if (current.ref.rev !== expectedRev || !('aliases' in asset) || !('merged_into' in asset) || asset.merged_into !== null)
    throw new Error('别名目标须是当前的规范实体。');
  const normalized = normalizeKnowledgeName(alias);
  const names = [asset.title, ...asset.aliases].map(normalizeKnowledgeName);
  if (adding) {
    if (names.includes(normalized)) return [];
    const claimed = await openKnowledgeName(read, asset.kind as KnowledgeEntityKind, alias);
    if (claimed && claimed.snapshot.ref.id !== id) throw new Error('已有同名实体，请使用现有身份。');
    return [{ kind: 'revise', id, expectedRev, data: { ...asset, aliases: [...asset.aliases, alias] } }];
  }
  if (!asset.aliases.some(entry => normalizeKnowledgeName(entry) === normalized)) return [];
  return [{ kind: 'revise', id, expectedRev, data: { ...asset, aliases: asset.aliases.filter(entry => normalizeKnowledgeName(entry) !== normalized) } }];
}

export function parseKnowledgeRestoreInput(value: unknown) {
  const input = record(value);
  return { id: pageId(input.id), expectedRev: revision(input.expectedRev) };
}

/** Reverse a gardening redirect: the entity itself is restored; repointed references keep their own undo. */
export async function writeKnowledgeRestore(read: Pick<ReadContext, 'fact'>, { id, expectedRev }: ReturnType<typeof parseKnowledgeRestoreInput>,
  kind: 'correct' | 'revise' = 'correct'): Promise<readonly FactWrite[]> {
  const current = await read.fact(id, { mode: 'following' });
  const asset = parseAsset(current.value);
  if (current.ref.rev !== expectedRev || !('merged_into' in asset) || asset.merged_into === null) throw new Error('该实体当前不是重定向实体。');
  return [{ kind, id, expectedRev, data: { ...asset, merged_into: null } }];
}
