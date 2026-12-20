import {
  bad, deckKindOf, deckLangOf, list, num, rec, text, vocabDeckEntry, vocabDeckMedia, vocabUlid,
} from '../../facts/vocab-deck/values.ts';

export function importVocabDeckInput(input: unknown) {
  const value = rec(input, '导入请求');
  const entries = list(value.entries, 5000, '导入词条');
  if (!entries.length) bad('导入词条');
  return {
    deckId: vocabUlid(value.deckId, '词书标识'), title: text(value.title, '词书名', 200),
    lang: deckLangOf(value.lang), enabled: value.enabled !== false,
    ...(value.deckKind === undefined ? {} : { deckKind: deckKindOf(value.deckKind) }),
    entries: entries.map(vocabDeckEntry), media: list(value.media, 512, '导入媒体').map(vocabDeckMedia),
  };
}

export function updateVocabDeckInput(input: unknown) {
  const value = rec(input, '词书更新');
  return {
    deckId: vocabUlid(value.deckId, '词书标识'), expectedRev: num(value.expectedRev, 1, 2_147_483_647, '词书版本'),
    ...(value.enabled === undefined ? {} : { enabled: value.enabled === true }),
    ...(value.title === undefined ? {} : { title: text(value.title, '词书名', 200) }),
  };
}
