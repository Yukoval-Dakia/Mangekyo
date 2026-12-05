import { api, submissionId } from '../api';
import { synchronizeDeletion } from '../deletion-watermark';

export type MemorizeTaskMode = 'recognize' | 'cloze' | 'shadow' | 'transfer';
export type MemorizeOutcome = 'correct' | 'incorrect' | 'revealed';
export type MemorizeOrigin = 'personal' | 'imported' | 'catalog';
export type MemorizeCardKind = 'vocab' | 'formula' | 'concept_pair' | 'fact';
export type MemorizeSourceContext = { readonly label: string; readonly href?: string };
export type SessionCard = {
  readonly key: string; readonly head: string; readonly lang: 'en' | 'zh';
  readonly gloss: string; readonly phonetic?: string; readonly example?: string;
  readonly cloze?: { readonly target: string; readonly hint?: string };
  readonly audioKey?: string; readonly deckId?: string; readonly origin: MemorizeOrigin;
  readonly mode: MemorizeTaskMode; readonly distractors?: readonly string[];
  readonly backtrace?: readonly string[];
  readonly kind?: MemorizeCardKind;
  readonly conceptId?: string;
  readonly sourceContext?: MemorizeSourceContext;
  readonly lapseStreak?: number;
  readonly implicitFireCount?: number;
};
export type MemorizeDeckSummary = {
  readonly id: string; readonly title: string; readonly lang: 'en' | 'zh';
  readonly entryCount: number; readonly mediaCount: number; readonly enabled: boolean;
  readonly learned: number; readonly hasAudio: boolean; readonly hasExamples: boolean;
  readonly rev?: number;
};
export type ImportPreview = {
  readonly previewToken: string; readonly deckName: string; readonly lang: 'en' | 'zh';
  readonly counts: { readonly total: number; readonly merged: number; readonly skipped: number; readonly kept: number };
  readonly warnings: readonly string[];
  readonly sample: readonly { readonly head: string; readonly gloss: string; readonly example?: string; readonly hasAudio: boolean; readonly phonetic?: string }[];
  readonly mapping?: { readonly head: string; readonly gloss: string; readonly example?: string; readonly phonetic?: string };
};
export type ImportCommitResult = {
  readonly deckId: string; readonly title: string; readonly entryCount: number;
  readonly mediaCount: number; readonly merged: number; readonly skipped: number;
};

export type Occurrence = {
  readonly id: string; readonly rev: number;
  readonly sentence: string; readonly wordIndex: number; readonly title: string; readonly text: string;
  readonly questionId?: string; readonly questionTitle?: string;
  readonly mark: { readonly kind: 'material' | 'question'; readonly language: 'en' | 'zh'; readonly key: string; readonly head: string; readonly region: string; readonly start: number; readonly end: number; readonly questionId?: string;
    readonly materialId?: string; readonly paperId?: string; readonly paperRev?: number; readonly attemptId?: string };
  readonly answer?: { readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted'; readonly text: string | null };
};
export type PersonalCard = {
  readonly kind: 'personal'; readonly key: string; readonly language: 'en' | 'zh'; readonly head: string; readonly title: string;
  readonly definition?: string; readonly catalogBadge?: string; readonly occurrences: readonly Occurrence[];
  readonly cardKind?: MemorizeCardKind; readonly sourceContext?: MemorizeSourceContext; readonly lapseStreak?: number;
};
export type CatalogCard = {
  readonly kind: 'catalog'; readonly key: string; readonly language: 'en' | 'zh'; readonly head: string; readonly title: string;
  readonly definition?: string; readonly sentence: string; readonly wordIndex: number; readonly occurrences: readonly Occurrence[];
  readonly entryId: string; readonly completed: boolean; readonly work?: string; readonly author?: string; readonly miss?: readonly number[];
  readonly cardKind?: MemorizeCardKind; readonly sourceContext?: MemorizeSourceContext; readonly lapseStreak?: number;
};
export type DeckCard = PersonalCard | CatalogCard;
export type Overview = {
  readonly day: string; readonly personal: readonly PersonalCard[];
  readonly catalogs: readonly { readonly id: string; readonly title: string; readonly language: 'en' | 'zh'; readonly builtin: true; readonly progress: { readonly todayRead: number; readonly totalRead: number; readonly total: number } }[];
  readonly decks?: readonly MemorizeDeckSummary[];
};
export type Queue = Overview & { readonly deck?: { readonly catalog: { readonly id: string; readonly title: string; readonly language: 'en' | 'zh'; readonly builtin: true }; readonly cards: readonly CatalogCard[] } };

export const fetchMemorize = (path: string, signal?: AbortSignal) => {
  const separator = path.includes('?') ? '&' : '?';
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return api<Queue>(`${path}${separator}timeZone=${encodeURIComponent(timeZone)}`, signal === undefined ? {} : { signal });
};
export const fetchMemorizeCard = (id: string, signal?: AbortSignal) => api<Occurrence>(`/memorize/card?id=${encodeURIComponent(id)}`, signal === undefined ? {} : { signal });
async function submitMemorize<Result>(path: string, input: object, existingRequestId?: string) {
  await synchronizeDeletion();
  return api<Result>(path, { method: 'POST', body: { ...input, requestId: existingRequestId ?? submissionId() } });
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

export type MemorizeStoppingSignal = {
  readonly stop_recommended: boolean;
  readonly reason: string;
  readonly due_count: number;
  readonly high_uncertainty_count: number;
  readonly exam_urgent_count: number;
};

/* Wave E 词书会话：薄封装，全部复用统一 api()（含水印回执校验）。 */
export function fetchMemorizeSession(input: { readonly plan?: string; readonly deck?: string; readonly day?: string; readonly size?: number }, signal?: AbortSignal) {
  const params = new URLSearchParams({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  if (input.plan) params.set('plan', input.plan);
  if (input.deck) params.set('deck', input.deck);
  if (input.day) params.set('day', input.day);
  if (input.size) params.set('size', String(input.size));
  return api<{
    readonly cards: readonly SessionCard[];
    readonly day: string;
    readonly source: { readonly kind: string; readonly label: string };
    readonly stoppingSignal?: MemorizeStoppingSignal;
  }>(
    `/memorize/session?${params}`, signal === undefined ? {} : { signal });
}
export function postVocabEncounter(input: {
  readonly key: string; readonly lang: 'en' | 'zh'; readonly deckId?: string; readonly day: string;
  readonly signal: { readonly outcome: MemorizeOutcome; readonly hintUsed: boolean; readonly latencyMs: number; readonly taskMode: MemorizeTaskMode; readonly sourceOrigin: MemorizeOrigin };
}, existingRequestId?: string) {
  return submitMemorize<{
    readonly key: string;
    readonly level: number;
    readonly dueDay: string;
    readonly lapseStreak?: number;
    readonly rLong?: number;
    readonly rMrr?: number;
    readonly stabilityDays?: number;
  }>('/memorize/encounter', input, existingRequestId);
}
export function previewVocabImport(file: File): Promise<ImportPreview> {
  // multipart 上传不走统一 api() 的 JSON 通道；preview 不写事实、无删除水位绑定。
  const form = new FormData();
  form.append('file', file, file.name);
  return fetch('/api/memorize/import/preview', { method: 'POST', body: form }).then(async response => {
    if (!response.ok) {
      const failure = await response.json().catch(() => null);
      throw new Error(typeof failure?.error === 'string' ? failure.error : '暂时无法识别这个文件。请确认是 .apkg / .tsv / .csv / .txt。');
    }
    return response.json() as Promise<ImportPreview>;
  });
}
export function commitVocabImport(input: { readonly previewToken: string; readonly title?: string; readonly enabled: boolean }) {
  return submitMemorize<ImportCommitResult>('/memorize/import/commit', { previewToken: input.previewToken, ...(input.title ? { title: input.title } : {}), enabled: input.enabled });
}
export function patchVocabDeck(id: string, input: { readonly expectedRev: number; readonly enabled?: boolean; readonly title?: string }) {
  return api<{ readonly id: string; readonly rev: number; readonly enabled: boolean; readonly title: string }>(`/memorize/decks/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: { requestId: submissionId(), expectedRev: input.expectedRev, ...(input.enabled === undefined ? {} : { enabled: input.enabled }), ...(input.title === undefined ? {} : { title: input.title }) },
  });
}
export function eraseVocabDeck(id: string, input: { readonly expectedRev: number }) {
  return api<{ readonly erased: true }>(`/memorize/decks/${encodeURIComponent(id)}`, {
    method: 'DELETE', body: { requestId: submissionId(), expectedRev: input.expectedRev, confirmed: true },
  });
}

export type StudyRegion = 'passage' | 'stem' | 'option';
export type StudyMarkSource =
  | { readonly kind: 'material'; readonly materialId: string; readonly materialRev: number }
  | { readonly kind: 'question'; readonly paperId: string; readonly paperRev: number; readonly questionId: string; readonly attemptId?: string };
