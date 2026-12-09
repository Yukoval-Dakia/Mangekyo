import { stableId } from '@mangekyo/kernel';
import {
  isQaMemorizeCard, isVocabScheduleDue, type MemorizeCardKind, type MemorizeDeckKind,
  type MemorizeSourceContext, type MemorizeTaskMode, type SessionCard, type SessionRow,
} from '@mangekyo/module-learner/views/vocab-encounter';
import type { PlanCandidate } from './views/today.ts';
export type { MemorizeCardKind, MemorizeSourceContext };
type PracticeWord = {
  readonly key: string; readonly head: string; readonly lang: 'en' | 'zh'; readonly origin: string;
  readonly dueLevel?: number; readonly deckKind?: MemorizeDeckKind; readonly deckTitle?: string;
};
export type SessionSchedule = {
  readonly level: number; readonly dueDay: string; readonly lapseStreak?: number;
  readonly rLong?: number; readonly rMrr?: number; readonly stabilityDays?: number; readonly crossingAt?: string;
};
export type EnrichedSessionRow = SessionRow & { readonly topic?: string };
export type EnrichedSessionCard = SessionCard & { readonly topic?: string };
export type MemorizeSessionOptions = {
  readonly confusableMap?: ReadonlyMap<string, readonly string[]>; readonly contextHits?: readonly string[]; readonly plan?: string;
};
type DistractorPool = ReadonlyMap<string, readonly string[]>;
function createContextMatcher(contextHits: readonly string[] | undefined) {
  const hits = (contextHits ?? []).filter(Boolean);
  if (!hits.length) return null;
  const enTokens = new Set<string>(hits.flatMap(hit => hit.toLowerCase().match(/[a-z0-9]+/g) ?? []));
  const joined = hits.join('\n');
  return (word: Pick<PracticeWord, 'head' | 'lang'>): boolean => {
    const head = word.head.trim();
    if (!head) return false;
    if (word.lang === 'zh') return joined.includes(head);
    const lower = head.toLowerCase();
    if (/^[A-Za-z0-9]+$/.test(head)) return enTokens.has(lower);
    const lead = lower.match(/[a-z0-9]+/)?.[0];
    if (lead && !enTokens.has(lead)) return false;
    const esc = head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    const re = new RegExp(`(?:^|[^A-Za-z0-9])${esc}(?:$|[^A-Za-z0-9])`, 'i');
    return hits.some(hit => re.test(hit));
  };
}
function mixByRatio<T>(due: readonly T[], fresh: readonly T[], size: number, seed: readonly T[] = []): T[] {
  const taken = seed.slice(0, size);
  const seen = new Set<T>(taken);
  const take = (pool: readonly T[], cap: number) => {
    for (const item of pool) {
      if (taken.length >= cap) break;
      if (seen.has(item)) continue;
      seen.add(item);
      taken.push(item);
    }
  };
  for (const [pool, cap] of [[due, Math.min(size, taken.length + Math.ceil((size - taken.length) * 0.6))], [fresh, size], [due, size]] as const)
    take(pool, cap);
  return taken;
}
/** 今日 5 分钟记忆编排：交集命中优先最多 8；其余按 60% 到期 + 40% 新卡补足；不足 3 不投影。 */
export function projectVocabDeckPractice(input: {
  readonly words: readonly PracticeWord[]; readonly contextHits: readonly string[]; readonly day: string;
}): PlanCandidate | undefined {
  const matcher = createContextMatcher(input.contextHits);
  const [hits, due, fresh]: [PracticeWord[], PracticeWord[], PracticeWord[]] = [[], [], []];
  for (const w of input.words) (matcher?.(w) ? hits : w.dueLevel !== undefined ? due : fresh).push(w);
  const chosen = mixByRatio(due, fresh, 8, hits);
  if (chosen.length < 3) return undefined;
  const count = Math.min(hits.length, chosen.length);
  const qaWords = chosen.filter(w => w.deckKind === 'qa' || isQaMemorizeCard(w));
  const isQa = qaWords.length > 0;
  const qaTitles = [...new Set(qaWords.map(w => w.deckTitle?.trim()).filter((t): t is string => Boolean(t)))];
  return {
    id: `vocab-deck:${input.day}`, topic: isQa ? (qaTitles.length === 1 ? qaTitles[0]! : '记忆卡复习') : '词汇记忆',
    kind: 'review', minutes: 5, input: 'tap',
    title: count === 0
      ? `${isQa ? '复习' : '背'} ${chosen.length} ${isQa ? '张记忆卡' : '个词'}（5 分钟一组）`
      : count === chosen.length
        ? `${isQa ? '复习' : '背'} ${chosen.length} ${isQa ? '张关联记忆卡' : '个刚在阅读/错题里遇到的词'}`
        : `${isQa ? '复习' : '背'} ${chosen.length} ${isQa ? '张记忆卡' : '个词'}（含 ${count} ${isQa ? '张' : '个'}刚在阅读/错题里遇到的${isQa ? '卡片' : ''}）`,
    durationBasis: '一组记忆卡约 5 分钟，按客观表现排程。', open: { kind: 'vocab', id: 'session', rev: 1 },
    reason: count > 0 ? `${count} ${isQa ? '张卡片' : '个词'}刚出现在你的阅读或错题里。` : `按记忆排程到期与新${isQa ? '卡' : '词'}混合编排。`,
    evidence: chosen.map(w => w.key), delayImpact: '',
  };
}
const normHead = (head: string, lang: 'en' | 'zh') => (lang === 'en' ? head.trim().toLowerCase() : head.trim());
function addUniqueHead(head: string, lang: 'en' | 'zh', seen: Set<string>, picked: string[]) {
  const n = normHead(head, lang);
  if (!n || seen.has(n)) return;
  seen.add(n);
  picked.push(head);
}
function pickHashed(candidates: readonly string[], key: string, lang: 'en' | 'zh', seen: Set<string>, picked: string[]) {
  const fresh = candidates.filter(h => Boolean(normHead(h, lang)) && !seen.has(normHead(h, lang)));
  for (let i = 0; fresh.length && picked.length < 3 && i < fresh.length + 3; i += 1)
    addUniqueHead(fresh[Number.parseInt(stableId('vocab-distractor', key, String(i)).slice(0, 8), 16) % fresh.length]!, lang, seen, picked);
  for (let i = 0; i < fresh.length && picked.length < 3; i += 1) addUniqueHead(fresh[i]!, lang, seen, picked);
}
function buildDistractorPools(pool: readonly EnrichedSessionRow[]): DistractorPool {
  const buckets = new Map<string, Set<string>>();
  const add = (k: string, v: string) => (buckets.get(k) ?? buckets.set(k, new Set()).get(k)!).add(v);
  for (const item of pool) {
    add(item.lang, item.head);
    if (item.topic) add(`${item.lang}:${item.topic}`, item.head);
  }
  return new Map([...buckets].map(([k, s]) => [k, [...s]]));
}
/** recognize 干扰项：优先取知识图谱易混邻居，不足 3 个再按同主题、同语种邻近项稳定散列补齐。 */
export function memorizeDistractors(
  pool: readonly EnrichedSessionRow[], key: string, lang: 'en' | 'zh',
  confusableMap?: ReadonlyMap<string, readonly string[]>, target?: Pick<EnrichedSessionRow, 'head' | 'conceptId' | 'topic'>,
  pools?: DistractorPool,
): readonly string[] {
  const self = target ?? pool.find(item => item.key === key);
  const seen = new Set<string>(self?.head ? [normHead(self.head, lang)] : []);
  const picked: string[] = [];
  for (const lookup of confusableMap?.size ? [key, self?.conceptId, self?.head, self?.head?.toLowerCase()] : []) {
    for (const raw of (lookup ? confusableMap!.get(lookup) : undefined) ?? []) {
      addUniqueHead(raw.trim(), lang, seen, picked);
      if (picked.length >= 3) return picked;
    }
  }
  const idx = pools ?? buildDistractorPools(pool);
  if (self?.topic) pickHashed(idx.get(`${lang}:${self.topic}`) ?? [], `${key}:topic`, lang, seen, picked);
  if (picked.length < 3) pickHashed(idx.get(lang) ?? [], key, lang, seen, picked);
  return picked;
}
/** 会话选卡纯逻辑：plan=today 时优先命中 contextHits；其余按 cognition@6.1 到期 60% + 新词 40% 补足。 */
export function composeMemorizeSession(
  rows: readonly EnrichedSessionRow[], schedules: ReadonlyMap<string, SessionSchedule>,
  day: string, size: number, options?: MemorizeSessionOptions,
): readonly EnrichedSessionCard[] {
  const matcher = createContextMatcher(options?.contextHits);
  const ranked = rows.map(row => {
    const s = schedules.get(row.key);
    const [level, lapseStreak] = [s?.level ?? 0, s?.lapseStreak ?? row.lapseStreak];
    const qaCard = isQaMemorizeCard(row) || (row.origin === 'imported' && (row.kind === 'formula' || row.kind === 'fact'));
    const mode: MemorizeTaskMode = qaCard ? 'recall' : level >= 4 && row.backtrace ? 'transfer' : level >= 3 && row.audioKey ? 'shadow' : level >= 2 && (row.example || row.cloze) ? 'cloze' : 'recognize';
    const urgencyGap = s && typeof s.rLong === 'number' && typeof s.rMrr === 'number' ? s.rLong - s.rMrr : 0;
    return { ...row, mode, ...(lapseStreak && lapseStreak > 0 ? { lapseStreak } : {}), isDue: Boolean(s && isVocabScheduleDue(s, day)), urgencyGap, isNew: s === undefined, hit: Boolean(matcher?.(row)) };
  });
  const byUrgency = (a: (typeof ranked)[number], b: (typeof ranked)[number]) =>
    Number(b.isDue) - Number(a.isDue) || a.urgencyGap - b.urgencyGap || (b.lapseStreak ?? 0) - (a.lapseStreak ?? 0);
  const seed = matcher ? ranked.filter(c => c.hit).sort(byUrgency) : [];
  const chosen = mixByRatio(ranked.filter(c => c.isDue && !c.hit).sort(byUrgency), ranked.filter(c => c.isNew && !c.hit), size, seed);
  const pools = chosen.some(c => c.mode === 'recognize' && c.gloss) ? buildDistractorPools(rows) : undefined;
  return chosen.map(({ isDue: _d, isNew: _n, urgencyGap: _u, hit: _h, ...card }) =>
    card.mode === 'recognize' && card.gloss ? { ...card, distractors: memorizeDistractors(rows, card.key, card.lang, options?.confusableMap, card, pools) } : card,
  );
}
