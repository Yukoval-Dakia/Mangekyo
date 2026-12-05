import type { MemorizeCardKind, MemorizeOutcome, MemorizeSourceContext, MemorizeStoppingSignal, Occurrence, SessionCard } from './api';

/* Wave E 会话纯函数（零依赖，可单测）：
   - 交互态派发：服务端 mode 为主，缺要素时降级（shadow 无音频→cloze/recognize；cloze 无例句→recognize）。
   - 队尾复检：incorrect/revealed 的卡重排队尾一次（同卡只重排一次）。 */

export type EffectiveMode = 'recognize' | 'cloze' | 'shadow' | 'transfer';

export function effectiveMode(card: SessionCard): EffectiveMode {
  if (card.mode === 'shadow' && !card.audioKey) return card.example || card.cloze ? 'cloze' : 'recognize';
  if (card.mode === 'transfer' && !card.backtrace?.length) return card.example || card.cloze ? 'cloze' : 'recognize';
  if (card.mode === 'cloze' && !card.example && !card.cloze) return 'recognize';
  if (card.mode === 'recognize' && !(card.distractors && card.distractors.length >= 3)) return card.example || card.cloze ? 'cloze' : 'recognize';
  return card.mode;
}

export type CardProgress = {
  readonly outcome?: MemorizeOutcome;
  readonly hintUsed: boolean;
  readonly requeued: boolean;
};

/* 作答结算：返回新队列与下一张下标。incorrect/revealed 且未重排过的卡追加到队尾一次。 */
export function advanceQueue(
  cards: readonly SessionCard[],
  progress: ReadonlyMap<string, CardProgress>,
  index: number,
  outcome: MemorizeOutcome,
): { readonly cards: readonly SessionCard[]; readonly progress: ReadonlyMap<string, CardProgress>; readonly next: number | null } {
  const card = cards[index];
  if (!card) return { cards, progress, next: null };
  const prior = progress.get(card.key);
  const entry: CardProgress = { outcome, hintUsed: prior?.hintUsed ?? false, requeued: prior?.requeued ?? false };
  const requeue = (outcome === 'incorrect' || outcome === 'revealed') && !entry.requeued && index < cards.length - 1;
  const nextProgress = new Map(progress);
  nextProgress.set(card.key, requeue ? { ...entry, requeued: true } : entry);
  const nextCards = requeue ? [...cards.slice(0, index), ...cards.slice(index + 1), card] : cards;
  const nextIndex = requeue ? index : index + 1;
  return { cards: nextCards, progress: nextProgress, next: nextIndex < nextCards.length ? nextIndex : null };
}

export function markHint(progress: ReadonlyMap<string, CardProgress>, card: SessionCard): ReadonlyMap<string, CardProgress> {
  const prior = progress.get(card.key);
  const next = new Map(progress);
  next.set(card.key, { ...(prior?.outcome ? { outcome: prior.outcome } : {}), hintUsed: true, requeued: prior?.requeued ?? false });
  return next;
}

/* cloze 词块：答案 + 干扰块洗牌（稳定伪随机，不依赖服务端）。仅用于词块点选模式。 */
export function clozeChunks(card: SessionCard): readonly string[] {
  const target = card.cloze?.target ?? card.head;
  const pool: string[] = [target];
  const example = card.example ?? '';
  for (const word of example.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/)) {
    if (word && word.length > 2 && !pool.some(item => item.toLowerCase() === word.toLowerCase()) && pool.length < 4) pool.push(word);
  }
  const filler = card.lang === 'zh' ? ['之', '其', '而', '以'] : ['the', 'of', 'into', 'quite'];
  for (const item of filler) if (pool.length < 4 && !pool.includes(item)) pool.push(item);
  let seed = 0;
  for (const char of card.key) seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
  return pool
    .map((word, at) => ({ word, order: (seed + at * 2654435761) >>> 0 }))
    .sort((left, right) => left.order - right.order)
    .map(item => item.word);
}

/* 在例句中挖空：返回分段便于渲染。 */
export function clozeSegments(card: SessionCard): readonly { readonly blank: boolean; readonly text: string }[] {
  const example = card.example ?? '';
  const target = card.cloze?.target ?? card.head;
  if (!example) return [{ blank: true, text: target }];
  const at = card.lang === 'zh' ? example.indexOf(target) : example.toLowerCase().indexOf(target.toLowerCase());
  if (at < 0) return [{ blank: false, text: example }];
  return [
    { blank: false, text: example.slice(0, at) },
    { blank: true, text: example.slice(at, at + target.length) },
    { blank: false, text: example.slice(at + target.length) },
  ].filter(segment => segment.text !== '');
}

export function normalizeAnswer(value: string): string {
  return value.trim().toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function clozeMatches(card: SessionCard, input: string): boolean {
  const target = normalizeAnswer(card.cloze?.target ?? card.head);
  return normalizeAnswer(input) === target;
}

/** 辨认态只在答完后展示词头；例句挖空同词，不能提前泄露答案。 */
export function maskedRecognitionExample(card: SessionCard): readonly { readonly blank: boolean; readonly text: string }[] {
  const { cloze: _cloze, ...rest } = card;
  return clozeSegments(rest);
}

export const CARD_KIND_LABEL: Record<MemorizeCardKind, { readonly text: string; readonly tone: 'neutral' | 'amber' | 'accent' }> = {
  vocab: { text: '词汇', tone: 'neutral' },
  formula: { text: '公式', tone: 'accent' },
  concept_pair: { text: '易混对', tone: 'amber' },
  fact: { text: '要点', tone: 'neutral' },
};

export function cardKindMeta(kind?: MemorizeCardKind) {
  return CARD_KIND_LABEL[kind ?? 'vocab'] ?? CARD_KIND_LABEL.vocab;
}

export function safeSourceContextHref(context?: MemorizeSourceContext): string | null {
  const href = context?.href?.trim();
  if (!href || !href.startsWith('/') || href.startsWith('//') || href.includes('\n') || href.includes('\r')) return null;
  return href;
}

export function occurrenceSourceHref(occurrence?: Occurrence): string | null {
  const mark = occurrence?.mark;
  if (!mark) return null;
  if (mark.paperId) return `/papers/${encodeURIComponent(mark.paperId)}`;
  if (mark.materialId) return `/materials/saved/${encodeURIComponent(mark.materialId)}`;
  return null;
}

export function shouldOfferCompanionCounterexample(
  card: { readonly lapseStreak?: number | undefined },
  state: { readonly wrong?: boolean | undefined; readonly revealed?: boolean | undefined } = {},
): boolean {
  return (card.lapseStreak ?? 0) >= 2 || Boolean(state.wrong) || Boolean(state.revealed);
}

export function buildCompanionCounterexampleCitation(card: {
  readonly head: string;
  readonly gloss?: string | undefined;
  readonly example?: string | undefined;
  readonly kind?: MemorizeCardKind | undefined;
  readonly sourceContext?: MemorizeSourceContext | undefined;
  readonly lapseStreak?: number | undefined;
}): { readonly title: string; readonly text: string; readonly topic: string; readonly focusLabel: string } {
  const kindText = cardKindMeta(card.kind).text;
  const lines = [
    `记忆卡（${kindText}）：${card.head}`,
    ...(card.gloss ? [`说明：${card.gloss}`] : []),
    ...(card.example ? [`语境：${card.example}`] : []),
    ...(card.sourceContext?.label ? [`出处：${card.sourceContext.label}`] : []),
    ...((card.lapseStreak ?? 0) >= 2 ? [`说明：这张卡已经连续易忘 ${card.lapseStreak} 次。`] : []),
    `请用最小反例和易混对比帮我把「${card.head}」彻底讲清，并指出最容易混淆的地方。`,
  ];
  return {
    title: `${kindText} · ${card.head}`,
    text: lines.join('\n'),
    topic: 'memorize-counterexample',
    focusLabel: card.sourceContext?.label ?? card.head,
  };
}

export type SessionAttemptTelemetry = {
  readonly correct: boolean;
  readonly latencyMs: number;
};

export type MemorizeSessionSnapshot = {
  readonly cards: readonly SessionCard[];
  readonly progress: readonly (readonly [string, CardProgress])[];
  readonly index: number;
  readonly done: boolean;
  readonly day: string;
  readonly source?: { readonly kind: string; readonly label: string };
  readonly stoppingSignal?: MemorizeStoppingSignal;
  readonly recentAttempts?: readonly SessionAttemptTelemetry[];
};

export function memorizeSessionSnapshotKey(plan?: string, deck?: string): string {
  return `memorize-session:${plan ?? 'default'}:${deck ?? 'today'}`;
}

export function serializeSessionSnapshot(state: {
  readonly cards: readonly SessionCard[];
  readonly progress: ReadonlyMap<string, CardProgress>;
  readonly index: number;
  readonly done: boolean;
  readonly day: string;
  readonly source?: { readonly kind: string; readonly label: string };
  readonly stoppingSignal?: MemorizeStoppingSignal;
  readonly recentAttempts?: readonly SessionAttemptTelemetry[];
}): MemorizeSessionSnapshot {
  return {
    cards: state.cards,
    progress: [...state.progress.entries()],
    index: state.index,
    done: state.done,
    day: state.day,
    ...(state.source ? { source: state.source } : {}),
    ...(state.stoppingSignal ? { stoppingSignal: state.stoppingSignal } : {}),
    ...(state.recentAttempts?.length ? { recentAttempts: state.recentAttempts.slice(-8) } : {}),
  };
}

export function deserializeSessionSnapshot(raw: unknown): {
  readonly cards: readonly SessionCard[];
  readonly progress: ReadonlyMap<string, CardProgress>;
  readonly index: number;
  readonly done: boolean;
  readonly day: string;
  readonly source?: { readonly kind: string; readonly label: string };
  readonly stoppingSignal?: MemorizeStoppingSignal;
  readonly recentAttempts: readonly SessionAttemptTelemetry[];
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<MemorizeSessionSnapshot>;
  if (!Array.isArray(obj.cards) || typeof obj.index !== 'number' || typeof obj.done !== 'boolean' || typeof obj.day !== 'string') {
    return null;
  }
  const progress = new Map<string, CardProgress>();
  if (Array.isArray(obj.progress)) {
    for (const pair of obj.progress) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1] && typeof pair[1] === 'object') {
        progress.set(pair[0], pair[1] as CardProgress);
      }
    }
  }
  const safeIndex = obj.cards.length ? Math.max(0, Math.min(obj.cards.length - 1, Math.floor(obj.index))) : 0;
  return {
    cards: obj.cards,
    progress,
    index: safeIndex,
    done: obj.done || obj.cards.length === 0,
    day: obj.day,
    ...(obj.source ? { source: obj.source } : {}),
    ...(obj.stoppingSignal ? { stoppingSignal: obj.stoppingSignal } : {}),
    recentAttempts: Array.isArray(obj.recentAttempts) ? obj.recentAttempts : [],
  };
}

export type MemorizeStoppingLineView = {
  readonly stopRecommended: boolean;
  readonly fatigueEarlyStop: boolean;
  readonly reason: string;
  readonly headline: string;
};

export function resolveMemorizeStoppingLine(
  serverSignal: MemorizeStoppingSignal | undefined,
  recentAttempts: readonly SessionAttemptTelemetry[] = [],
): MemorizeStoppingLineView | null {
  let localFatigue = false;
  if (recentAttempts.length >= 3) {
    const tail3 = recentAttempts.slice(-3);
    if (tail3.every(s => !s.correct && s.latencyMs > 0 && s.latencyMs <= 1_200)) localFatigue = true;
  }
  if (!localFatigue && recentAttempts.length >= 4) {
    const valid = recentAttempts.slice(-6).filter(s => Number.isFinite(s.latencyMs) && s.latencyMs > 0);
    if (valid.length >= 4) {
      const mid = Math.floor(valid.length / 2);
      const earlyMean = valid.slice(0, mid).reduce((a, b) => a + b.latencyMs, 0) / mid;
      const late = valid.slice(mid);
      const lateMean = late.reduce((a, b) => a + b.latencyMs, 0) / late.length;
      if (late.filter(s => !s.correct).length >= 2 && earlyMean > 0 && lateMean >= 1.8 * earlyMean) {
        localFatigue = true;
      }
    }
  }
  const fatigueEarlyStop = serverSignal?.reason === 'fatigue_early_stop' || localFatigue;
  if (fatigueEarlyStop) {
    return {
      stopRecommended: true,
      fatigueEarlyStop: true,
      reason: 'fatigue_early_stop',
      headline: '最近几张节奏偏紧或略显疲惫，可以先收尾休息一会儿，回头再续效果更好。',
    };
  }
  if (serverSignal?.stop_recommended) {
    return {
      stopRecommended: true,
      fatigueEarlyStop: false,
      reason: serverSignal.reason,
      headline: '今天到期的关键复习都已到位，这组做完就能安心收尾。',
    };
  }
  return null;
}
