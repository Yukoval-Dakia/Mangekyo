import { stableId } from '@mangekyo/kernel';
import type { MemorizeTaskMode, SessionCard, SessionRow } from '@mangekyo/module-learner/views/vocab-encounter';
import type { PlanCandidate } from './today.ts';

type PracticeWord = { readonly key: string; readonly head: string; readonly lang: 'en' | 'zh'; readonly origin: string; readonly dueLevel?: number };
export type SessionSchedule = {
  readonly level: number; readonly dueDay: string; readonly lapseStreak?: number;
  readonly rLong?: number; readonly rMrr?: number; readonly stabilityDays?: number; readonly crossingAt?: string;
};
export type MemorizeCardKind = 'vocab' | 'formula' | 'concept_pair' | 'fact';
export type MemorizeSourceContext = { readonly label: string; readonly href?: string };
type CardExtras = { readonly kind?: MemorizeCardKind; readonly conceptId?: string; readonly topic?: string; readonly sourceContext?: MemorizeSourceContext; readonly lapseStreak?: number };
export type EnrichedSessionRow = SessionRow & CardExtras;
export type EnrichedSessionCard = SessionCard & CardExtras;
export type MemorizeSessionOptions = { readonly confusableMap?: ReadonlyMap<string, readonly string[]> };

function contextHit(word: PracticeWord, contextHits: readonly string[]): boolean {
  return contextHits.some(hit => {
    if (!hit) return false;
    if (word.lang === 'zh') return hit.includes(word.head);
    const escaped = word.head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    return new RegExp(`(?:^|[^A-Za-z])${escaped}(?:$|[^A-Za-z])`, 'i').test(hit);
  });
}

function mixByRatio<T>(due: readonly T[], fresh: readonly T[], size: number, seed: readonly T[] = []): T[] {
  const taken = [...seed];
  const take = (pool: readonly T[], cap: number) => {
    for (const item of pool) {
      if (taken.length >= cap) break;
      if (!taken.includes(item)) taken.push(item);
    }
  };
  take(due, seed.length + Math.ceil((size - seed.length) * 0.6));
  take(fresh, size);
  take([...due, ...fresh], size);
  return taken.slice(0, size);
}

/** 今日 5 分钟词书编排：交集命中优先最多 8；其余按 60% 到期 + 40% 新词补足；不足 3 不投影。 */
export function projectVocabDeckPractice(input: {
  readonly words: readonly PracticeWord[];
  readonly contextHits: readonly string[];
  readonly day: string;
}): PlanCandidate | undefined {
  const hits = input.words.filter(w => contextHit(w, input.contextHits));
  const rest = input.words.filter(w => !hits.includes(w));
  const chosen = mixByRatio(rest.filter(w => w.dueLevel !== undefined), rest.filter(w => w.dueLevel === undefined), 8, hits.slice(0, 8));
  if (chosen.length < 3) return undefined;
  const count = Math.min(hits.length, chosen.length);
  return {
    id: `vocab-deck:${input.day}`,
    title: count > 0 ? `背 ${chosen.length} 个刚在阅读/错题里遇到的词` : `背 ${chosen.length} 个词（5 分钟一组）`,
    topic: '词汇记忆', kind: 'review', minutes: 5,
    durationBasis: '一组记忆卡约 5 分钟，按客观表现排程。',
    input: 'tap',
    open: { kind: 'vocab', id: 'session', rev: 1 },
    reason: count > 0 ? `${count} 个词刚出现在你的阅读或错题里。` : '按记忆排程到期与新词混合编排。',
    evidence: chosen.map(w => w.key),
    delayImpact: '',
  };
}

const normHead = (head: string, lang: 'en' | 'zh') => (lang === 'en' ? head.trim().toLowerCase() : head.trim());

function pickHashed(candidates: readonly string[], key: string, lang: 'en' | 'zh', seen: Set<string>, picked: string[]) {
  const fresh = candidates.filter(h => {
    const n = normHead(h, lang);
    return Boolean(n) && !seen.has(n);
  });
  const add = (head: string) => {
    const n = normHead(head, lang);
    if (!n || seen.has(n)) return;
    seen.add(n);
    picked.push(head);
  };
  for (let i = 0; fresh.length && picked.length < 3 && i < fresh.length + 3; i += 1) {
    add(fresh[Number.parseInt(stableId('vocab-distractor', key, String(i)).slice(0, 8), 16) % fresh.length]!);
  }
  for (const head of fresh) {
    if (picked.length >= 3) break;
    add(head);
  }
}

/** recognize 干扰项：优先取知识图谱易混邻居，不足 3 个再按同主题、同语种邻近项稳定散列补齐。 */
export function memorizeDistractors(
  pool: readonly EnrichedSessionRow[], key: string, lang: 'en' | 'zh',
  confusableMap?: ReadonlyMap<string, readonly string[]>, target?: Pick<EnrichedSessionRow, 'head' | 'conceptId' | 'topic'>,
): readonly string[] {
  const self = target ?? pool.find(item => item.key === key);
  const seen = new Set<string>(self?.head ? [normHead(self.head, lang)] : []);
  const picked: string[] = [];
  if (confusableMap?.size) {
    for (const lookup of [key, self?.conceptId, self?.head, self?.head?.toLowerCase()]) {
      if (!lookup) continue;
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
    pickHashed([...new Set(pool.filter(i => i.key !== key && i.lang === lang && i.topic === self.topic).map(i => i.head))], `${key}:topic`, lang, seen, picked);
  }
  if (picked.length < 3) {
    pickHashed([...new Set(pool.filter(i => i.key !== key && i.lang === lang).map(i => i.head))], key, lang, seen, picked);
  }
  return picked;
}

/** 会话选卡纯逻辑：按 cognition@6.1 的 rLong/rMrr/crossingAt/dueDay 优先级派发，60% 到期 + 40% 新词补足到 size。 */
export function composeMemorizeSession(
  rows: readonly EnrichedSessionRow[], schedules: ReadonlyMap<string, SessionSchedule>,
  day: string, size: number, options?: MemorizeSessionOptions,
): readonly EnrichedSessionCard[] {
  const ranked = rows.map(row => {
    const s = schedules.get(row.key);
    const level = s?.level ?? 0;
    const lapseStreak = s?.lapseStreak ?? row.lapseStreak;
    const mode: MemorizeTaskMode = level >= 4 && row.backtrace !== undefined ? 'transfer'
      : level >= 3 && row.audioKey !== undefined ? 'shadow'
      : level >= 2 && (row.example !== undefined || row.cloze !== undefined) ? 'cloze' : 'recognize';
    const hasR = s && typeof s.rLong === 'number' && typeof s.rMrr === 'number';
    const crossingDay = s?.crossingAt?.slice(0, 10);
    const isDue = Boolean(s && ((hasR && s.rLong! < s.rMrr!) || (crossingDay !== undefined && crossingDay <= day) || s.dueDay <= day));
    return {
      ...row, mode,
      ...(mode === 'recognize' && row.gloss ? { distractors: memorizeDistractors(rows, row.key, row.lang, options?.confusableMap, row) } : {}),
      ...(lapseStreak !== undefined && lapseStreak > 0 ? { lapseStreak } : {}),
      dueLevel: isDue ? level : undefined,
      urgencyGap: hasR ? s.rLong! - s.rMrr! : 0,
      isNew: s === undefined,
    };
  });
  const due = ranked.filter(c => c.dueLevel !== undefined).sort((a, b) => a.urgencyGap - b.urgencyGap || (b.lapseStreak ?? 0) - (a.lapseStreak ?? 0));
  return mixByRatio(due, ranked.filter(c => c.isNew), size).map(({ dueLevel: _d, isNew: _n, urgencyGap: _u, ...card }) => card);
}
