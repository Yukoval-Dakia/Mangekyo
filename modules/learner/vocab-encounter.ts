import { factId, stableId, type FactId } from '@mangekyo/kernel';

export type MemorizeTaskMode = 'recognize' | 'cloze' | 'shadow' | 'transfer';
export type MemorizeOutcome = 'correct' | 'incorrect' | 'revealed';
export type MemorizeOrigin = 'personal' | 'imported' | 'catalog';
export type MemorizeCardKind = 'vocab' | 'formula' | 'concept_pair' | 'fact';
export type MemorizeSourceContext = { readonly label: string; readonly href?: string };
export type ObjectiveMemorizeSignal = {
  readonly outcome: MemorizeOutcome;
  readonly hintUsed: boolean;
  readonly latencyMs: number;
  readonly taskMode: MemorizeTaskMode;
  readonly sourceOrigin: MemorizeOrigin;
};
export type SessionCard = {
  readonly key: string;
  readonly head: string;
  readonly lang: 'en' | 'zh';
  readonly gloss: string;
  readonly kind?: MemorizeCardKind;
  readonly conceptId?: string;
  readonly sourceContext?: MemorizeSourceContext;
  readonly phonetic?: string;
  readonly example?: string;
  readonly cloze?: { readonly target: string; readonly hint?: string };
  readonly audioKey?: string;
  readonly deckId?: string;
  readonly origin: MemorizeOrigin;
  readonly mode: MemorizeTaskMode;
  readonly distractors?: readonly string[];
  readonly backtrace?: readonly string[];
  readonly lapseStreak?: number;
  readonly implicitFireCount?: number;
};
export type SessionRow = Omit<SessionCard, 'mode' | 'distractors'>;
export type VocabEncounterSchedule = {
  readonly key: string;
  readonly lang: 'en' | 'zh';
  readonly level: 0 | 1 | 2 | 3 | 4;
  readonly dueDay: string;
  readonly lastOutcome: MemorizeOutcome;
  readonly updatedAt: string;
  readonly encounters: number;
  readonly lapseStreak?: number;
};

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
  readonly signal: ObjectiveMemorizeSignal; readonly day: string; readonly createdAt: string;
};
export type VocabEncounterInput = VocabEncounter & { readonly requestKey: string };
type AnyRecord = Record<string, unknown>;
const bad = (label: string): never => { throw new Error(`${label}无效。`); };
const rec = (input: unknown, label: string): AnyRecord => input && typeof input === 'object' && !Array.isArray(input) ? input as AnyRecord : bad(label);
const oneOf = <T extends string>(value: unknown, allowed: readonly T[], label: string): T => allowed.includes(value as T) ? value as T : bad(label);
const langOf = (value: unknown): 'en' | 'zh' => oneOf(value, ['en', 'zh'] as const, '词条语言');
const head = (value: unknown): string =>
  typeof value === 'string' && value.trim() && value.length <= 400 && value.isWellFormed() && !value.includes('\0') ? value.trim() : bad('记忆词头');
const dayOf = (value: unknown): string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value ? value : bad('记忆日期');
const stamped = (value: unknown, label: string): string => typeof value === 'string' && value.length <= 40 ? value : bad(label);
export function objectiveMemorizeSignal(input: unknown): ObjectiveMemorizeSignal {
  const value = rec(input, '记忆信号'), latency = value.latencyMs;
  if (typeof latency !== 'number' || !Number.isFinite(latency) || latency < 0) throw bad('作答时长');
  return {
    outcome: oneOf(value.outcome, ['correct', 'incorrect', 'revealed'] as const, '作答结果'),
    hintUsed: value.hintUsed === true, latencyMs: Math.min(30_000, Math.round(latency)),
    taskMode: oneOf(value.taskMode, ['recognize', 'cloze', 'shadow', 'transfer'] as const, '任务形态'),
    sourceOrigin: oneOf(value.sourceOrigin, ['personal', 'imported', 'catalog'] as const, '词条来源'),
  };
}
export function vocabEncounter(input: unknown): VocabEncounter {
  const value = rec(input, '记忆记录'), lang = langOf(value.lang), deckId = value.deckId;
  if (deckId !== undefined && (typeof deckId !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(deckId))) bad('词书标识');
  return {
    key: vocabStudyKey(lang, head(value.key)), lang, ...(typeof deckId === 'string' ? { deckId } : {}),
    signal: objectiveMemorizeSignal(value.signal), day: dayOf(value.day), createdAt: stamped(value.createdAt, '记录时间'),
  };
}
export function vocabEncounterInput(input: unknown): VocabEncounterInput {
  const encounter = vocabEncounter(input), requestKey = rec(input, '记忆记录').requestKey;
  if (typeof requestKey !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(requestKey)) throw bad('请求标识');
  return { ...encounter, requestKey };
}
export const vocabEncounterId = (requestKey: string): FactId => factId(stableId('vocab-encounter', requestKey));

const LEVEL_SPACING_DAYS = [1, 2, 5, 14, 30] as const;

/** 从不可变 learner.vocabEncounter 事件确定性投影轻量排程视图（Wave 1 MAN-7 再切 cognition@6.1）。 */
export function projectVocabEncounterSchedules(
  encounters: readonly (VocabEncounter & { readonly seq?: number })[],
): ReadonlyMap<string, VocabEncounterSchedule> {
  const byKey = new Map<string, (VocabEncounter & { readonly seq?: number })[]>();
  for (const enc of encounters) {
    const list = byKey.get(enc.key) ?? [];
    list.push(enc);
    byKey.set(enc.key, list);
  }
  const map = new Map<string, VocabEncounterSchedule>();
  for (const [key, list] of byKey) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.seq ?? 0) - (b.seq ?? 0));
    const last = list[list.length - 1]!;
    let lapseStreak = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]!.signal.outcome === 'correct') break;
      lapseStreak += 1;
    }
    const { outcome, hintUsed, latencyMs, taskMode } = last.signal;
    const level: VocabEncounterSchedule['level'] = outcome !== 'correct' ? 0
      : (hintUsed || latencyMs > 8000) ? 1
        : taskMode === 'transfer' ? 4
          : taskMode === 'cloze' ? 3 : 2;
    map.set(key, {
      key, lang: last.lang, level, dueDay: addDays(last.day, LEVEL_SPACING_DAYS[level]),
      lastOutcome: outcome, updatedAt: last.createdAt, encounters: list.length, lapseStreak,
    });
  }
  return map;
}
