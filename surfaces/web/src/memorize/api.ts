import { api, apiFetch, submissionId } from '../api';
import { synchronizeDeletion } from '../deletion-watermark';

export type MemorizeTaskMode = 'recognize' | 'cloze' | 'shadow' | 'transfer' | 'recall';
export type MemorizeOutcome = 'correct' | 'incorrect' | 'revealed';
export type MemorizeOrigin = 'personal' | 'imported';
export type MemorizeCardKind = 'vocab' | 'formula' | 'concept_pair' | 'fact';
export type MemorizeDeckKind = 'vocab' | 'qa' | 'mixed';
export type MemorizeSourceContext = { readonly label: string; readonly href?: string };

export type SessionCardEncounter = {
  readonly day: string;
  readonly outcome: MemorizeOutcome;
  readonly opportunity?: string;
  readonly requestId?: string;
};

export type SessionCard = {
  readonly key: string;
  readonly head: string;
  readonly lang: 'en' | 'zh';
  readonly gloss: string;
  readonly phonetic?: string;
  readonly example?: string;
  readonly cloze?: { readonly target: string; readonly hint?: string };
  readonly audioKey?: string;
  readonly deckId?: string;
  readonly origin: MemorizeOrigin;
  readonly mode: MemorizeTaskMode;
  readonly distractors?: readonly string[];
  readonly backtrace?: readonly string[];
  readonly kind?: MemorizeCardKind;
  readonly conceptId?: string;
  readonly dripId?: string;
  readonly sourceContext?: MemorizeSourceContext;
  readonly lapseStreak?: number;
  readonly implicitFireCount?: number;
  readonly opportunity?: string;
  readonly cardVersion?: string;
  readonly latestEncounter?: SessionCardEncounter;
  readonly compressionTargets?: readonly { key: string; conceptId: string; dripId: string }[];
};

export type CompressionReceiptView = {
  readonly headline: string;
  readonly stabilizedCount: number;
  readonly points: readonly { readonly prereqConceptId: string; readonly label: string }[];
  readonly priorBeliefOnly: true;
  readonly promotesToObserved: false;
};

export type MemorizeDeckSummary = {
  readonly id: string;
  readonly title: string;
  readonly lang: 'en' | 'zh' | 'mixed';
  readonly entryCount: number;
  readonly mediaCount: number;
  readonly enabled: boolean;
  readonly learned: number;
  readonly hasAudio: boolean;
  readonly hasExamples: boolean;
  readonly deckKind?: MemorizeDeckKind;
  readonly dueCount?: number;
  readonly rev?: number;
};

type CardFields = { readonly head: string; readonly gloss: string; readonly example?: string; readonly phonetic?: string };
export type ImportPreview = {
  readonly previewToken: string;
  readonly deckName: string;
  readonly lang: 'en' | 'zh' | 'mixed';
  readonly deckKind?: MemorizeDeckKind;
  readonly counts: { readonly total: number; readonly merged: number; readonly skipped: number; readonly kept: number };
  readonly warnings: readonly string[];
  readonly sample: readonly (CardFields & { readonly hasAudio: boolean; readonly kind?: MemorizeCardKind })[];
  readonly mapping?: CardFields;
};
export type ImportCommitResult = {
  readonly deckId: string;
  readonly title: string;
  readonly entryCount: number;
  readonly mediaCount: number;
  readonly merged: number;
  readonly skipped: number;
};

export type Occurrence = {
  readonly id: string;
  readonly rev: number;
  readonly sentence: string;
  readonly wordIndex: number;
  readonly title: string;
  readonly text: string;
  readonly questionId?: string;
  readonly questionTitle?: string;
  readonly mark: {
    readonly kind: 'material' | 'question';
    readonly language: 'en' | 'zh';
    readonly key: string;
    readonly head: string;
    readonly region: string;
    readonly start: number;
    readonly end: number;
    readonly questionId?: string;
    readonly materialId?: string;
    readonly paperId?: string;
    readonly paperRev?: number;
    readonly attemptId?: string;
  };
  readonly answer?: {
    readonly state: 'correct' | 'incorrect' | 'partial' | 'pending' | 'unknown' | 'unsubmitted';
    readonly text: string | null;
  };
};

export type PersonalCard = {
  readonly kind: 'personal';
  readonly key: string;
  readonly language: 'en' | 'zh';
  readonly head: string;
  readonly title: string;
  readonly definition?: string;
  readonly occurrences: readonly Occurrence[];
  readonly cardKind?: MemorizeCardKind;
  readonly sourceContext?: MemorizeSourceContext;
  readonly lapseStreak?: number;
};

/** MAN-122 积压态摘要：只有「是否生效 + 可救条数」，原始逾期总数不下发到前端。 */
export type MemorizeBacklog = {
  readonly active: boolean;
  readonly sweetZoneCount: number;
};

export type Overview = {
  readonly day: string;
  readonly personal: readonly PersonalCard[];
  readonly decks?: readonly MemorizeDeckSummary[];
  readonly backlog?: MemorizeBacklog;
};

export type MemorizeStoppingSignal = {
  readonly stop_recommended: boolean;
  readonly reason: string;
  readonly due_count: number;
  readonly high_uncertainty_count: number;
  readonly exam_urgent_count: number;
};

const currentTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const optSignal = (signal?: AbortSignal) => (signal === undefined ? {} : { signal });

export const fetchMemorize = (path: string, signal?: AbortSignal) =>
  api<Overview>(`${path}${path.includes('?') ? '&' : '?'}timeZone=${encodeURIComponent(currentTimeZone())}`, optSignal(signal));
export const fetchMemorizeCard = (id: string, signal?: AbortSignal) =>
  api<Occurrence>(`/memorize/card?id=${encodeURIComponent(id)}`, optSignal(signal));

async function submitMemorize<Result>(path: string, input: object, existingRequestId?: string) {
  await synchronizeDeletion();
  return api<Result>(path, { method: 'POST', body: { ...input, requestId: existingRequestId ?? submissionId() } });
}

export const markStudyText = (input: Record<string, unknown>) =>
  submitMemorize<{ readonly id: string; readonly rev: number }>('/memorize/marks', input);
export const withdrawStudyMark = (id: string) => submitMemorize('/memorize/marks/withdraw', { id });

export function fetchMemorizeSession(
  input: {
    readonly plan?: string;
    readonly deck?: string;
    readonly day?: string;
    readonly size?: number;
    readonly revisit?: readonly string[];
  },
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ timeZone: currentTimeZone() });
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) params.append(k, String(item));
    } else {
      params.set(k, String(v));
    }
  }
  return api<{
    readonly cards: readonly SessionCard[];
    readonly revisitCards?: readonly SessionCard[];
    readonly day: string;
    readonly source: { readonly kind: string; readonly label: string };
    readonly stoppingSignal?: MemorizeStoppingSignal;
  }>(`/memorize/session?${params}`, optSignal(signal));
}

export const VOCAB_IMPORT_MAX_BYTES = 64 * 1024 * 1024;

export const postVocabEncounter = (
  input: {
    readonly key: string;
    readonly lang: 'en' | 'zh';
    readonly deckId?: string;
    readonly conceptId?: string;
    readonly dripId?: string;
    readonly opportunity?: string;
    readonly day: string;
    readonly signal: {
      readonly outcome: MemorizeOutcome;
      readonly hintUsed: boolean;
      readonly latencyMs: number;
      readonly taskMode: MemorizeTaskMode;
      readonly sourceOrigin: MemorizeOrigin;
    };
  },
  existingRequestId?: string,
) =>
  submitMemorize<{
    readonly key: string;
    readonly converged?: boolean;
    readonly requestId?: string;
    readonly level: number;
    readonly dueDay: string;
    readonly conceptId?: string;
    readonly dripId?: string;
    readonly stabilizedCardCount?: number;
    readonly lapseStreak?: number;
    readonly rLong?: number;
    readonly rMrr?: number;
    readonly stabilityDays?: number;
    readonly compressionCandidates?: CompressionReceiptView['points'];
    readonly compressionFallback?: {
      readonly fallbackPrereqId: string;
      readonly fallbackReason: string;
      readonly zeroPenalty: true;
    };
  }>('/memorize/encounter', input, existingRequestId);

export async function previewVocabImport(file: File): Promise<ImportPreview> {
  if (file.size > VOCAB_IMPORT_MAX_BYTES) throw new Error('文件超过 64MB 上限。');
  const form = new FormData();
  form.append('file', file, file.name);
  let res: Response;
  try {
    res = await apiFetch('/api/memorize/import/preview', { method: 'POST', body: form });
  } catch {
    throw new Error('上传连接中断（可能服务刚重启或本地文件无法读取），请刷新页面后重试。');
  }
  if (!res.ok) {
    if (res.status === 413) throw new Error('文件超过 64MB 上限。');
    const failure = await res.json().catch(() => null);
    throw new Error(typeof failure?.error === 'string' ? failure.error : '暂时无法识别这个文件。请确认是 .apkg / .tsv / .csv / .txt。');
  }
  return res.json() as Promise<ImportPreview>;
}

export const commitVocabImport = (input: {
  readonly previewToken: string; readonly title?: string; readonly enabled: boolean;
  readonly deckKind?: MemorizeDeckKind;
}) =>
  submitMemorize<ImportCommitResult>('/memorize/import/commit', {
    previewToken: input.previewToken,
    ...(input.title ? { title: input.title } : {}),
    ...(input.deckKind ? { deckKind: input.deckKind } : {}),
    enabled: input.enabled,
  });

export const patchVocabDeck = (id: string, input: { readonly expectedRev: number; readonly enabled?: boolean; readonly title?: string }) =>
  api<{ readonly id: string; readonly rev: number; readonly enabled: boolean; readonly title: string }>(
    `/memorize/decks/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: { requestId: submissionId(), ...input },
    },
  );

export const eraseVocabDeck = (id: string, input: { readonly expectedRev: number }) =>
  api<{ readonly erased: true }>(`/memorize/decks/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: { requestId: submissionId(), expectedRev: input.expectedRev, confirmed: true },
  });

export type StudyMarkSource =
  | { readonly kind: 'material'; readonly materialId: string; readonly materialRev: number }
  | {
      readonly kind: 'question';
      readonly paperId: string;
      readonly paperRev: number;
      readonly questionId: string;
      readonly attemptId?: string;
    };
