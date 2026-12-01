import { factId, stableId } from '@mangekyo/kernel';
export type MemorizeTaskMode = 'recognize' | 'cloze' | 'shadow' | 'transfer';
export type MemorizeOutcome = 'correct' | 'incorrect' | 'revealed';
export type MemorizeOrigin = 'personal' | 'imported' | 'catalog';
export type ObjectiveMemorizeSignal = {
  readonly outcome: MemorizeOutcome; readonly hintUsed: boolean; readonly latencyMs: number;
  readonly taskMode: MemorizeTaskMode; readonly sourceOrigin: MemorizeOrigin;
};
export type VocabScheduleState = {
  readonly key: string; readonly lang: 'en' | 'zh'; readonly level: 0 | 1 | 2 | 3 | 4; readonly dueDay: string;
  readonly lastOutcome: MemorizeOutcome; readonly updatedAt: string; readonly encounters: number;
};
const dayMs = 86_400_000;
export const addDays = (day: string, count: number) => new Date(Date.parse(day + 'T00:00:00Z') + count * dayMs).toISOString().slice(0, 10);
const dayOf = (iso: string) => iso.slice(0, 10);
/** 客观转移表：incorrect/revealed→L0/+1d；hint 或 latency>8000→L1/+2d；transfer 或流畅复测→L4/+30d；cloze→≥L3/+14d；recognize/shadow→≥L2/+5d。 */
export function advanceVocabSchedule(
  prev: VocabScheduleState | undefined,
  base: { readonly key: string; readonly lang: 'en' | 'zh'; readonly day: string },
  signal: ObjectiveMemorizeSignal,
  now: string,
): VocabScheduleState {
  const bump = { key: base.key, lang: base.lang, lastOutcome: signal.outcome, updatedAt: now, encounters: (prev?.encounters ?? 0) + 1 };
  if (signal.outcome === 'incorrect' || signal.outcome === 'revealed') return { ...bump, level: 0, dueDay: addDays(base.day, 1) };
  const sameDayAdvanced = prev !== undefined && dayOf(prev.updatedAt) === base.day && prev.lastOutcome === 'correct';
  const gapDays = prev ? (Date.parse(base.day) - Date.parse(dayOf(prev.updatedAt))) / dayMs : 0;
  const prevLevel = prev?.level ?? 0;
  let level: number, interval: number;
  if (signal.hintUsed || signal.latencyMs > 8000) { level = 1; interval = 2; }
  else if (signal.taskMode === 'transfer' || (prevLevel >= 3 && gapDays >= 14)) { level = 4; interval = 30; }
  else if (signal.taskMode === 'cloze') { level = Math.max(3, prevLevel); interval = 14; }
  else { level = Math.max(2, prevLevel); interval = 5; }
  const next = addDays(base.day, interval);
  const dueDay = sameDayAdvanced ? prev!.dueDay : prev !== undefined && level >= prevLevel && prev.dueDay > next ? prev.dueDay : next;
  return { ...bump, level: Math.min(4, level) as VocabScheduleState['level'], dueDay };
}
export type SessionCard = {
  readonly key: string; readonly head: string; readonly lang: 'en' | 'zh'; readonly gloss: string;
  readonly phonetic?: string; readonly example?: string; readonly cloze?: { readonly target: string; readonly hint?: string };
  readonly audioKey?: string; readonly deckId?: string; readonly origin: MemorizeOrigin;
  readonly mode: MemorizeTaskMode; readonly distractors?: readonly string[]; readonly backtrace?: readonly string[];
};
export type SessionRow = Omit<SessionCard, 'mode' | 'distractors'>;
export const vocabScheduleType = 'learner.vocabSchedule';
export const vocabScheduleId = (key: string) => factId(stableId('vocab-schedule', key));
