import { stableId } from '@mangekyo/kernel';
import {
  isQaMemorizeCard, isVocabScheduleDue, memorizeOpportunity, vocabScheduleKey, type MemorizeCardKind, type MemorizeDeckKind,
  type MemorizeSourceContext, type MemorizeTaskMode, type SessionCard, type SessionRow,
} from '@mangekyo/module-learner/views/vocab-encounter';
import type { PlanCandidate } from './today.ts';
export type { MemorizeCardKind, MemorizeSourceContext };
type PracticeWord = {
  readonly key: string; readonly head: string; readonly lang: 'en' | 'zh'; readonly origin: string;
  readonly kind?: MemorizeCardKind; readonly dueLevel?: number; readonly deckKind?: MemorizeDeckKind;
  readonly deckTitle?: string; readonly deckId?: string; readonly schedule?: SessionSchedule; readonly lapseStreak?: number;
};
export type SessionSchedule = {
  readonly level: number; readonly dueDay: string; readonly lapseStreak?: number;
  readonly rLong?: number; readonly rMrr?: number; readonly stabilityDays?: number; readonly crossingAt?: string;
  readonly updatedAt?: string; readonly encounters?: number;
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
/** MAN-122 反雪崩积压态：对外只暴露「是否生效」与「可救条数」，原始逾期总数永不下发。 */
export type MemorizeBacklogState = { readonly active: boolean; readonly sweetZoneCount: number };
export type BacklogProbe = {
  readonly due: boolean; readonly r?: number; readonly lastReviewedAt?: string; readonly iceboxed?: boolean;
};
export const [BACKLOG_DUE_THRESHOLD, BACKLOG_GAP_DAYS, BACKLOG_RESCUE_CAP, ICEBOX_REFLUX_CAP, ICEBOX_R_MAX] =
  [24, 5, 8, 2, 0.25] as const;
const [SWEET_R_MIN, SWEET_R_MAX] = [0.45, 0.88] as const;
const inSweetZone = (r: number | undefined): boolean => r !== undefined && r >= SWEET_R_MIN && r <= SWEET_R_MAX;
const isIceboxedSchedule = (r: number | undefined, lapseStreak = 0): boolean =>
  r !== undefined && r < ICEBOX_R_MAX && lapseStreak <= 0;
const dayIndexOf = (stamp: string): number => {
  const ms = Date.parse(stamp.length === 10 ? `${stamp}T00:00:00Z` : stamp);
  return Number.isFinite(ms) ? Math.floor(ms / 86_400_000) : Number.NaN;
};
const probeOf = (due: boolean, r?: number, lastReviewedAt?: string, iceboxed?: boolean): BacklogProbe => ({
  due,
  ...(r === undefined ? {} : { r }),
  ...(lastReviewedAt ? { lastReviewedAt } : {}),
  ...(iceboxed ? { iceboxed: true } : {}),
});
/** 汇总积压态：可救到期卡 ≥ 24 或（仍有可救卡且断档 ≥ 5 天）即静默触发；仅剩冰盒卡时自然退出。 */
export function assessMemorizeBacklog(cards: readonly BacklogProbe[], day: string): MemorizeBacklogState {
  let rescuableDueCount = 0;
  let sweetZoneCount = 0;
  let newestIndex = Number.NEGATIVE_INFINITY;
  for (const card of cards) {
    if (card.due && !card.iceboxed) {
      rescuableDueCount += 1;
      if (inSweetZone(card.r)) sweetZoneCount += 1;
    }
    if (card.lastReviewedAt) {
      const index = dayIndexOf(card.lastReviewedAt);
      if (!Number.isNaN(index) && index > newestIndex) newestIndex = index;
    }
  }
  const gapDays = newestIndex === Number.NEGATIVE_INFINITY ? 0 : Math.max(0, dayIndexOf(day) - newestIndex);
  const active = rescuableDueCount > 0 && (rescuableDueCount >= BACKLOG_DUE_THRESHOLD || gapDays >= BACKLOG_GAP_DAYS);
  return { active, sweetZoneCount };
}
/** 以有效范围内已复习排程评估积压；支持按启用词书/有效卡键集合过滤，避免停用词书污染积压态。 */
export function assessScheduleBacklog(
  schedules: ReadonlyMap<string, SessionSchedule>, day: string, activeKeys?: ReadonlySet<string>,
): MemorizeBacklogState {
  const probes: BacklogProbe[] = [];
  for (const [key, schedule] of schedules) {
    if (activeKeys && !activeKeys.has(key)) continue;
    const r = typeof schedule.rLong === 'number' ? schedule.rLong : undefined;
    const iceboxed = isIceboxedSchedule(r, schedule.lapseStreak ?? 0);
    probes.push(probeOf(isVocabScheduleDue(schedule, day), r, schedule.updatedAt, iceboxed));
  }
  return assessMemorizeBacklog(probes, day);
}
/** 积压态选卡：命中优先 → 甜区按 R 降序 → 其余可救卡按 R 降序；新卡严格 0%，冰盒卡仅命中可入。 */
function triageBacklogPick<T extends { readonly key: string }>(
  hits: readonly T[], due: readonly T[], rOf: (word: T) => number | undefined,
  savable: (word: T) => boolean, cap: number,
): T[] {
  const byRetrievability = (items: readonly T[]) => [...items].sort((a, b) => (rOf(b) ?? 0) - (rOf(a) ?? 0));
  const queue = [
    ...byRetrievability(hits),
    ...byRetrievability(due.filter(word => inSweetZone(rOf(word)))),
    ...byRetrievability(due.filter(word => !inSweetZone(rOf(word)) && savable(word))),
  ];
  const seen = new Set<string>();
  return queue.filter(item => !seen.has(item.key) && Boolean(seen.add(item.key))).slice(0, cap);
}
function chooseWords<T extends PracticeWord>(
  rows: readonly T[], day: string, size: number, contextHits?: readonly string[], schedules?: ReadonlyMap<string, SessionSchedule>,
) {
  const match = createContextMatcher(contextHits);
  const ranked = rows.map(row => {
    const schedule = schedules?.get(vocabScheduleKey(row)) ?? row.schedule;
    const due = schedule ? isVocabScheduleDue(schedule, day) : row.dueLevel !== undefined;
    const { rLong, rMrr, lapseStreak = row.lapseStreak ?? 0 } = schedule ?? {};
    const gap = typeof rLong === 'number' && typeof rMrr === 'number' ? rLong - rMrr : 0;
    return { key: row.key, row, schedule, due, gap, lapseStreak, hit: match?.(row) };
  });
  const rLongOf = (card: typeof ranked[number]) =>
    typeof card.schedule?.rLong === 'number' ? card.schedule.rLong : undefined;
  // 近期答错（lapseStreak > 0）说明刚有具体卡点，不能当作深遗忘冰盒卡静默归池。
  const iceboxed = (card: typeof ranked[number]) => isIceboxedSchedule(rLongOf(card), card.lapseStreak);
  const activeKeys = new Set(rows.map(vocabScheduleKey));
  const backlog = schedules ? assessScheduleBacklog(schedules, day, activeKeys) : assessMemorizeBacklog(
    ranked.map(card => probeOf(card.due, card.schedule?.rLong, card.schedule?.updatedAt, iceboxed(card))), day,
  );
  const byUrgency = (a: typeof ranked[number], b: typeof ranked[number]) =>
    Number(b.due) - Number(a.due) || a.gap - b.gap || b.lapseStreak - a.lapseStreak;
  // 客户端按词面锁首答，同组只出一道同形题。先按书独立找出可练项，再去重，未到期的书不遮住新义项。
  const representatives = new Map<string, typeof ranked[number]>();
  const priority = (c: typeof ranked[number]) => c.due ? 2 : Number(backlog.active ? !!c.schedule : !c.schedule);
  for (const card of ranked) {
    const prev = representatives.get(card.key);
    if (!prev || priority(card) > priority(prev)) representatives.set(card.key, card);
  }
  const unique = [...representatives.values()];
  const hits = unique.filter(c => c.hit).sort(byUrgency);
  const due = unique.filter(c => c.due && !c.hit).sort(byUrgency);
  const fresh = unique.filter(c => !c.schedule && !c.due && !c.hit);
  if (backlog.active) {
    const cap = Math.min(size, BACKLOG_RESCUE_CAP);
    // 积压态严格 0% 新卡：上下文命中仅放行已排程/已复习卡（保留冰盒回流），拦截未排程新卡。
    const backlogHits = hits.filter(c => Boolean(c.schedule) || c.due);
    const chosen = triageBacklogPick(backlogHits, due, rLongOf, card => !iceboxed(card), cap);
    return { chosen, count: chosen.filter(c => c.hit).length, backlog };
  }
  const reflux = due.filter(iceboxed).slice(0, ICEBOX_REFLUX_CAP);
  const duePool = due.filter(card => !iceboxed(card));
  const seeded = [...hits, ...reflux];
  const seededHits = Math.min(size, seeded.length);
  const quota = Math.ceil((size - seededHits) * 0.6);
  const chosen = seeded.concat(duePool.slice(0, quota), fresh, duePool.slice(quota)).slice(0, size);
  return { chosen, count: chosen.filter(c => c.hit).length, backlog };
}
/** 今日 5 分钟记忆编排：命中优先；积压态静默切抢救甜区 + 零新卡 + 冰盒；否则 60% 到期 + 40% 新卡；不足 3 不投影。 */
export function projectVocabDeckPractice(input: {
  readonly words: readonly PracticeWord[]; readonly contextHits: readonly string[]; readonly day: string;
}): PlanCandidate | undefined {
  const { chosen: selection, count, backlog } = chooseWords(input.words, input.day, 8, input.contextHits);
  const chosen = selection.map(c => c.row);
  if (chosen.length < 3) return undefined;
  const qaWords = chosen.filter(w => isQaMemorizeCard(w, w.deckKind));
  const isQa = qaWords.length > 0;
  const qaTitles = [...new Set(qaWords.map(w => w.deckTitle?.trim()).filter((t): t is string => Boolean(t)))];
  const action = `${isQa ? '复习' : '背'} ${chosen.length} `;
  const total = action + (isQa ? '张记忆卡' : '个词');
  if (backlog.active) {
    return {
      id: `vocab-deck:${input.day}`, topic: isQa ? (qaTitles.length === 1 ? qaTitles[0]! : '记忆卡复习') : '词汇记忆',
      kind: 'review', minutes: 5, input: 'tap',
      title: `5 分钟轻回温（${chosen.length} 条将忘${isQa ? '要点' : '词句'}）`,
      durationBasis: '一组记忆卡约 5 分钟，按客观表现排程。', open: { kind: 'vocab', id: 'session', rev: 1 },
      reason: `忙了一阵子，先挑 ${chosen.length} 条快淡掉但一秒能捞回来的，其余旧卡已安静归池，没有欠债。`,
      evidence: chosen.map(w => w.key), delayImpact: '',
    };
  }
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
const normOption = (value: string) => value.trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
function usableOption(raw: string, lang: 'en' | 'zh') {
  const value = raw.trim();
  if (!value || /[\r\n\t\u0000-\u001f]/u.test(value) || !/[\p{L}\p{N}]/u.test(value)) return false;
  if (/[$\\{}^_=<>|.!?。！？；;，,]/.test(value)) return false;
  if (value.length > (lang === 'zh' ? 16 : 40) || (lang === 'en' && value.split(/\s+/).length > 4)) return false;
  return lang === 'zh' ? /\p{Script=Han}/u.test(value) : !/\p{Script=Han}/u.test(value);
}
function addUniqueHead(
  head: string, lang: 'en' | 'zh', seen: Set<string>, picked: string[], accept?: (head: string) => boolean,
) {
  const n = normOption(head);
  if (!n || seen.has(n) || (accept && !accept(head))) return;
  seen.add(n);
  picked.push(head);
}
function pickHashed(
  candidates: readonly string[], key: string, lang: 'en' | 'zh', seen: Set<string>, picked: string[],
  accept?: (head: string) => boolean,
) {
  const fresh = candidates.filter(h => Boolean(normOption(h)) && !seen.has(normOption(h)) && (!accept || accept(h)));
  for (let i = 0; fresh.length && picked.length < 3 && i < fresh.length + 3; i += 1) {
    const at = Number.parseInt(stableId('vocab-distractor', key, String(i)).slice(0, 8), 16) % fresh.length;
    addUniqueHead(fresh[at]!, lang, seen, picked, accept);
  }
  for (let i = 0; i < fresh.length && picked.length < 3; i += 1) addUniqueHead(fresh[i]!, lang, seen, picked, accept);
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
function collectDistractors(
  pool: readonly EnrichedSessionRow[], key: string, lang: 'en' | 'zh',
  confusableMap: ReadonlyMap<string, readonly string[]> | undefined,
  target: Pick<EnrichedSessionRow, 'head' | 'conceptId' | 'topic'> | undefined,
  pools: DistractorPool | undefined, accept?: (head: string) => boolean,
): readonly string[] {
  const self = target ?? pool.find(item => item.key === key);
  const seen = new Set<string>(self?.head ? [normOption(self.head)] : []);
  const picked: string[] = [];
  for (const lookup of confusableMap?.size ? [key, self?.conceptId, self?.head, self?.head?.toLowerCase()] : []) {
    for (const raw of (lookup ? confusableMap!.get(lookup) : undefined) ?? []) {
      addUniqueHead(raw.trim(), lang, seen, picked, accept);
      if (picked.length >= 3) return picked;
    }
  }
  const idx = pools ?? buildDistractorPools(pool);
  if (self?.topic) pickHashed(idx.get(`${lang}:${self.topic}`) ?? [], `${key}:topic`, lang, seen, picked, accept);
  if (picked.length < 3) pickHashed(idx.get(lang) ?? [], key, lang, seen, picked, accept);
  return picked;
}
/** recognize 干扰项：优先取易混邻居，不足 3 个再按同主题、同语种稳定散列补齐。 */
export function memorizeDistractors(
  pool: readonly EnrichedSessionRow[], key: string, lang: 'en' | 'zh',
  confusableMap?: ReadonlyMap<string, readonly string[]>,
  target?: Pick<EnrichedSessionRow, 'head' | 'conceptId' | 'topic'>,
  pools?: DistractorPool,
): readonly string[] {
  return collectDistractors(pool, key, lang, confusableMap, target, pools);
}
function clozeContext(row: EnrichedSessionRow) {
  const target = (row.cloze?.target ?? row.head).trim();
  const example = row.example ?? '';
  const present = row.lang === 'zh' ? example.includes(target) : example.toLowerCase().includes(target.toLowerCase());
  if (!target || !present) return null;
  const words = example.match(/[\p{L}\p{N}]+/gu) ?? [];
  const visible = new Set<string>();
  for (let i = 0; i < words.length; i += 1) {
    let joined = '';
    for (let j = i; j < Math.min(words.length, i + 4); j += 1) {
      joined += normOption(words[j]!);
      visible.add(joined);
    }
  }
  const visibleText = normOption(example);
  const blocked = new Set([normOption(target), normOption(row.head)]);
  const accept = (raw: string) => {
    const value = normOption(raw);
    if (!usableOption(raw, row.lang) || !value || blocked.has(value) || visible.has(value)) return false;
    return !(row.lang === 'zh' && visibleText.includes(value));
  };
  return { accept };
}
function memorizeClozeDistractors(
  pool: readonly EnrichedSessionRow[], row: EnrichedSessionRow, pools: DistractorPool,
): readonly string[] {
  const context = clozeContext(row);
  if (!context) return [];
  return collectDistractors(pool, row.key, row.lang, undefined, row, pools, context.accept);
}
function alternateContext(row: EnrichedSessionRow, encounters: number) {
  const { contexts, head } = row;
  if (!contexts || contexts.length < 2 || !row.backtrace?.length || !head.trim()) return;
  if (row.cloze && row.cloze.target.toLowerCase() !== head.toLowerCase()) return;
  const sentenceKey = (text: string) => normOption(text.normalize('NFKC'));
  const original = sentenceKey(row.example ?? contexts[0]!.sentence);
  const seen = new Set<string>();
  const word = String.raw`(?!\p{Script=Han})[\p{L}\p{M}\p{N}_]`;
  const left = /^\p{Script=Han}/u.test(head) ? '' : `(?<!${word})`;
  const right = /\p{Script=Han}$/u.test(head) ? '' : `(?!${word})`;
  const literal = head.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/gu, '\\s+');
  const target = new RegExp(`${left}${literal}${right}`, 'giu');
  const alternatives = contexts.filter(({ sentence, at }) => {
    const key = sentenceKey(sentence);
    if (!key || seen.has(key) || ![...sentence.matchAll(target)].some(match => match.index === at)) return false;
    const visible = sentence.replace(target, '');
    if (!/[\p{L}\p{N}]/u.test(visible) || visible.normalize('NFKC').search(target) >= 0) return false;
    seen.add(key);
    return true;
  });
  const start = alternatives.findIndex(ctx => sentenceKey(ctx.sentence) === original);
  if (start < 0 || encounters % alternatives.length === 0) return;
  return alternatives[(start + encounters) % alternatives.length];
}

function buildMemorizeSessionCard(
  rows: readonly EnrichedSessionRow[],
  input: EnrichedSessionRow,
  schedule: SessionSchedule | undefined,
  lapseStreak: number,
  options: MemorizeSessionOptions | undefined,
  getPools: () => DistractorPool,
): EnrichedSessionCard {
  const level = schedule?.level ?? 0;
  const { contexts: _contexts, selfCheck, ...base } = input;
  const qaCard = selfCheck || isQaMemorizeCard(base);
  const alternate = !qaCard && level >= 4 ? alternateContext(input, schedule?.encounters ?? 1) : undefined;
  const row = alternate ? {
    ...base, example: alternate.sentence, cloze: { target: base.head },
    backtrace: [alternate.id, ...(base.backtrace ?? []).filter(id => id !== alternate.id)].slice(0, 4),
  } : base;
  const mode: MemorizeTaskMode = qaCard ? 'recall'
    : alternate ? 'transfer'
    : level >= 3 && row.audioKey ? 'shadow'
    : level >= 2 && (row.example || row.cloze) ? 'cloze' : 'recognize';
  const opportunity = memorizeOpportunity(vocabScheduleKey(row), schedule);
  const card = { ...row, mode, opportunity, ...(lapseStreak > 0 ? { lapseStreak } : {}) };
  const clozeLike = mode === 'cloze' || mode === 'transfer' || mode === 'shadow'
    || (mode === 'recognize' && !!row.cloze);
  if (clozeLike) {
    return { ...card, distractors: memorizeClozeDistractors(rows, row, getPools()) };
  }
  if (mode !== 'recognize' || !row.gloss) return card;
  const distractors = memorizeDistractors(rows, row.key, row.lang, options?.confusableMap, row, getPools());
  return { ...card, distractors };
}

/** 会话选卡纯逻辑：命中优先；积压态降序可提取度先救将忘、新卡 0%、深遗忘入冰盒；否则 cognition@6.1 到期 60% + 新词 40%。 */
export function composeMemorizeSession(
  rows: readonly EnrichedSessionRow[], schedules: ReadonlyMap<string, SessionSchedule>,
  day: string, size: number, options?: MemorizeSessionOptions,
): readonly EnrichedSessionCard[] {
  const { chosen } = chooseWords(rows, day, size, options?.contextHits, schedules);
  let pools: DistractorPool | undefined;
  const getPools = () => (pools ??= buildDistractorPools(rows));
  return chosen.map(({ row, schedule, lapseStreak }) =>
    buildMemorizeSessionCard(rows, row, schedule, lapseStreak, options, getPools));
}

/** 仅按当前授权可读的 rows 核验并投影本轮待巩固/待继续卡片，不把未到期旧卡塞回日程队列。 */
export function resolveMemorizeCarryoverCards(
  rows: readonly EnrichedSessionRow[], schedules: ReadonlyMap<string, SessionSchedule>,
  keys: readonly string[], options?: MemorizeSessionOptions,
): readonly EnrichedSessionCard[] {
  if (!keys.length) return [];
  const wanted = new Set(keys);
  const byKey = new Map<string, EnrichedSessionRow>();
  for (const row of rows) {
    if (wanted.has(row.key) && !byKey.has(row.key)) byKey.set(row.key, row);
  }
  if (!byKey.size) return [];
  let pools: DistractorPool | undefined;
  const getPools = () => (pools ??= buildDistractorPools(rows));
  const cards: EnrichedSessionCard[] = [];
  for (const key of wanted) {
    const row = byKey.get(key);
    if (!row) continue;
    const schedule = schedules.get(vocabScheduleKey(row));
    const lapseStreak = schedule?.lapseStreak ?? 0;
    cards.push(buildMemorizeSessionCard(rows, row, schedule, lapseStreak, options, getPools));
  }
  return cards;
}
