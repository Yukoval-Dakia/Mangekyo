import { stableId } from '@mangekyo/kernel';
import type { MemorizeTaskMode, SessionCard, SessionRow } from '@mangekyo/module-learner/facts/vocab-schedule';
import type { PlanCandidate } from './today.ts';

type PracticeWord = { readonly key: string; readonly head: string; readonly lang: 'en' | 'zh'; readonly origin: string; readonly dueLevel?: number };
/** 词边界匹配 en、子串匹配 zh；语料按词头原文匹配。 */
function contextHit(word: PracticeWord, contextHits: readonly string[]): boolean {
  return contextHits.some(hit => {
    if (!hit) return false;
    if (word.lang === 'zh') return hit.includes(word.head);
    const escaped = word.head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^A-Za-z])${escaped.replace(/\s+/g, '\\s+')}(?:$|[^A-Za-z])`, 'i').test(hit);
  });
}

/** 今日 5 分钟词书编排：交集命中优先最多 8；其余按 60% 到期 + 40% 新词补足；不足 3 不投影。 */
export function projectVocabDeckPractice(input: {
  readonly words: readonly PracticeWord[];
  readonly contextHits: readonly string[];
  readonly day: string;
}): PlanCandidate | undefined {
  const hits = input.words.filter(word => contextHit(word, input.contextHits));
  const rest = input.words.filter(word => !hits.includes(word));
  const due = rest.filter(word => word.dueLevel !== undefined);
  const fresh = rest.filter(word => word.dueLevel === undefined);
  const picked = hits.slice(0, 8);
  const dueTaken = due.slice(0, Math.ceil((8 - picked.length) * 0.6));
  const freshTaken = fresh.slice(0, Math.max(0, 8 - picked.length - dueTaken.length));
  const chosen = [...picked, ...dueTaken, ...freshTaken];
  for (const word of [...due, ...fresh]) { if (chosen.length >= 8) break; if (!chosen.includes(word)) chosen.push(word); }
  const total = Math.min(chosen.length, 8);
  if (total < 3) return undefined;
  const count = Math.min(hits.length, total);
  return {
    id: `vocab-deck:${input.day}`,
    title: count > 0 ? `背 ${total} 个刚在阅读/错题里遇到的词` : `背 ${total} 个词（5 分钟一组）`,
    topic: '词汇记忆', kind: 'review', minutes: 5,
    durationBasis: '一组记忆卡约 5 分钟，按客观表现排程。',
    input: 'tap',
    open: { kind: 'vocab', id: 'session', rev: 1 },
    reason: count > 0 ? `${count} 个词刚出现在你的阅读或错题里。` : '按记忆排程到期与新词混合编排。',
    evidence: chosen.slice(0, 8).map(word => word.key),
    delayImpact: '',
  };
}

export type SessionSchedule = { readonly level: number; readonly dueDay: string };
const memorizeMode = (level: number, has: { cloze: boolean; audio: boolean; backtrace: boolean }): MemorizeTaskMode =>
  level >= 4 && has.backtrace ? 'transfer' : level >= 3 && has.audio ? 'shadow' : level >= 2 && has.cloze ? 'cloze' : 'recognize';
/** recognize 干扰项：同语言其余候选按稳定散列取 3 个，服务端派发，前端不自评。 */
const memorizeDistractors = (pool: readonly SessionRow[], key: string, lang: 'en' | 'zh'): readonly string[] => {
  const others = [...new Set(pool.filter(item => item.key !== key && item.lang === lang).map(item => item.head))], picked: string[] = [];
  for (let index = 0; others.length && picked.length < 3 && index < others.length + 3; index += 1) {
    const head = others[Number.parseInt(stableId('vocab-distractor', key, String(index)).slice(0, 8), 16) % others.length]!;
    if (!picked.includes(head)) picked.push(head);
  }
  return picked;
};
/** 会话选卡纯逻辑：mode 按等级派发（逐级回落），60% 到期 + 40% 新词补足到 size。 */
export function composeMemorizeSession(
  rows: readonly SessionRow[], schedules: ReadonlyMap<string, SessionSchedule>, day: string, size: number,
): readonly SessionCard[] {
  const ranked = rows.map(row => {
    const schedule = schedules.get(row.key), level = schedule?.level ?? 0;
    const mode = memorizeMode(level, { cloze: row.example !== undefined || row.cloze !== undefined, audio: row.audioKey !== undefined, backtrace: row.backtrace !== undefined });
    return {
      ...row, mode,
      ...(mode === 'recognize' && row.gloss ? { distractors: memorizeDistractors(rows, row.key, row.lang) } : {}),
      dueLevel: schedule && schedule.dueDay <= day ? level : undefined, isNew: schedule === undefined,
    };
  });
  const due = ranked.filter(card => card.dueLevel !== undefined), fresh = ranked.filter(card => card.isNew);
  const taken: typeof ranked = [];
  const take = (pool: readonly typeof ranked[number][], count: number) => {
    for (const card of pool) { if (taken.length >= count || taken.includes(card)) continue; taken.push(card); }
  };
  take(due, Math.ceil(size * 0.6));
  take(fresh, size);
  take([...due, ...fresh], size);
  return taken.slice(0, size).map(({ dueLevel: _d, isNew: _n, ...card }) => card);
}
