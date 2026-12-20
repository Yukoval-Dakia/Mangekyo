import { contentInvalid, pageId, record, revision, text } from '../../views/parse.ts';

export function parseKnowledgeAliasInput(value: unknown) {
  const input = record(value);
  const alias = text(input.alias, '实体别名').trim();
  if ([...alias].length > 240) throw contentInvalid('实体别名无效。');
  return { id: pageId(input.id), expectedRev: revision(input.expectedRev), alias };
}

export function parseKnowledgeRestoreInput(value: unknown) {
  const input = record(value);
  return { id: pageId(input.id), expectedRev: revision(input.expectedRev) };
}
