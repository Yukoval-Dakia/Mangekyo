import { stableId } from '@mangekyo/kernel';
import type { MemorizeTaskMode, SessionCard, SessionRow } from '@mangekyo/module-learner/facts/vocab-encounter';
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

export type SessionSchedule = {
  readonly level: number;
  readonly dueDay: string;
  readonly lapseStreak?: number;
  readonly rLong?: number;
  readonly rMrr?: number;
  readonly stabilityDays?: number;
  readonly crossingAt?: string;
};
export type MemorizeCardKind = 'vocab' | 'formula' | 'concept_pair' | 'fact';
export type MemorizeSourceContext = { readonly label: string; readonly href?: string };
export type EnrichedSessionRow = SessionRow & {
  readonly kind?: MemorizeCardKind;
  readonly conceptId?: string;
  readonly topic?: string;
  readonly sourceContext?: MemorizeSourceContext;
  readonly lapseStreak?: number;
};
export type EnrichedSessionCard = SessionCard & {
  readonly kind?: MemorizeCardKind;
  readonly conceptId?: string;
  readonly topic?: string;
  readonly sourceContext?: MemorizeSourceContext;
  readonly lapseStreak?: number;
};
export type MemorizeSessionOptions = {
  /** 知识图谱 `confuses_with / contrasts_with` 易混邻居映射（按词键/词头/conceptId 索引）。 */
  readonly confusableMap?: ReadonlyMap<string, readonly string[]>;
};
const memorizeMode = (level: number, has: { cloze: boolean; audio: boolean; backtrace: boolean }): MemorizeTaskMode =>
  level >= 4 && has.backtrace ? 'transfer' : level >= 3 && has.audio ? 'shadow' : level >= 2 && has.cloze ? 'cloze' : 'recognize';
const normHead = (head: string, lang: 'en' | 'zh') => (lang === 'en' ? head.trim().toLowerCase() : head.trim());
const pickHashed = (candidates: readonly string[], key: string, lang: 'en' | 'zh', seen: Set<string>, picked: string[]) => {
  const fresh = candidates.filter(head => { const norm = normHead(head, lang); return Boolean(norm) && !seen.has(norm); });
  for (let index = 0; fresh.length && picked.length < 3 && index < fresh.length + 3; index += 1) {
    const head = fresh[Number.parseInt(stableId('vocab-distractor', key, String(index)).slice(0, 8), 16) % fresh.length]!;
    const norm = normHead(head, lang);
    if (seen.has(norm)) continue;
    seen.add(norm);
    picked.push(head);
  }
  for (const head of fresh) {
    if (picked.length >= 3) break;
    const norm = normHead(head, lang);
    if (seen.has(norm)) continue;
    seen.add(norm);
    picked.push(head);
  }
};
/** recognize 干扰项：优先取知识图谱易混邻居，不足 3 个再按同主题、同语种邻近项稳定散列补齐。 */
export function memorizeDistractors(
  pool: readonly EnrichedSessionRow[],
  key: string,
  lang: 'en' | 'zh',
  confusableMap?: ReadonlyMap<string, readonly string[]>,
  target?: Pick<EnrichedSessionRow, 'head' | 'conceptId' | 'topic'>,
): readonly string[] {
  const self = target ?? pool.find(item => item.key === key);
  const seen = new Set<string>(self?.head ? [normHead(self.head, lang)] : []);
  const picked: string[] = [];
  if (confusableMap?.size) {
    const lookupKeys = [key, self?.conceptId, self?.head, self?.head?.toLowerCase()].filter((v): v is string => Boolean(v));
    for (const lookup of lookupKeys) {
      for (const raw of confusableMap.get(lookup) ?? []) {
        const candidate = raw.trim();
        const norm = normHead(candidate, lang);
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        picked.push(candidate);
        if (picked.length >= 3) return picked;
      }
    }
  }
  if (self?.topic) {
    const sameTopic = [...new Set(pool.filter(item => item.key !== key && item.lang === lang && item.topic === self.topic).map(item => item.head))];
    pickHashed(sameTopic, `${key}:topic`, lang, seen, picked);
  }
  if (picked.length < 3) {
    const others = [...new Set(pool.filter(item => item.key !== key && item.lang === lang).map(item => item.head))];
    pickHashed(others, key, lang, seen, picked);
  }
  return picked;
}
/** 会话选卡纯逻辑：按 cognition@6.1 的 rLong/rMrr/crossingAt/dueDay 优先级派发，60% 到期 + 40% 新词补足到 size。 */
export function composeMemorizeSession(
  rows: readonly EnrichedSessionRow[],
  schedules: ReadonlyMap<string, SessionSchedule>,
  day: string,
  size: number,
  options?: MemorizeSessionOptions,
): readonly EnrichedSessionCard[] {
  const ranked = rows.map(row => {
    const schedule = schedules.get(row.key), level = schedule?.level ?? 0;
    const lapseStreak = schedule?.lapseStreak ?? row.lapseStreak;
    const mode = memorizeMode(level, { cloze: row.example !== undefined || row.cloze !== undefined, audio: row.audioKey !== undefined, backtrace: row.backtrace !== undefined });
    const crossingDay = schedule?.crossingAt?.slice(0, 10);
    const isCognitionDue = Boolean(
      schedule && (
        (typeof schedule.rLong === 'number' && typeof schedule.rMrr === 'number' && schedule.rLong < schedule.rMrr) ||
        (crossingDay !== undefined && crossingDay <= day) ||
        schedule.dueDay <= day
      ),
    );
    const urgencyGap = schedule && typeof schedule.rLong === 'number' && typeof schedule.rMrr === 'number'
      ? schedule.rLong - schedule.rMrr
      : 0;
    return {
      ...row, mode,
      ...(mode === 'recognize' && row.gloss ? { distractors: memorizeDistractors(rows, row.key, row.lang, options?.confusableMap, row) } : {}),
      ...(lapseStreak !== undefined && lapseStreak > 0 ? { lapseStreak } : {}),
      dueLevel: isCognitionDue ? level : undefined,
      urgencyGap,
      isNew: schedule === undefined,
    };
  });
  const due = ranked.filter(card => card.dueLevel !== undefined)
    .sort((a, b) => a.urgencyGap - b.urgencyGap || (b.lapseStreak ?? 0) - (a.lapseStreak ?? 0));
  const fresh = ranked.filter(card => card.isNew);
  const taken: typeof ranked = [];
  const take = (pool: readonly typeof ranked[number][], count: number) => {
    for (const card of pool) { if (taken.length >= count || taken.includes(card)) continue; taken.push(card); }
  };
  take(due, Math.ceil(size * 0.6));
  take(fresh, size);
  take([...due, ...fresh], size);
  return taken.slice(0, size).map(({ dueLevel: _d, isNew: _n, urgencyGap: _u, ...card }) => card);
}
