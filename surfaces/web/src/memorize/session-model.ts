import type { MemorizeOutcome, SessionCard } from './api';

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
