import english from './catalog/english-ngsl-12-core-100.json' with { type: 'json' };
import classics from './catalog/chinese-classics-easy-miss.json' with { type: 'json' };

export type CatalogEntry =
  | { readonly language: 'en'; readonly id: string; readonly rank: number; readonly word: string; readonly definition: string; readonly example: string }
  | { readonly language: 'zh'; readonly id: string; readonly work: string; readonly author: string; readonly sentence: string; readonly miss: readonly number[]; readonly hint: string };

export type Catalog = {
  readonly id: string; readonly title: string; readonly language: string; readonly license: string; readonly builtin: boolean;
  readonly entries: readonly CatalogEntry[];
};

/** 内置内容是公开的静态数据，不是学习者事实；不含任何个人记录。 */
export const memorizeCatalogs: readonly Catalog[] = [
  { ...english, language: 'en', builtin: true, entries: english.entries.map(entry => ({ id: entry.word, ...entry, language: 'en' as const })) },
  { ...classics, language: 'zh', builtin: true, entries: classics.entries.map(entry => ({ ...entry, language: 'zh' as const })) },
];

export function catalogById(id: string | null) {
  return memorizeCatalogs.find(catalog => catalog.id === id);
}

/** 词书里与某个规范化键匹配的词条；没有就返回 undefined，界面据此折叠释义行。 */
export function catalogHead(catalog: Catalog, key: string) {
  return catalog.language === 'en'
    ? catalog.entries.find(entry => entry.language === 'en' && entry.word.toLowerCase() === key)
    : catalog.entries.find(entry => entry.language === 'zh' && entry.id === key);
}
