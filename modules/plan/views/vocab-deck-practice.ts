import { stableId } from '@mangekyo/kernel';
import {
  isQaMemorizeCard, isVocabScheduleDue, type MemorizeCardKind, type MemorizeDeckKind,
  type MemorizeSourceContext, type MemorizeTaskMode, type SessionCard, type SessionRow,
} from '@mangekyo/module-learner/views/vocab-encounter';
import type { PlanCandidate } from './today.ts';
export type { MemorizeCardKind, MemorizeSourceContext };
type PracticeWord = {
  readonly key: string; readonly head: string; readonly lang: 'en' | 'zh'; readonly origin: string;
  readonly dueLevel?: number; readonly deckKind?: MemorizeDeckKind; readonly deckTitle?: string;
  readonly schedule?: SessionSchedule; readonly lapseStreak?: number;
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
function chooseWords<T extends PracticeWord>(
  rows: readonly T[], day: string, size: number, contextHits?: readonly string[], schedules?: ReadonlyMap<string, SessionSchedule>,
) {
  const match = createContextMatcher(contextHits);
  const ranked = rows.map(row => {
    const schedule = schedules?.get(row.key) ?? row.schedule;
    const due = schedule ? isVocabScheduleDue(schedule, day) : row.dueLevel !== undefined;
    const { rLong, rMrr, lapseStreak = row.lapseStreak ?? 0 } = schedule ?? {};
    const gap = typeof rLong === 'number' && typeof rMrr === 'number' ? rLong - rMrr : 0;
    return { row, schedule, due, gap, lapseStreak, hit: match?.(row) };
  });
  const byUrgency = (a: typeof ranked[number], b: typeof ranked[number]) =>
    Number(b.due) - Number(a.due) || a.gap - b.gap || b.lapseStreak - a.lapseStreak;
  const hits = ranked.filter(c => c.hit).sort(byUrgency);
  const due = ranked.filter(c => c.due && !c.hit).sort(byUrgency);
  const fresh = ranked.filter(c => !c.schedule && !c.due && !c.hit);
  const count = Math.min(size, hits.length);
  const quota = Math.ceil((size - count) * 0.6);
  const chosen = hits.concat(due.slice(0, quota), fresh, due.slice(quota)).slice(0, size);
  return { chosen, count };
}
/** 今日 5 分钟记忆编排：交集命中优先最多 8；其余按 60% 到期 + 40% 新卡补足；不足 3 不投影。 */
export function projectVocabDeckPractice(input: {
  readonly words: readonly PracticeWord[]; readonly contextHits: readonly string[]; readonly day: string;
}): PlanCandidate | undefined {
  const { chosen: selection, count } = chooseWords(input.words, input.day, 8, input.contextHits);
  const chosen = selection.map(c => c.row);
  if (chosen.length < 3) return undefined;
  const qaWords = chosen.filter(w => w.deckKind === 'qa' || isQaMemorizeCard(w));
  const isQa = qaWords.length > 0;
  const qaTitles = [...new Set(qaWords.map(w => w.deckTitle?.trim()).filter((t): t is string => Boolean(t)))];
  const action = `${isQa ? '复习' : '背'} ${chosen.length} `;
  const total = action + (isQa ? '张记忆卡' : '个词');
  return {
    id: `vocab-deck:${input.day}`, topic: isQa ? (qaTitles.length === 1 ? qaTitles[0]! : '记忆卡复习') : '词汇记忆',
    kind: 'review', minutes: 5, input: 'tap',
    title: count === 0 ? `${total}（5 分钟一组）`
      : count === chosen.length ? action + (isQa ? '张关联记忆卡' : '个刚在阅读/错题里遇到的词')
      : `${total}（含 ${count} ${isQa ? '张' : '个'}刚在阅读/错题里遇到的${isQa ? '卡片' : ''}）`,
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
  const { chosen } = chooseWords(rows, day, size, options?.contextHits, schedules);
  let pools: DistractorPool | undefined;
  return chosen.map(({ row, schedule, lapseStreak }) => {
    const level = schedule?.level ?? 0;
    const qaCard = isQaMemorizeCard(row) || (row.origin === 'imported' && (row.kind === 'formula' || row.kind === 'fact'));
    const mode: MemorizeTaskMode = qaCard ? 'recall'
      : level >= 4 && row.backtrace ? 'transfer'
      : level >= 3 && row.audioKey ? 'shadow'
      : level >= 2 && (row.example || row.cloze) ? 'cloze' : 'recognize';
    const card = { ...row, mode, ...(lapseStreak > 0 ? { lapseStreak } : {}) };
    if (mode !== 'recognize' || !row.gloss) return card;
    pools ??= buildDistractorPools(rows);
    return { ...card, distractors: memorizeDistractors(rows, row.key, row.lang, options?.confusableMap, row, pools) };
  });
}
