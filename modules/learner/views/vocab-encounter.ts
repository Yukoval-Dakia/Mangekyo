import {
  classifyMemorizeDeck as classifySharedMemorizeDeck,
  isQaMemorizeCard as isSharedQaMemorizeCard,
  resolveMemorizeCardKind,
  type MemorizeCardKind as SharedMemorizeCardKind,
  type MemorizeCardKindInput,
  type MemorizeDeckKind as SharedMemorizeDeckKind,
} from '@mangekyo/contracts';
import { factId, stableId, type FactId } from '@mangekyo/kernel';

export type MemorizeTaskMode = 'recognize' | 'cloze' | 'shadow' | 'transfer' | 'recall';
export type MemorizeOutcome = 'correct' | 'incorrect' | 'revealed';
export type MemorizeOrigin = 'personal' | 'imported';
export type MemorizeCardKind = SharedMemorizeCardKind;
export type MemorizeDeckKind = SharedMemorizeDeckKind;
export type MemorizeSourceContext = { readonly label: string; readonly href?: string };
export type ObjectiveMemorizeSignal = {
  readonly outcome: MemorizeOutcome; readonly hintUsed: boolean; readonly latencyMs: number;
  readonly taskMode: MemorizeTaskMode; readonly sourceOrigin: MemorizeOrigin;
};
export type SessionCard = {
  readonly key: string; readonly head: string; readonly lang: 'en' | 'zh'; readonly gloss: string;
  readonly kind?: MemorizeCardKind; readonly conceptId?: string; readonly dripId?: string;
  readonly sourceContext?: MemorizeSourceContext; readonly phonetic?: string; readonly example?: string;
  readonly cloze?: { readonly target: string; readonly hint?: string };
  readonly audioKey?: string; readonly deckId?: string; readonly origin: MemorizeOrigin;
  readonly mode: MemorizeTaskMode; readonly distractors?: readonly string[]; readonly backtrace?: readonly string[];
  readonly lapseStreak?: number; readonly implicitFireCount?: number; readonly opportunity?: string;
};
export type SessionRow = Omit<SessionCard, 'mode' | 'distractors'> & {
  readonly selfCheck?: boolean;
  readonly contexts?: readonly { readonly id: string; readonly sentence: string; readonly at: number }[];
};
export type VocabEncounterSchedule = {
  readonly key: string; readonly lang: 'en' | 'zh'; readonly level: 0 | 1 | 2 | 3 | 4;
  readonly dueDay: string; readonly lastOutcome: MemorizeOutcome; readonly updatedAt: string;
  readonly encounters: number; readonly lapseStreak?: number;
  readonly rLong?: number; readonly rMrr?: number; readonly stabilityDays?: number; readonly crossingAt?: string;
};

export function isQaMemorizeCard(card: MemorizeCardKindInput, deckKind?: MemorizeDeckKind): boolean {
  return isSharedQaMemorizeCard(card, deckKind);
}
export function classifyMemorizeDeck(
  entries: readonly MemorizeCardKindInput[],
  declaredDeckKind?: MemorizeDeckKind,
): MemorizeDeckKind {
  return classifySharedMemorizeDeck(entries, declaredDeckKind);
}
export function classifyMemorizeCardKind(
  card: MemorizeCardKindInput,
  deckKind?: MemorizeDeckKind,
): MemorizeCardKind {
  return resolveMemorizeCardKind(card, deckKind);
}
export function isVocabScheduleDue(s: Pick<VocabEncounterSchedule, 'dueDay' | 'rLong' | 'rMrr' | 'crossingAt'>, day: string): boolean {
  const hasR = typeof s.rLong === 'number' && typeof s.rMrr === 'number';
  return Boolean((hasR && s.rLong! < s.rMrr!) || (s.crossingAt && s.crossingAt.slice(0, 10) <= day) || s.dueDay <= day);
}

const dayMs = 86_400_000;
export const addDays = (day: string, count: number) =>
  new Date(Date.parse(day + 'T00:00:00Z') + count * dayMs).toISOString().slice(0, 10);

/** 归并键：与 executor 侧 studyKey 同语义——en 小写、去标点符号空白；zh 去标点符号空白。 */
export const vocabStudyKey = (lang: 'en' | 'zh', text: string) =>
  (lang === 'en' ? text.toLowerCase() : text).replace(/[\s\p{P}\p{S}]/gu, '');
/** 词面用于定位和展示。不可变的词书内词条才是作答、排程和信念归属。 */
export const vocabScheduleKey = ({ key, lang, deckId }: { key: string; lang: string; deckId?: string }) =>
  deckId ? `deck:${deckId}:${lang}:${key}` : key;
export const vocabEncounterType = 'learner.vocabEncounter';
export const recordVocabEncounterCommand = 'learner.recordVocabEncounter';
export type VocabEncounter = {
  readonly key: string; readonly lang: 'en' | 'zh'; readonly deckId?: string;
  readonly conceptId?: string; readonly dripId?: string; readonly opportunity?: string; readonly requestId?: string;
  readonly signal: ObjectiveMemorizeSignal; readonly day: string; readonly createdAt: string;
};

export const vocabEncounterId = (requestKey: string): FactId => factId(stableId('vocab-encounter', requestKey));
export const memorizeOpportunity = (key: string, state?: { updatedAt?: string; encounters?: number }): string =>
  stableId('vocab-opportunity', key, String(state?.encounters ?? 0), state?.updatedAt ?? 'initial');
