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
  readonly state: 'known' | 'stuck' | 'cleared'; readonly offset?: number;
}): Promise<VocabCueMark> {
  return api<VocabCueMark>(vocabCuePath(input.materialId), {
    method: 'POST',
    body: { requestId: submissionId(), word: input.word, state: input.state, materialRev: input.materialRev, ...(input.offset === undefined ? {} : { offset: input.offset }) },
  });
}

export async function fetchVocabCues(materialIds: readonly string[]): Promise<{ readonly cues: Record<string, VocabCueReading> }> {
  return api<{ cues: Record<string, VocabCueReading> }>(`/materials/vocab-cues?ids=${materialIds.map(encodeURIComponent).join(',')}`);
}
