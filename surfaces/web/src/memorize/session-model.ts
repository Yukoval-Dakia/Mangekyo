import { isEncounterStatus, type EncounterReport } from '../offline/encounter-receipts';
import type {
  MemorizeCardKind, MemorizeDeckKind, MemorizeOutcome, MemorizeSourceContext,
  MemorizeStoppingSignal, Occurrence, Overview, SessionCard,
} from './api';

export type EffectiveMode = 'recognize' | 'cloze' | 'shadow' | 'transfer' | 'recall';
export type CardProgress = {
  readonly outcome?: MemorizeOutcome;
  readonly hintUsed: boolean;
  readonly requeued: boolean;
  readonly pendingId?: string;
  readonly pending?: { readonly outcome: MemorizeOutcome; readonly latencyMs: number };
};
export type SessionAttemptTelemetry = { readonly correct: boolean; readonly latencyMs: number };
type SessionBase = {
  readonly reports?: readonly EncounterReport[];
  readonly cards: readonly SessionCard[]; readonly index: number; readonly done: boolean; readonly day: string;
  readonly source?: { readonly kind: string; readonly label: string }; readonly stoppingSignal?: MemorizeStoppingSignal;
};
export type MemorizeSessionSnapshot = SessionBase & { readonly progress: readonly (readonly [string, CardProgress])[]; readonly recentAttempts?: readonly SessionAttemptTelemetry[] };
export type DeserializedSession = SessionBase & { readonly progress: ReadonlyMap<string, CardProgress>; readonly recentAttempts: readonly SessionAttemptTelemetry[] };

const QA_FORMULA_RE = /\$[^$\n]+\$|\\\(|\\\[|\\(?:frac|sqrt|Delta|Phi|Omega|alpha|beta|gamma|theta|lambda|mu|pi|sigma|omega|sum|int|vec|cdot|times|leq|geq|neq|approx|rightarrow|Rightarrow)\b|[∫∑√ΔΦΩ]/;
const QA_ZH_RE = /(?:什么|为何|为什么|如何|怎样|怎么|简述|写出|推导|证明|解释|说明|比较|区分|区别|定义|表达式|公式|条件|原理|规律|定律|意义|作用|步骤|原因)/;
const QA_DERIVATION_RE = /\n.*(?:=|→|⇒|∴|∵|\$|\\frac|步骤|条件|答[:：]|解[:：])/;

export function isQaMemorizeCard(card: { readonly head: string; readonly gloss?: string; readonly lang?: 'en' | 'zh'; readonly phonetic?: string }): boolean {
  const head = card.head.trim();
  const gloss = (card.gloss ?? '').trim();
  if (!head) return false;
  if (QA_FORMULA_RE.test(head) || QA_FORMULA_RE.test(gloss)) return true;
  if (/[?？]/.test(head) || head.includes('\n')) return true;
  if (card.lang === 'zh' || /\p{Script=Han}/u.test(head)) {
    if (head.length >= 12 || (head.length >= 7 && QA_ZH_RE.test(head))) return true;
  } else if (head.length >= 36 || head.split(/\s+/).length >= 5) {
    return true;
  }
  return !card.phonetic && QA_DERIVATION_RE.test(gloss);
}

export function classifyMemorizeDeck(
  entries: readonly { readonly head: string; readonly gloss?: string; readonly lang?: 'en' | 'zh'; readonly phonetic?: string }[],
): MemorizeDeckKind {
  const sample = entries.slice(0, 30);
  if (!sample.length) return 'vocab';
  const qaCount = sample.filter(isQaMemorizeCard).length;
  if (qaCount > 0 && qaCount * 2 >= sample.length) return 'qa';
  const zhCount = sample.filter(e => e.lang === 'zh' || /\p{Script=Han}/u.test(e.head)).length;
  const enCount = sample.length - zhCount;
  const mixedLang = zhCount > 0 && enCount > 0 && Math.min(zhCount, enCount) * 5 >= sample.length;
  return (qaCount > 0 && qaCount * 5 >= sample.length) || mixedLang ? 'mixed' : 'vocab';
}

export function resolvedCardKind(card: Pick<SessionCard, 'head' | 'gloss' | 'lang' | 'phonetic' | 'kind' | 'origin' | 'mode'>): MemorizeCardKind {
  if (card.kind && card.kind !== 'vocab') return card.kind;
  if (QA_FORMULA_RE.test(card.head) || QA_FORMULA_RE.test(card.gloss)) return 'formula';
  if (card.mode === 'recall' || isQaMemorizeCard(card)) return 'fact';
  return 'vocab';
}

export type TodayMemorizeSummary = {
  readonly count: number; readonly minutes: number; readonly href: string; readonly chipLabel: string;
  readonly focusTitle: string; readonly focusWhy: string; readonly rowTitle: string; readonly rowWhy: string;
};

export function summarizeTodayMemorize(overview: Overview | undefined, hasScheduledVocab = false): TodayMemorizeSummary | null {
  const personalCount = overview?.personal.length ?? 0;
  const enabledDecks = hasScheduledVocab
    ? []
    : (overview?.decks ?? []).filter(d => d.enabled && (d.dueCount ?? Math.max(0, d.entryCount - d.learned)) > 0);
  const deckDue = enabledDecks.reduce((sum, d) => sum + (d.dueCount ?? Math.max(0, d.entryCount - d.learned)), 0);
  const count = personalCount + deckDue;
  if (count <= 0) return null;
  const minutes = Math.min(10, Math.max(2, Math.ceil(count / 2)));
  // MAN-122 积压态：只呈现克制的轻回温与 ≤8 条可救卡，原始逾期总数永不出现。
  const rescue = overview?.backlog?.active ? Math.max(3, Math.min(8, overview.backlog.sweetZoneCount || count)) : null;
  if (rescue !== null) {
    const href = deckDue === 0
      ? '/memorize/session?deck=personal&from=/today'
      : personalCount === 0 && enabledDecks.length === 1
        ? `/memorize/session?deck=${encodeURIComponent(enabledDecks[0]!.id)}&from=/today`
        : '/memorize/session?plan=today&from=/today';
    return {
      count: rescue, minutes: 5, href, chipLabel: '记忆复习',
      focusTitle: `5 分钟轻回温（${rescue} 条将忘要点）`,
      focusWhy: `忙了一阵子，先挑 ${rescue} 条快淡掉但一秒能捞回来的，其余旧卡已安静归池，没有欠债。`,
      rowTitle: '记忆轻回温',
      rowWhy: `先挑 ${rescue} 条快淡掉但一秒能捞回来的，约 5 分钟；其余旧卡已安静归池，没有欠债。`,
    };
  }
  if (deckDue === 0) {
    return {
      count, minutes, href: '/memorize/session?deck=personal&from=/today', chipLabel: '词句复习',
      focusTitle: `复习 ${count} 条个人词句`, focusWhy: '这批生词和句子快到遗忘点，顺手过一遍最省力。',
      rowTitle: '个人词句复习', rowWhy: `${count} 条待回看，约 ${minutes} 分钟，趁遗忘前过一遍。`,
    };
  }
  if (personalCount === 0 && enabledDecks.length === 1) {
    const deck = enabledDecks[0]!;
    const isCardDeck = deck.deckKind === 'qa' || deck.deckKind === 'mixed';
    return {
      count, minutes, href: `/memorize/session?deck=${encodeURIComponent(deck.id)}&from=/today`,
      chipLabel: isCardDeck ? '记忆卡' : '词书复习',
      focusTitle: `复习「${deck.title}」· ${count} ${isCardDeck ? '张' : '词'}`,
      focusWhy: isCardDeck ? `已加入今天的复习，共 ${count} 张到期记忆卡待核对。` : `已加入今天的复习，共 ${count} 个词条待复习。`,
      rowTitle: deck.title, rowWhy: `${count} ${isCardDeck ? '张记忆卡' : '词'}待复习，约 ${minutes} 分钟，趁遗忘前过一遍。`,
    };
  }
  const hasQa = enabledDecks.some(d => d.deckKind === 'qa' || d.deckKind === 'mixed');
  return {
    count, minutes, href: '/memorize/session?plan=today&from=/today', chipLabel: hasQa ? '记忆复习' : '词句复习',
    focusTitle: hasQa ? `复习 ${count} 张今日到期记忆卡` : `复习 ${count} 条今日待背词句`,
    focusWhy: hasQa ? '包含已加入今天的复习的到期记忆卡，趁遗忘前过一遍。' : '这批词句该复习了，现在顺手过一遍吧。',
    rowTitle: hasQa ? '今日记忆卡复习' : '今日词句复习',
    rowWhy: `${count} ${hasQa ? '张待核对' : '条待回看'}，约 ${minutes} 分钟，趁遗忘前过一遍。`,
  };
}

export function deterministicShuffle<T>(items: readonly T[], key: string): T[] {
  let seed = 0;
  for (const ch of key) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  return items.map((item, at) => ({ item, order: (seed + at * 2654435761) >>> 0 })).sort((a, b) => a.order - b.order).map(e => e.item);
}

export function effectiveMode(card: SessionCard): EffectiveMode {
  if (card.mode === 'recall' || isQaMemorizeCard(card) || (card.origin === 'imported' && (card.kind === 'formula' || card.kind === 'fact'))) return 'recall';
  const fallback = card.example || card.cloze ? 'cloze' : 'recognize';
  if ((card.mode === 'shadow' && !card.audioKey) || (card.mode === 'transfer' && !card.backtrace?.length)) return fallback;
  if (card.mode === 'cloze' && !card.example && !card.cloze) return 'recognize';
  if (card.mode === 'recognize' && !(card.distractors && card.distractors.length >= 3)) return fallback;
  return card.mode;
}

export function canRequeue(cards: readonly SessionCard[], progress: ReadonlyMap<string, CardProgress>, index: number) {
  const card = cards[index];
  return !!card && index < cards.length - 1 && !progress.get(card.key)?.requeued;
}

export function advanceQueue(cards: readonly SessionCard[], progress: ReadonlyMap<string, CardProgress>, index: number, outcome: MemorizeOutcome) {
  const card = cards[index];
  if (!card) return { cards, progress, next: null };
  const prior = progress.get(card.key);
  const requeue = outcome !== 'correct' && canRequeue(cards, progress, index);
  const nextProgress = new Map(progress).set(card.key, prior?.requeued ? {
    ...(prior.outcome ? { outcome: prior.outcome } : {}), hintUsed: prior.hintUsed, requeued: true,
  } : {
    outcome, hintUsed: prior?.hintUsed ?? false, requeued: requeue,
  });
  const nextCards = requeue ? [...cards.slice(0, index), ...cards.slice(index + 1), card] : cards;
  const nextIndex = requeue ? index : index + 1;
  return { cards: nextCards, progress: nextProgress, next: nextIndex < nextCards.length ? nextIndex : null };
}

export function markHint(progress: ReadonlyMap<string, CardProgress>, card: SessionCard): ReadonlyMap<string, CardProgress> {
  const prior = progress.get(card.key);
  return new Map(progress).set(card.key, { ...(prior?.outcome ? { outcome: prior.outcome } : {}), hintUsed: true, requeued: prior?.requeued ?? false });
}

export function clozeChunks(card: SessionCard): readonly string[] {
  const pool: string[] = [card.cloze?.target ?? card.head];
  for (const word of (card.example ?? '').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/)) {
    if (word.length > 2 && !pool.some(i => i.toLowerCase() === word.toLowerCase()) && pool.length < 4) pool.push(word);
  }
  for (const item of card.lang === 'zh' ? ['之', '其', '而', '以'] : ['the', 'of', 'into', 'quite']) {
    if (pool.length < 4 && !pool.includes(item)) pool.push(item);
  }
  return deterministicShuffle(pool, card.key);
}

export function clozeSegments(card: SessionCard): readonly { readonly blank: boolean; readonly text: string }[] {
  const example = card.example ?? '';
  const target = card.cloze?.target ?? card.head;
  if (!example) return [{ blank: true, text: target }];
  const at = card.lang === 'zh' ? example.indexOf(target) : example.toLowerCase().indexOf(target.toLowerCase());
  if (at < 0) return [{ blank: false, text: example }];
  return [{ blank: false, text: example.slice(0, at) }, { blank: true, text: example.slice(at, at + target.length) }, { blank: false, text: example.slice(at + target.length) }].filter(s => s.text !== '');
}

export function summarizeSessionProgress(
  cards: readonly SessionCard[],
  progress: ReadonlyMap<string, CardProgress>,
  index: number,
): { readonly label: string; readonly percent: number; readonly isRevisit: boolean; readonly requeuedPending: number } {
  const total = cards.length;
  if (!total) return { label: '0 / 0', percent: 0, isRevisit: false, requeuedPending: 0 };
  const current = cards[index];
  const isRevisit = Boolean(current && progress.get(current.key)?.requeued);
  const requeuedPending = cards.slice(index).filter(c => progress.get(c.key)?.requeued).length;
  const remaining = Math.max(1, total - index);
  const firstPassStep = Math.min(total, index + requeuedPending + 1);
  const label = isRevisit
    ? `回队巩固 · 剩 ${remaining} 张`
    : requeuedPending > 0
      ? `${firstPassStep} / ${total} · ${requeuedPending} 张稍后再见`
      : `${Math.min(total, index + 1)} / ${total}`;
  const percent = Math.min(98, Math.round(((index + requeuedPending * 0.5) / total) * 100));
  return { label, percent, isRevisit, requeuedPending };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function maskRecognitionGloss(card: Pick<SessionCard, 'head' | 'gloss' | 'lang'>): string {
  const head = card.head.trim();
  if (!card.gloss || !head) return card.gloss;
  if (card.lang === 'zh' || /\p{Script=Han}/u.test(head)) {
    return head.length >= 2 ? card.gloss.replaceAll(head, '____') : card.gloss;
  }
  const tokens = head.split(/\s+/).filter(Boolean);
  if (tokens.length === 1 && /^[A-Za-z][A-Za-z'-]{1,}$/.test(head)) {
    const stem = head.length >= 4 && head.endsWith('e')
      ? `${escapeRe(head.slice(0, -1))}(?:e|es|ed|ing|ly|r|rs)?`
      : head.length >= 4 && head.endsWith('y')
        ? `${escapeRe(head.slice(0, -1))}(?:y|ies|ied|ying|ily)?`
        : `${escapeRe(head)}(?:s|es|ed|d|ing|ly|er|est)?`;
    return card.gloss.replace(new RegExp(`(?<![A-Za-z])${stem}(?![A-Za-z])`, 'gi'), '____');
  }
  return card.gloss.replace(new RegExp(`(?<![A-Za-z])${tokens.map(escapeRe).join('\\s+')}(?![A-Za-z])`, 'gi'), '____');
}

export const normalizeAnswer = (value: string) => value.trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
export const clozeMatches = (card: SessionCard, input: string) => normalizeAnswer(input) === normalizeAnswer(card.cloze?.target ?? card.head);
export const maskedRecognitionExample = (card: SessionCard) => { const { cloze: _c, ...rest } = card; return clozeSegments(rest); };

const CARD_KIND_LABEL: Record<MemorizeCardKind, { readonly text: string; readonly tone: 'neutral' | 'amber' | 'accent' }> = {
  vocab: { text: '词汇', tone: 'neutral' }, formula: { text: '公式', tone: 'accent' }, concept_pair: { text: '易混对', tone: 'amber' }, fact: { text: '要点', tone: 'neutral' },
};
export const cardKindMeta = (kind?: MemorizeCardKind) => CARD_KIND_LABEL[kind ?? 'vocab'] ?? CARD_KIND_LABEL.vocab;

export const safeSourceContextHref = (context?: MemorizeSourceContext) => {
  const href = context?.href?.trim();
  return href && href.startsWith('/') && !href.startsWith('//') && !/[\r\n]/.test(href) ? href : null;
};

export const occurrenceSourceHref = (o?: Occurrence) =>
  o?.mark.paperId ? `/papers/${encodeURIComponent(o.mark.paperId)}` : o?.mark.materialId ? `/materials/saved/${encodeURIComponent(o.mark.materialId)}` : null;

export const shouldOfferCompanionCounterexample = (
  card: { readonly lapseStreak?: number | undefined },
  state: { readonly wrong?: boolean | undefined; readonly revealed?: boolean | undefined } = {},
) => (card.lapseStreak ?? 0) >= 2 || Boolean(state.wrong) || Boolean(state.revealed);

export function buildCompanionCounterexampleCitation(card: {
  readonly head: string; readonly gloss?: string | undefined; readonly example?: string | undefined;
  readonly kind?: MemorizeCardKind | undefined; readonly sourceContext?: MemorizeSourceContext | undefined; readonly lapseStreak?: number | undefined;
}) {
  const kindText = cardKindMeta(card.kind).text;
  const lines = [
    `记忆卡（${kindText}）：${card.head}`,
    ...(card.gloss ? [`说明：${card.gloss}`] : []),
    ...(card.example ? [`语境：${card.example}`] : []),
    ...(card.sourceContext?.label ? [`出处：${card.sourceContext.label}`] : []),
    ...((card.lapseStreak ?? 0) >= 2 ? [`说明：这张卡已经连续易忘 ${card.lapseStreak} 次。`] : []),
    `请用最小反例和易混对比帮我把「${card.head}」彻底讲清，并指出最容易混淆的地方。`,
  ];
  return { title: `${kindText} · ${card.head}`, text: lines.join('\n'), topic: 'memorize-counterexample', focusLabel: card.sourceContext?.label ?? card.head };
}

export const memorizeSessionSnapshotKey = (plan?: string, deck?: string) => `memorize-session:${plan ?? 'default'}:${deck ?? 'today'}`;

export const serializeSessionSnapshot = (state: Omit<DeserializedSession, 'recentAttempts'> & { readonly recentAttempts?: readonly SessionAttemptTelemetry[] }): MemorizeSessionSnapshot => ({
  cards: state.cards, progress: [...state.progress.entries()], index: state.index, done: state.done, day: state.day,
  ...(state.reports?.length ? { reports: state.reports } : {}),
  ...(state.source ? { source: state.source } : {}),
  ...(state.stoppingSignal ? { stoppingSignal: state.stoppingSignal } : {}),
  ...(state.recentAttempts?.length ? { recentAttempts: state.recentAttempts.slice(-8) } : {}),
});

export function deserializeSessionSnapshot(raw: unknown): DeserializedSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<MemorizeSessionSnapshot>;
  if (!Array.isArray(obj.cards) || typeof obj.index !== 'number' || typeof obj.done !== 'boolean' || typeof obj.day !== 'string') return null;
  const progress = new Map<string, CardProgress>();
  if (Array.isArray(obj.progress)) {
    for (const pair of obj.progress) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[1] || typeof pair[1] !== 'object') continue;
      const entry = pair[1] as CardProgress;
      if (typeof entry.hintUsed !== 'boolean' || typeof entry.requeued !== 'boolean') return null;
      if (entry.outcome !== undefined && !['correct', 'incorrect', 'revealed'].includes(entry.outcome)) return null;
      const pending = entry.pending;
      if (entry.pendingId !== undefined && (!pending || entry.requeued || typeof entry.pendingId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(entry.pendingId))) return null;
      if (pending !== undefined && (!pending || !['correct', 'incorrect'].includes(pending.outcome)
        || !Number.isInteger(pending.latencyMs) || pending.latencyMs < 0 || pending.latencyMs > 30000)) return null;
      progress.set(pair[0], entry);
    }
  }
  const safeIndex = obj.cards.length ? Math.max(0, Math.min(obj.cards.length - 1, Math.floor(obj.index))) : 0;
  return {
    cards: obj.cards, progress, index: safeIndex, done: obj.done || !obj.cards.length, day: obj.day,
    ...(Array.isArray(obj.reports) ? { reports: obj.reports.filter(r => typeof r?.id === 'string' && isEncounterStatus(r.status)) } : {}),
    ...(obj.source ? { source: obj.source } : {}),
    ...(obj.stoppingSignal ? { stoppingSignal: obj.stoppingSignal } : {}),
    recentAttempts: Array.isArray(obj.recentAttempts) ? obj.recentAttempts : [],
  };
}

// 排程统计会随作答更新，不参与题面比较。保留选项及顺序，跟读后的小检查也依赖这些选项。
function questionSignature(card: SessionCard) {
  return JSON.stringify([
    card.mode, card.kind, card.example, card.phonetic, card.cloze?.hint, card.audioKey,
    card.distractors, card.backtrace, card.sourceContext?.label, card.sourceContext?.href,
  ]);
}

// 只沿用当天同一批卡的作答状态。题面、出处和可用卡片始终以服务端重读为准。
export function resumeSession(fresh: DeserializedSession, saved: DeserializedSession | null): DeserializedSession {
  if (!saved || saved.done || saved.day !== fresh.day || !saved.progress.size || fresh.done) return fresh;
  const available = new Map(fresh.cards.map(card => [card.key, card]));
  const progress = new Map<string, CardProgress>();
  const cards: SessionCard[] = [];
  let index = 0;
  for (const [at, old] of saved.cards.entries()) {
    const card = available.get(old?.key);
    if (!card || card.lang !== old.lang || card.origin !== old.origin || card.deckId !== old.deckId
      || card.dripId !== old.dripId || card.conceptId !== old.conceptId || card.head !== old.head
      || card.gloss !== old.gloss || card.cloze?.target !== old.cloze?.target) continue;
    const entry = saved.progress.get(card.key);
    if (entry && questionSignature(card) === questionSignature(old)) {
      progress.set(card.key, entry);
    } else if (entry?.requeued) {
      // 同卡已计分。换题后仍只做巩固，不沿用旧题的判定、耗时或提示。
      progress.set(card.key, { requeued: true, hintUsed: false });
    }
    if (at < saved.index) index++;
    cards.push(card);
    available.delete(card.key);
  }
  cards.push(...available.values());
  if (!progress.size) return fresh;
  return {
    ...fresh, cards, index, done: index === cards.length, progress, recentAttempts: saved.recentAttempts,
    ...(saved.reports ? { reports: saved.reports } : {}),
  };
}

export type MemorizeStoppingLineView = { readonly stopRecommended: boolean; readonly fatigueEarlyStop: boolean; readonly reason: string; readonly headline: string };

export function resolveMemorizeStoppingLine(serverSignal: MemorizeStoppingSignal | undefined, recentAttempts: readonly SessionAttemptTelemetry[] = []): MemorizeStoppingLineView | null {
  const fastLapse = recentAttempts.length >= 3 && recentAttempts.slice(-3).every(s => !s.correct && s.latencyMs > 0 && s.latencyMs <= 1_200);
  const valid = recentAttempts.slice(-6).filter(s => Number.isFinite(s.latencyMs) && s.latencyMs > 0);
  const mid = Math.floor(valid.length / 2);
  const mean = (rows: readonly SessionAttemptTelemetry[]) => rows.reduce((a, b) => a + b.latencyMs, 0) / rows.length;
  const slowDrift = !fastLapse && valid.length >= 4 && valid.slice(mid).filter(s => !s.correct).length >= 2 && mean(valid.slice(mid)) >= 1.8 * mean(valid.slice(0, mid));
  if (serverSignal?.reason === 'fatigue_early_stop' || fastLapse || slowDrift) {
    return { stopRecommended: true, fatigueEarlyStop: true, reason: 'fatigue_early_stop', headline: '最近几张节奏偏紧或略显疲惫，可以先收尾休息一会儿，回头再续效果更好。' };
  }
  if (serverSignal?.stop_recommended) {
    return { stopRecommended: true, fatigueEarlyStop: false, reason: serverSignal.reason, headline: '今天到期的关键复习都已到位，这组做完就能安心收尾。' };
  }
  return null;
}
