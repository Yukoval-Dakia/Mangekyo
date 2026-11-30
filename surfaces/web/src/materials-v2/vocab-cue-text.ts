export type VocabToken =
  | { readonly kind: 'word'; readonly word: string; readonly raw: string; readonly index: number }
  | { readonly kind: 'text'; readonly raw: string; readonly index: number };

/** 把正文切成英文单词与其余文本；空格与换行原样保留。 */
export function tokenizeVocabText(text: string): readonly VocabToken[] {
  const tokens: VocabToken[] = [];
  let last = 0;
  for (const match of text.matchAll(/[A-Za-z]+(?:['’][A-Za-z]+)?/g)) {
    const index = match.index ?? 0;
    if (index > last) tokens.push({ kind: 'text', raw: text.slice(last, index), index: last });
    tokens.push({ kind: 'word', raw: match[0], word: match[0].toLowerCase(), index });
    last = index + match[0].length;
  }
  if (last < text.length) tokens.push({ kind: 'text', raw: text.slice(last), index: last });
  return tokens;
}

/** 首版只接管英文纯文本；数学、代码或 Markdown 仍交给原来的渲染。 */
export function isVocabText(text: string): boolean {
  if (/\$|`|\]\(|!\[|^\s*#/m.test(text)) return false;
  const letters = (text.match(/[A-Za-z]/g) ?? []).length;
  const visible = (text.match(/\S/g) ?? []).length;
  return visible > 0 && letters / visible >= 0.5;
}

/** 取被点词所在的一句话（以句末标点或换行为界），按 token 偏移定位，不会误命中子串或别的同词。 */
export function sentenceAt(text: string, index: number, raw: string): string {
  if (text.slice(index, index + raw.length).toLowerCase() !== raw.toLowerCase()) return '';
  const boundary = /[.!?。！？\n]/;
  let start = index;
  while (start > 0 && !boundary.test(text[start - 1] ?? '')) start--;
  let end = index + raw.length;
  while (end < text.length && !boundary.test(text[end] ?? '')) end++;
  if (end < text.length && /[.!?。！？]/.test(text[end] ?? '')) end++;
  return text.slice(start, end).trim().slice(0, 400);
}

export const firstWordIndex = (tokens: readonly VocabToken[]) => tokens.findIndex(token => token.kind === 'word');

/**
 * 漫游焦点：正文里只有一个 Tab 站点，方向键在词之间移动，Home / End 跳到首尾词。
 * 返回应获得焦点的 token 下标；不是导航键时返回 null。
 */
export function rovingWordStop(tokens: readonly VocabToken[], current: number, key: string): number | null {
  const words = tokens.flatMap((token, index) => token.kind === 'word' ? [index] : []);
  if (!words.length) return null;
  const at = words.indexOf(current);
  if (key === 'ArrowRight' || key === 'ArrowDown') return words[Math.min(words.length - 1, at + 1)]!;
  if (key === 'ArrowLeft' || key === 'ArrowUp') return words[Math.max(0, at - 1)]!;
  if (key === 'Home') return words[0]!;
  if (key === 'End') return words[words.length - 1]!;
  return null;
}
