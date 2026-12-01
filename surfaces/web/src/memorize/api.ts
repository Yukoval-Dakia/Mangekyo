import { api, submissionId } from '../api';

export type Occurrence = {
  readonly id: string; readonly rev: number;
  readonly sentence: string; readonly wordIndex: number; readonly title: string; readonly text: string;
  readonly questionId?: string; readonly questionTitle?: string;
  readonly mark: { readonly kind: 'material' | 'question'; readonly language: 'en' | 'zh'; readonly key: string; readonly head: string; readonly region: string; readonly start: number; readonly end: number; readonly questionId?: string;
    readonly materialId?: string; readonly paperId?: string; readonly paperRev?: number; readonly attemptId?: string };
  readonly answer?: { readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null };
};
export type PersonalCard = { readonly kind: 'personal'; readonly key: string; readonly language: 'en' | 'zh'; readonly head: string; readonly title: string; readonly definition?: string; readonly catalogBadge?: string; readonly occurrences: readonly Occurrence[] };
export type CatalogCard = { readonly kind: 'catalog'; readonly key: string; readonly language: 'en' | 'zh'; readonly head: string; readonly title: string; readonly definition?: string; readonly sentence: string; readonly wordIndex: number; readonly occurrences: readonly Occurrence[]; readonly entryId: string; readonly completed: boolean };
export type DeckCard = PersonalCard | CatalogCard;
export type Overview = {
  readonly day: string; readonly personal: readonly PersonalCard[];
  readonly catalogs: readonly { readonly id: string; readonly title: string; readonly language: 'en' | 'zh'; readonly builtin: true; readonly progress: { readonly todayRead: number; readonly totalRead: number; readonly total: number } }[];
};
export type Queue = Overview & { readonly deck?: { readonly catalog: { readonly id: string; readonly title: string; readonly language: 'en' | 'zh'; readonly builtin: true }; readonly cards: readonly CatalogCard[] } };

export const fetchMemorize = (path: string, signal?: AbortSignal) => api<Queue>(path, signal === undefined ? {} : { signal });
export const fetchMemorizeCard = (id: string, signal?: AbortSignal) => api<Occurrence & { readonly day: string }>(`/memorize/card?id=${encodeURIComponent(id)}&timeZone=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`, signal === undefined ? {} : { signal });
export function markStudyText(input: Record<string, unknown>) {
  return api<{ readonly id: string; readonly rev: number }>('/memorize/marks', { method: 'POST', body: { requestId: submissionId(), ...input } });
}
export function withdrawStudyMark(id: string) {
  return api<{ readonly completed: true }>('/memorize/marks/withdraw', { method: 'POST', body: { requestId: submissionId(), id } });
}
export function completeMemorize(input: { readonly kind: 'personal' | 'catalog'; readonly id: string; readonly day: string; readonly entryId?: string }) {
  return api<{ readonly completed: true }>('/memorize/complete', { method: 'POST', body: { requestId: submissionId(), ...input, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } });
}

export type StudyRegion = 'passage' | 'stem' | 'option';
export type StudyMarkInput = {
  readonly language: 'en' | 'zh'; readonly region: StudyRegion; readonly head: string; readonly start: number; readonly end: number;
} & ({ readonly kind: 'material'; readonly materialId: string; readonly materialRev: number } | { readonly kind: 'question'; readonly paperId: string; readonly paperRev: number; readonly questionId: string; readonly attemptId?: string });
