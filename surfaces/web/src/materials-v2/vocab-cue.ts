import { api, submissionId } from '../api';

export type VocabCueSummary = { readonly known: number; readonly stuck: number; readonly unknown: number };

export type VocabCueWord = {
  readonly word: string;
  readonly state: 'known' | 'stuck';
  readonly sentence: string;
  readonly title: string;
  readonly materialId: string;
};

export type VocabCueReading =
  | {
    readonly kind: 'evidence';
    readonly materialId: string;
    readonly materialRev: number;
    readonly uniqueWords: number;
    readonly summary: VocabCueSummary;
    readonly words: readonly VocabCueWord[];
  }
  | { readonly kind: 'insufficient'; readonly reason: string; readonly materialId?: string; readonly materialRev?: number };

export type VocabCueMark = {
  readonly cue: { readonly word: string; readonly state: 'known' | 'stuck' | 'cleared'; readonly rev: number } | null;
  readonly reading: VocabCueReading | null;
};

export const vocabCuePath = (materialId: string) => `/materials/${encodeURIComponent(materialId)}/vocab-cue`;

export async function markVocabCue(input: {
  readonly materialId: string; readonly materialRev: number; readonly word: string;
  readonly state: 'known' | 'stuck' | 'cleared'; readonly sentence?: string;
}): Promise<VocabCueMark> {
  return api<VocabCueMark>(vocabCuePath(input.materialId), {
    method: 'POST',
    body: { requestId: submissionId(), word: input.word, state: input.state, materialRev: input.materialRev, ...(input.sentence ? { sentence: input.sentence } : {}) },
  });
}

export async function fetchVocabCues(materialIds: readonly string[]): Promise<{ readonly cues: Record<string, VocabCueReading> }> {
  return api<{ cues: Record<string, VocabCueReading> }>(`/materials/vocab-cues?ids=${materialIds.map(encodeURIComponent).join(',')}`);
}

export type VocabToken = { readonly kind: 'word'; readonly word: string; readonly raw: string } | { readonly kind: 'text'; readonly raw: string };

/** 把正文切成英文单词与其余文本；空格与换行原样保留。 */
export function tokenizeVocabText(text: string): readonly VocabToken[] {
  const tokens: VocabToken[] = [];
  let last = 0;
  for (const match of text.matchAll(/[A-Za-z]+(?:['’][A-Za-z]+)?/g)) {
    const index = match.index ?? 0;
    if (index > last) tokens.push({ kind: 'text', raw: text.slice(last, index) });
    tokens.push({ kind: 'word', raw: match[0], word: match[0].toLowerCase() });
    last = index + match[0].length;
  }
  if (last < text.length) tokens.push({ kind: 'text', raw: text.slice(last) });
  return tokens;
}

/** 首版只接管英文纯文本；数学、代码或 Markdown 仍交给原来的渲染。 */
export function isVocabText(text: string): boolean {
  if (/\$|`|\]\(|!\[|^\s*#/m.test(text)) return false;
  const letters = (text.match(/[A-Za-z]/g) ?? []).length;
  const visible = (text.match(/\S/g) ?? []).length;
  return visible > 0 && letters / visible >= 0.5;
}

/** 取词第一次出现所在的一句话（以句末标点或换行为界），超长时截到 400 字。 */
export function sentenceAround(text: string, word: string): string {
  const index = text.toLowerCase().indexOf(word.toLowerCase());
  if (index < 0) return '';
  const boundary = /[.!?。！？\n]/;
  let start = index;
  while (start > 0 && !boundary.test(text[start - 1] ?? '')) start--;
  let end = index + word.length;
  while (end < text.length && !boundary.test(text[end] ?? '')) end++;
  return text.slice(start, end).trim().slice(0, 400);
}
