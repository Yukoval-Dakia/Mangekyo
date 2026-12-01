import { api, submissionId } from '../api';
import { synchronizeDeletion } from '../deletion-watermark';

export type Occurrence = {
  readonly id: string; readonly rev: number;
  readonly sentence: string; readonly wordIndex: number; readonly title: string; readonly text: string;
  readonly questionId?: string; readonly questionTitle?: string;
  readonly mark: { readonly kind: 'material' | 'question'; readonly language: 'en' | 'zh'; readonly key: string; readonly head: string; readonly region: string; readonly start: number; readonly end: number; readonly questionId?: string;
    readonly materialId?: string; readonly paperId?: string; readonly paperRev?: number; readonly attemptId?: string };
  readonly answer?: { readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null };
};
export type PersonalCard = { readonly kind: 'personal'; readonly key: string; readonly language: 'en' | 'zh'; readonly head: string; readonly title: string; readonly definition?: string; readonly catalogBadge?: string; readonly occurrences: readonly Occurrence[] };
export type CatalogCard = { readonly kind: 'catalog'; readonly key: string; readonly language: 'en' | 'zh'; readonly head: string; readonly title: string; readonly definition?: string; readonly sentence: string; readonly wordIndex: number; readonly occurrences: readonly Occurrence[]; readonly entryId: string; readonly completed: boolean; readonly work?: string; readonly author?: string; readonly miss?: readonly number[] };
export type DeckCard = PersonalCard | CatalogCard;
export type Overview = {
  readonly day: string; readonly personal: readonly PersonalCard[];
  readonly catalogs: readonly { readonly id: string; readonly title: string; readonly language: 'en' | 'zh'; readonly builtin: true; readonly progress: { readonly todayRead: number; readonly totalRead: number; readonly total: number } }[];
};
export type Queue = Overview & { readonly deck?: { readonly catalog: { readonly id: string; readonly title: string; readonly language: 'en' | 'zh'; readonly builtin: true }; readonly cards: readonly CatalogCard[] } };

export const fetchMemorize = (path: string, signal?: AbortSignal) => {
  const separator = path.includes('?') ? '&' : '?';
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return api<Queue>(`${path}${separator}timeZone=${encodeURIComponent(timeZone)}`, signal === undefined ? {} : { signal });
};
export const fetchMemorizeCard = (id: string, signal?: AbortSignal) => api<Occurrence>(`/memorize/card?id=${encodeURIComponent(id)}`, signal === undefined ? {} : { signal });
async function submitMemorize<Result>(path: string, input: object) {
  await synchronizeDeletion();
  return api<Result>(path, { method: 'POST', body: { ...input, requestId: submissionId() } });
}
export function markStudyText(input: Record<string, unknown>) {
  return submitMemorize<{ readonly id: string; readonly rev: number }>('/memorize/marks', input);
}
export function withdrawStudyMark(id: string) {
  return submitMemorize('/memorize/marks/withdraw', { id });
}
export function completeMemorize(input: { readonly kind: 'personal' | 'catalog'; readonly id: string; readonly day: string; readonly entryId?: string }) {
  return submitMemorize<{ readonly completed: true }>('/memorize/complete', input);
}

export type StudyRegion = 'passage' | 'stem' | 'option';
export type StudyMarkSource =
  | { readonly kind: 'material'; readonly materialId: string; readonly materialRev: number }
  | { readonly kind: 'question'; readonly paperId: string; readonly paperRev: number; readonly questionId: string; readonly attemptId?: string };
