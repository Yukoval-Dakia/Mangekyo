import { factId, stableId, type FactId } from '@mangekyo/kernel';

export type MemorizeTaskMode = 'recognize' | 'cloze' | 'shadow' | 'transfer' | 'recall';
export type MemorizeOutcome = 'correct' | 'incorrect' | 'revealed';
export type MemorizeOrigin = 'personal' | 'imported';
export type MemorizeCardKind = 'vocab' | 'formula' | 'concept_pair' | 'fact';
export type MemorizeDeckKind = 'vocab' | 'qa' | 'mixed';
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
export type SessionRow = Omit<SessionCard, 'mode' | 'distractors'>;
export type VocabEncounterSchedule = {
  readonly key: string; readonly lang: 'en' | 'zh'; readonly level: 0 | 1 | 2 | 3 | 4;
  readonly dueDay: string; readonly lastOutcome: MemorizeOutcome; readonly updatedAt: string;
  readonly encounters: number; readonly lapseStreak?: number;
  readonly rLong?: number; readonly rMrr?: number; readonly stabilityDays?: number; readonly crossingAt?: string;
};

const FORMULA_RE = /\$[^$\n]+\$|\\\(|\\\[|\\(?:frac|sqrt|Delta|Phi|Omega|alpha|beta|gamma|theta|lambda|mu|pi|sigma|omega|sum|int|vec|cdot|times|leq|geq|neq|approx|rightarrow|Rightarrow)\b|[∫∑√ΔΦΩ]/;
const QA_ZH_RE = /(?:什么|为何|为什么|如何|怎样|怎么|简述|写出|推导|证明|解释|说明|比较|区分|区别|定义|表达式|公式|条件|原理|规律|定律|意义|作用|步骤|原因)/;
const DERIVATION_RE = /\n.*(?:=|→|⇒|∴|∵|\$|\\frac|步骤|条件|答[:：]|解[:：])/;
export const hasMemorizeFormula = (text: string): boolean => FORMULA_RE.test(text);
export function isQaMemorizeCard(card: { readonly head: string; readonly gloss?: string; readonly lang?: 'en' | 'zh'; readonly phonetic?: string }): boolean {
  const head = card.head.trim();
  const gloss = (card.gloss ?? '').trim();
  if (!head) return false;
  if (hasMemorizeFormula(head) || hasMemorizeFormula(gloss)) return true;
  if (/[?？]/.test(head) || head.includes('\n')) return true;
  if (card.lang === 'zh' || /\p{Script=Han}/u.test(head)) {
    if (head.length >= 12 || (head.length >= 7 && QA_ZH_RE.test(head))) return true;
  } else if (head.length >= 36 || head.split(/\s+/).length >= 5) {
    return true;
  }
  return !card.phonetic && DERIVATION_RE.test(gloss);
}
export function classifyMemorizeDeck(entries: readonly { readonly head: string; readonly gloss?: string; readonly lang?: 'en' | 'zh'; readonly phonetic?: string }[]): MemorizeDeckKind {
  const sample = entries.slice(0, 30);
  if (!sample.length) return 'vocab';
  const qaCount = sample.filter(isQaMemorizeCard).length;
  if (qaCount > 0 && qaCount * 2 >= sample.length) return 'qa';
  const zhCount = sample.filter(e => e.lang === 'zh' || /\p{Script=Han}/u.test(e.head)).length;
  const enCount = sample.length - zhCount;
  const mixedLang = zhCount > 0 && enCount > 0 && Math.min(zhCount, enCount) * 5 >= sample.length;
  return (qaCount > 0 && qaCount * 5 >= sample.length) || mixedLang ? 'mixed' : 'vocab';
}
export function classifyMemorizeCardKind(
  card: { readonly head: string; readonly gloss?: string; readonly lang?: 'en' | 'zh'; readonly phonetic?: string },
  deckKind?: MemorizeDeckKind,
): MemorizeCardKind {
  if (hasMemorizeFormula(card.head) || hasMemorizeFormula(card.gloss ?? '')) return 'formula';
  if (deckKind === 'qa' || isQaMemorizeCard(card)) return 'fact';
  return 'vocab';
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
