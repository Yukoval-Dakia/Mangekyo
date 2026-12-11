import { pageId, record, revision, text } from './parse.ts';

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

export function parseKnowledgeRestoreInput(value: unknown) {
  const input = record(value);
  return { id: pageId(input.id), expectedRev: revision(input.expectedRev) };
}
