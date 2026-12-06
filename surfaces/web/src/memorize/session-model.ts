import type { MemorizeCardKind, MemorizeOutcome, MemorizeSourceContext, MemorizeStoppingSignal, Occurrence, SessionCard } from './api';

export type EffectiveMode = 'recognize' | 'cloze' | 'shadow' | 'transfer';
export type CardProgress = { readonly outcome?: MemorizeOutcome; readonly hintUsed: boolean; readonly requeued: boolean };
export type SessionAttemptTelemetry = { readonly correct: boolean; readonly latencyMs: number };
type SessionBase = {
  readonly cards: readonly SessionCard[]; readonly index: number; readonly done: boolean; readonly day: string;
  readonly source?: { readonly kind: string; readonly label: string }; readonly stoppingSignal?: MemorizeStoppingSignal;
};
export type MemorizeSessionSnapshot = SessionBase & { readonly progress: readonly (readonly [string, CardProgress])[]; readonly recentAttempts?: readonly SessionAttemptTelemetry[] };
export type DeserializedSession = SessionBase & { readonly progress: ReadonlyMap<string, CardProgress>; readonly recentAttempts: readonly SessionAttemptTelemetry[] };

export function deterministicShuffle<T>(items: readonly T[], key: string): T[] {
  let seed = 0;
  for (const ch of key) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  return items.map((item, at) => ({ item, order: (seed + at * 2654435761) >>> 0 })).sort((a, b) => a.order - b.order).map(e => e.item);
}

export function effectiveMode(card: SessionCard): EffectiveMode {
  const fallback = card.example || card.cloze ? 'cloze' : 'recognize';
  if ((card.mode === 'shadow' && !card.audioKey) || (card.mode === 'transfer' && !card.backtrace?.length)) return fallback;
  if (card.mode === 'cloze' && !card.example && !card.cloze) return 'recognize';
  if (card.mode === 'recognize' && !(card.distractors && card.distractors.length >= 3)) return fallback;
  return card.mode;
}

export function advanceQueue(cards: readonly SessionCard[], progress: ReadonlyMap<string, CardProgress>, index: number, outcome: MemorizeOutcome) {
  const card = cards[index];
  if (!card) return { cards, progress, next: null };
  const prior = progress.get(card.key);
  const entry: CardProgress = { outcome, hintUsed: prior?.hintUsed ?? false, requeued: prior?.requeued ?? false };
  const requeue = (outcome === 'incorrect' || outcome === 'revealed') && !entry.requeued && index < cards.length - 1;
  const nextProgress = new Map(progress).set(card.key, requeue ? { ...entry, requeued: true } : entry);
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

export const normalizeAnswer = (value: string) => value.trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
export const clozeMatches = (card: SessionCard, input: string) => normalizeAnswer(input) === normalizeAnswer(card.cloze?.target ?? card.head);
export const maskedRecognitionExample = (card: SessionCard) => { const { cloze: _c, ...rest } = card; return clozeSegments(rest); };

export const CARD_KIND_LABEL: Record<MemorizeCardKind, { readonly text: string; readonly tone: 'neutral' | 'amber' | 'accent' }> = {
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
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1] && typeof pair[1] === 'object') progress.set(pair[0], pair[1] as CardProgress);
    }
  }
  const safeIndex = obj.cards.length ? Math.max(0, Math.min(obj.cards.length - 1, Math.floor(obj.index))) : 0;
  return {
    cards: obj.cards, progress, index: safeIndex, done: obj.done || !obj.cards.length, day: obj.day,
    ...(obj.source ? { source: obj.source } : {}),
    ...(obj.stoppingSignal ? { stoppingSignal: obj.stoppingSignal } : {}),
    recentAttempts: Array.isArray(obj.recentAttempts) ? obj.recentAttempts : [],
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
