import {
  alignMemorizeEntryKind,
  classifyMemorizeDeck as classifySharedMemorizeDeck,
  isQaMemorizeCard as isSharedQaMemorizeCard,
  resolveMemorizeCardKind,
  type MemorizeCardKindInput,
} from '@mangekyo/contracts';
import { isEncounterStatus, type EncounterReport } from '../offline/encounter-receipts';
import type {
  CompressionReceiptView, MemorizeCardKind, MemorizeDeckKind, MemorizeOutcome, MemorizeSourceContext,
  MemorizeStoppingSignal, Occurrence, Overview, SessionCard,
} from './api';

export type CardProgress = {
  readonly omitted?: readonly {
    readonly key: string;
    readonly conceptId: string;
    readonly dripId: string;
    readonly cardVersion?: string;
    readonly opportunity?: string;
  }[];
  readonly outcome?: MemorizeOutcome;
  readonly hintUsed: boolean;
  readonly requeued: boolean;
  readonly requestId?: string;
  readonly firstOpportunity?: string;
  readonly pendingId?: string;
  readonly pending?: { readonly outcome: MemorizeOutcome; readonly latencyMs: number; readonly taskMode?: SessionCard['mode'] };
};
export type SessionInterruption = {
  readonly kind: 'revoked' | 'mismatch' | 'unverifiable';
  readonly message: string;
};
export type SessionAttemptTelemetry = { readonly correct: boolean; readonly latencyMs: number };
type SessionBase = {
  readonly reports?: readonly EncounterReport[];
  readonly cards: readonly SessionCard[]; readonly index: number; readonly done: boolean; readonly day: string;
  readonly source?: { readonly kind: string; readonly label: string }; readonly stoppingSignal?: MemorizeStoppingSignal;
};
export type MemorizeSessionSnapshot = SessionBase & {
  readonly progress: readonly (readonly [string, CardProgress])[];
  readonly recentAttempts?: readonly SessionAttemptTelemetry[];
};
export type DeserializedSession = SessionBase & {
  readonly compressionReceipt?: CompressionReceiptView;
  readonly progress: ReadonlyMap<string, CardProgress>;
  readonly recentAttempts: readonly SessionAttemptTelemetry[];
  readonly interruption?: SessionInterruption;
};

export function isQaMemorizeCard(card: MemorizeCardKindInput, deckKind?: MemorizeDeckKind): boolean {
  return isSharedQaMemorizeCard(card, deckKind);
}

export function classifyMemorizeDeck(
  entries: readonly MemorizeCardKindInput[],
  declaredDeckKind?: MemorizeDeckKind,
): MemorizeDeckKind {
  return classifySharedMemorizeDeck(entries, declaredDeckKind);
}

export { alignMemorizeEntryKind };

export function resolvedCardKind(
  card: Pick<SessionCard, 'kind' | 'origin' | 'mode'> & { readonly deckKind?: MemorizeDeckKind },
  deckKind?: MemorizeDeckKind,
): MemorizeCardKind {
  return resolveMemorizeCardKind(card, deckKind);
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

type SessionTask =
  | { readonly mode: 'recall' | 'shadow'; readonly cloze?: never }
  | { readonly mode: 'recognize'; readonly gloss: string; readonly example: Cloze['segments']; readonly cloze?: never }
  | { readonly mode: 'cloze' | 'transfer' | 'shadow'; readonly cloze: Cloze };

function isRecallCard(card: SessionCard) {
  return isQaMemorizeCard(card);
}

export function resolveTask(card: SessionCard): SessionTask {
  const recall = { mode: 'recall' } as const;
  if (isRecallCard(card)) return recall;
  // 显式挖空是制卡人选定的题面，不随同一词书能否凑齐干扰项而改变。
  if (card.mode === 'recognize' && card.cloze) {
    const cloze = resolveCloze(card);
    return cloze ? { mode: 'cloze', cloze } : recall;
  }
  const shadow = card.mode === 'shadow' && card.audioKey;
  const distractors = card.distractors?.length ?? 0;
  // 没有例句的小词书仍可在两个或三个选项间辨认，不能只给出正确选项。
  const choices = card.mode === 'recognize' && (distractors >= 3 || (!card.example && distractors > 0));
  if (choices || (shadow && distractors >= 3)) {
    if (shadow) return { mode: 'shadow' };
    const definitionOnly = card.lang === 'en' && resolvedCardKind(card) === 'vocab';
    const example = definitionOnly ? [] : sentenceSegments(card.example ?? '', card.head.trim(), recognitionTarget);
    const gloss = definitionOnly ? recognitionDefinition(card) : maskRecognitionGloss(card);
    if (!/[\p{L}\p{N}]/u.test(gloss) && !example.some(s => !s.blank && /[\p{L}\p{N}]/u.test(s.text))) return recall;
    return { mode: 'recognize', gloss, example };
  }
  const cloze = resolveCloze(card);
  if (!cloze) return recall;
  const mode = shadow ? 'shadow' : card.mode === 'transfer' && card.backtrace?.length ? 'transfer' : 'cloze';
  return { mode, cloze };
}

export function canRequeue(cards: readonly SessionCard[], progress: ReadonlyMap<string, CardProgress>, index: number) {
  const card = cards[index];
  return !!card && index < cards.length - 1 && !progress.get(card.key)?.requeued;
}

export function advanceQueue(
  cards: readonly SessionCard[],
  progress: ReadonlyMap<string, CardProgress>,
  index: number,
  outcome: MemorizeOutcome,
  meta?: { readonly requestId?: string; readonly firstOpportunity?: string },
) {
  const card = cards[index];
  if (!card) return { cards, progress, next: null };
  const prior = progress.get(card.key);
  const requeue = outcome !== 'correct' && canRequeue(cards, progress, index);
  const reqId = meta?.requestId ?? prior?.requestId ?? prior?.pendingId;
  const firstOpp = meta?.firstOpportunity ?? prior?.firstOpportunity ?? card.opportunity;
  const nextProgress = new Map(progress).set(card.key, prior?.requeued ? {
    ...(prior.outcome ? { outcome: prior.outcome } : {}),
    hintUsed: prior.hintUsed,
    requeued: true,
    ...(reqId ? { requestId: reqId } : {}),
    ...(firstOpp ? { firstOpportunity: firstOpp } : {}),
  } : {
    outcome,
    hintUsed: prior?.hintUsed ?? false,
    requeued: requeue,
    ...(reqId ? { requestId: reqId } : {}),
    ...(firstOpp ? { firstOpportunity: firstOpp } : {}),
  });
  const nextCards = requeue ? [...cards.slice(0, index), ...cards.slice(index + 1), card] : cards;
  const nextIndex = requeue ? index : index + 1;
  return { cards: nextCards, progress: nextProgress, next: nextIndex < nextCards.length ? nextIndex : null };
}

function reviewReceipt(points: CompressionReceiptView['points']): CompressionReceiptView {
  return {
    headline: `本轮已少做 ${points.length} 张基础卡，后续复习安排保持不变。`,
    stabilizedCount: points.length, points, priorBeliefOnly: true, promotesToObserved: false,
  };
}

// 服务器只确认可覆盖的概念。队列按同一组的实际卡片身份执行减量，迟到的回执不动当前题。
export function reduceConfirmedReview(
  state: DeserializedSession, requestId: string, candidates: CompressionReceiptView['points'],
) {
  const first = state.cards[0];
  if (!first?.compressionTargets || state.done || state.index < 1) return;
  const attempt = state.progress.get(first.key);
  if (attempt?.requestId !== requestId || attempt.outcome !== 'correct' || attempt.hintUsed ||
    attempt.requeued || attempt.omitted?.length) return;
  const targets = new Map(first.compressionTargets.map(item => [item.key, item]));
  const allowed = new Map(candidates.map(point => [point.prereqConceptId, point]));
  const points: CompressionReceiptView['points'][number][] = [];
  const omitted: NonNullable<CardProgress['omitted']>[number][] = [];
  const cards = state.cards.filter((card, index) => {
    if (index <= state.index || state.progress.has(card.key) || !card.conceptId || !card.dripId || card.deckId) return true;
    const target = targets.get(card.key);
    const point = allowed.get(card.conceptId);
    if (!point || target?.conceptId !== card.conceptId || target.dripId !== card.dripId) return true;
    if (state.cards.some((other, at) => at !== index && other.conceptId === card.conceptId)) return true;
    allowed.delete(card.conceptId);
    omitted.push({
      key: card.key, conceptId: card.conceptId, dripId: card.dripId,
      ...(card.cardVersion && { cardVersion: card.cardVersion }),
      ...(card.opportunity && { opportunity: card.opportunity }),
    });
    points.push(point);
    return false;
  });
  if (!points.length) return;
  const progress = new Map(state.progress).set(first.key, { ...attempt, omitted });
  return { next: { ...state, cards, progress }, receipt: reviewReceipt(points) };
}

export function markHint(progress: ReadonlyMap<string, CardProgress>, card: SessionCard): ReadonlyMap<string, CardProgress> {
  const prior = progress.get(card.key);
  return new Map(progress).set(card.key, {
    ...(prior ?? { requeued: false }),
    hintUsed: true,
  });
}

export type Cloze = { readonly target: string; readonly segments: readonly { readonly blank: boolean; readonly text: string }[] };

// 只用兼容归一化文本匹配。按字素映回原文 UTF-16 下标，保留连字、组合音标和标点。
function clozeSegments(example: string, target: string) {
  const normalized = example.normalize('NFKC');
  const parts = sentenceSegments(normalized, target.normalize('NFKC'));
  if (normalized === example) return parts;
  const offsets = new Map([[0, 0]]);
  let length = 0;
  for (const { segment, index } of new Intl.Segmenter().segment(example)) {
    length += segment.normalize('NFKC').length;
    offsets.set(length, index + segment.length);
  }
  let cursor = 0;
  let start = 0;
  for (const part of parts) {
    cursor += part.text.length;
    const end = offsets.get(cursor);
    if (end === undefined) return []; // 命中落在展开字素内部，退回自核。
    part.text = example.slice(start, end);
    start = end;
  }
  return parts;
}

export function resolveCloze(card: Pick<SessionCard, 'head' | 'cloze' | 'example'>): Cloze | undefined {
  const target = (card.cloze?.target ?? card.head).trim();
  if (!/[\p{L}\p{N}]/u.test(target)) return;
  const segments = clozeSegments(card.example ?? '', target);
  if (!segments.some(s => s.blank) || !segments.some(s => !s.blank && /[\p{L}\p{N}]/u.test(s.text))) return;
  return { target, segments };
}

const wordCharacter = String.raw`(?!\p{Script=Han})[\p{L}\p{M}\p{N}_]`;
// 忽略提示中包围词的下划线，保留标识符内部连接两段文字的下划线。
const edgeUnderscores = new RegExp(`(?<!${wordCharacter})_+|(?<!_)_+(?!${wordCharacter})`, 'gu');

// 片段外仍守词界，内部允许省略或插入判分忽略的字符。例句挖空仍按原文字面定位。
function containsAnswer(text: string, target: string) {
  const answer = normalizeAnswer(target);
  if (!answer || normalizeAnswer(text) === answer) return true;
  const pattern = (word: string) => Array.from(word, escapeRe).join(answerSeparator.source + '*');
  // 两侧都先转小写，覆盖 İ 等会展开为多个码点的字符。
  const clue = text.toLowerCase().replace(edgeUnderscores, ' ');
  return sentenceSegments(clue, answer, pattern).some(segment => segment.blank);
}

// 无独立释义时，导入器可能以完整例句兜底。两种线索都按实际挖空目标核对。
export function clozeHint(card: Pick<SessionCard, 'cloze' | 'gloss'>, target: string) {
  const visible = (text: string) => text.normalize('NFKC').replace(/\p{Cf}/gu, '').trim();
  const answer = visible(target);
  for (const candidate of [card.cloze?.hint, card.gloss]) {
    if (!candidate) continue;
    const clue = visible(candidate);
    if (!clue || containsAnswer(clue, answer)) continue;
    // 兼容归一化可能把符号展开成字母，还要核对可直接提交的原文。
    if ((candidate !== clue || target !== answer) && containsAnswer(candidate, target)) continue;
    return candidate;
  }
  return '';
}

export function clozeChunks(card: SessionCard, { target, segments }: Cloze): readonly string[] {
  const answer = target.trim();
  const visible = segments.filter(s => !s.blank).map(s => s.text).join(' ');
  const words = visible.match(/[\p{L}\p{N}]+/gu) ?? [];
  const visibleWords = new Set<string>();
  for (let i = 0; i < words.length; i += 1) {
    let joined = '';
    for (let j = i; j < Math.min(words.length, i + 4); j += 1) {
      joined += normalizeAnswer(words[j]!);
      visibleWords.add(joined);
    }
  }
  const visibleText = normalizeAnswer(visible);
  const blocked = new Set([normalizeAnswer(answer), normalizeAnswer(card.head)]);
  const usable = (raw: string) => {
    const value = raw.trim();
    if (!value || /[\r\n\t\u0000-\u001f]/u.test(value) || !/[\p{L}\p{N}]/u.test(value)) return false;
    if (/[$\\{}^_=<>|.!?。！？；;，,]/.test(value) || value.length > (card.lang === 'zh' ? 16 : 40)) return false;
    if (card.lang === 'en' && value.split(/\s+/).length > 4) return false;
    if (card.lang === 'zh' ? !/\p{Script=Han}/u.test(value) : /\p{Script=Han}/u.test(value)) return false;
    const normalized = normalizeAnswer(value);
    if (!normalized || blocked.has(normalized) || visibleWords.has(normalized)) return false;
    return !(card.lang === 'zh' && visibleText.includes(normalized));
  };
  const pool = [answer];
  const seen = new Set([normalizeAnswer(answer)]);
  for (const raw of card.distractors ?? []) {
    if (pool.length === 4) break;
    if (!usable(raw)) continue;
    const normalized = normalizeAnswer(raw);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    pool.push(raw.trim());
  }
  return deterministicShuffle(pool, card.key);
}

// 汉字之间无需空格。其余词边界排除相邻字母、组合标记、数字和下划线。
function sentenceSegments(example: string, target: string, targetPattern = literalTarget) {
  if (!target) return [{ blank: false, text: example }];
  // 识别题还要遮住 3±2 等相邻数字中的符号。填空在 resolveCloze 单独校验目标。
  const symbol = !/[\p{L}\p{N}]/u.test(target);
  const left = symbol || /^\p{Script=Han}/u.test(target) ? '' : `(?<!${wordCharacter})`;
  const right = symbol || /\p{Script=Han}$/u.test(target) ? '' : `(?!${wordCharacter})`;
  const pattern = new RegExp(`${left}${targetPattern(target)}${right}`, 'giu');
  const segments = [];
  let start = 0;
  for (const match of example.matchAll(pattern)) {
    if (match.index > start) segments.push({ blank: false, text: example.slice(start, match.index) });
    segments.push({ blank: true, text: match[0] });
    start = match.index + match[0].length;
  }
  if (start < example.length) segments.push({ blank: false, text: example.slice(start) });
  return segments;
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

const literalTarget = (target: string) => target.split(/\s+/).map(escapeRe).join('\\s+');

// 英语识别题只用释义出题，例句留到首答之后。同一句可能同时含原形和不规则变化。
// 导入器允许把例句拼在释义中，甚至用例句替代缺失的释义。
function recognitionDefinition(card: SessionCard) {
  const original = card.example ?? '';
  const sentence = normalizeAnswer(original);
  const example = sentence ? original.replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '') : '';
  const head = normalizeAnswer(card.head);
  // 先按原句剔除重复内容，避免分段时漏掉数字开头或跨分隔符的例句。
  const parts = sentenceSegments(card.gloss, example)
    .flatMap(({ blank, text }, index, all) => {
      if (blank) return [];
      if (index > 0) text = text.replace(/^[\s\p{P}\p{S}]+/u, '');
      if (index < all.length - 1) {
        text = withoutListNumber(text);
        text = text.replace(/(?:(?![.)\]）])[\s\p{P}\p{S}])+$/u, '');
      }
      return withoutInflections(text).split(/(?:[\r\n—]+|\s+[-–]\s+)/u);
    })
    .map(part => part.trim())
    .filter(part => part && normalizeAnswer(part) !== sentence);
  const clues = parts.map(part => {
    if (/\p{Script=Han}/u.test(part)) {
      return part.replace(/[^\p{Script=Han}]+/gu, run => withoutExamples(run) || ' ').trim();
    }
    // 单段英文释义仍可用遮过目标词的整句出题。
    if (parts.length === 1 && !clauseBreak.test(part)) return part;
    return withoutExamples(part).trim();
  }).filter(Boolean);
  // 释义可能跨行，补充说明和术语也参与出题。只有缺少其他解释时才用孤立的用法词。
  const masked = clues.filter(clue => normalizeAnswer(clue) !== head)
    .map(gloss => maskRecognitionGloss({ ...card, gloss }));
  const definitions = masked.filter(hasDefinition);
  return (definitions.length ? definitions : masked.filter(isUsageDefinition)).join('\n');
}

// 仅识别完整标注。past 也可能是普通释义的一部分，简写 past ran 需要动词语境佐证。
function isInflection(note: string, verb: boolean) {
  const label = note.replace(/[:\s]+[a-z][a-z'-]*\.?$/iu, '');
  if (note === label) return false;
  if (/^past$/iu.test(label)) return verb || note.includes(':');
  if (/^(?:1st|2nd|3rd|first|second|third)[-\s]+person\s+(?:singular|plural|sing\.|pl\.)$/iu.test(label)) return true;
  if (/^(?:past|present|plural|singular|comparative|superlative)(?:\s+form)?\s+of$/iu.test(label)) return true;
  if (/^(?:pl\.|sing\.|p\.?p\.|pres\.|plural)$/iu.test(label)) return true;
  return /^(?:past tense and )?(?:past|present)\s+(?:tense|participle|part\.)(?:\s+of)?$/iu.test(label);
}

// 先处理括号内分隔符，保留同一括号中的释义和原有括号。核对时仍展示整份原文。
function withoutInflections(part: string) {
  const cleaned = part.replace(/[(（\[]([^()（）\[\]]+)[)）\]]/gu, (whole, inner: string, offset: number) => {
    const prefix = part.slice(0, offset).split(/[\r\n—;；]|\s+[-–]\s+/u).at(-1)?.trim() ?? '';
    const verb = /\b(?:v[ti]?\.|verb)$/iu.test(prefix) || /^to\s+[a-z]/iu.test(prefix);
    const pieces = inner.split(/([,，;；、—]|\s+[-–]\s+)/u);
    let meaning = '';
    for (let i = 0; i < pieces.length; i += 2) {
      const piece = pieces[i]!;
      if (!isInflection(piece.trim(), verb)) meaning += (meaning ? pieces[i - 1] : '') + piece;
    }
    if (meaning === inner) return whole;
    return meaning.trim() ? whole[0] + meaning.trim() + whole.at(-1) : '';
  });
  return (cleaned === part ? part : cleaned.replace(/[ \t]{2,}/gu, ' ')).trim();
}

// 闭引号和右括号归前句，开引号和左括号归后句。去掉例句后原样拼回其余分段。
const clauseBreak = /([:：;；|]+| \/ |(?<=[.!?。！？][\p{Pf}\p{Pe}"']{0,3})\s*(?=[\p{Pi}\p{Ps}"']{0,3}[a-zA-Z]))/u;

// 人称代词也可引出并列名词短语或关系从句。只在主句中查找紧随主语的谓语。
const personalPredicate = /^(?:i|we|he|she|they)\s+(?:am|is|are|do|does|have|has|said|[a-z]+ed)\b/iu;
const thirdPersonVerb = /^(?:he|she)\s+(?!plus\b)[a-z]{2,}s\b/iu;

// 仅在删去例句时带走它的序号。独立的数字释义仍可出题。
function withoutListNumber(text: string) {
  return text.replace(/(?:^|[\r\n—:：;；])\s*\(?\d+[.)、）]\s*$/u, '').trimEnd();
}

// 定义常用一般现在时和泛指的 you、it 等。中英混排也只凭更明确的例句线索删句，
// 避免把 A device is used to ... 这样的完整解释连同词性之后的正文一起删掉。
const pastPredicate = /\s(?:was|were|had|did|began|came|gave|knew|ran|took|went|wrote)\b/iu;

function startsExample(clause: string) {
  if (!/\s+\w/u.test(clause)) return false;
  const question = /[?？][\s\p{P}]*$/u.test(clause);
  // what 等也可引导名词性释义。句首看问号，句中只检查从句前的谓语。
  const [main = ''] = clause.split(/(?:^|\s)(?:what|why|how|who|whom|whose|which|when|where|that)\b/iu, 1);
  if (!main) return question || /^That\s+(?:is|was|seems|looks|sounds)\b/u.test(clause);
  if (question && /^(?:i|we|he|she|they|you|it|this|these|those|there)\b/iu.test(clause)) return true;
  if (!/^[A-Z]{2}/u.test(main) && (personalPredicate.test(main) || thirdPersonVerb.test(main))) return true;
  // 句首助动词也可引出省略主语的释义，如 can be predicted。
  if (/^(?:do|does|did|can|could|will|would|is|are|was|were|should|must|may|might)\s/iu.test(clause)) return question;
  // 不把不定式中的动词当作主句谓语。
  return pastPredicate.test(main.split(/(?:^|\s)to\b/iu, 1)[0] ?? '');
}

// 同一分隔符既可能引出例句，也可能连接句内分句。保留分隔符，遇到句尾才移除整条例句。
function withoutExamples(text: string) {
  const pieces = text.split(clauseBreak);
  const kept: string[] = [];
  let start = -1;
  let retained = 0;
  for (let i = 0; i < pieces.length; i += 2) {
    const clause = pieces[i]!.replace(/^[\s\p{P}]+/u, '');
    if (start < 0 && startsExample(clause)) start = i;
    if (!/[.!?。！？][\s\p{P}\p{S}]*$/u.test(clause)) continue;
    if (start >= 0) {
      if (start > retained) {
        const before = withoutListNumber(pieces.slice(retained, start - 1).join(''));
        if (/[\p{L}\p{N}]/u.test(before)) kept.push(before);
      }
      retained = i + 2;
    }
    start = -1;
  }
  if (!retained) return text;
  if (retained < pieces.length) kept.push(pieces.slice(retained).join('').trimStart());
  return kept.join(' ');
}

// 完整单词如 phrase 也可以充当释义。只为判断去掉词性前缀，展示时仍保留原文。
function isUsageDefinition(text: string) {
  const words = text.toLowerCase().trim().split(/\s+/u);
  const tag = words[0]?.replace(/[.()[\]]/gu, '');
  const labelled = tag && shortLabels.has(tag);
  if (labelled) words.shift();
  const meaning = words.join(' ');
  // 独立的时态缩写有句点，完整的 past tense 等释义允许末尾标点。
  if (/^(?:past|present)\.$/u.test(meaning)) return false;
  const word = meaning.replace(/[.!?。！？]$/u, '');
  if (labelled && fullLabels.has(word)) return true;
  return ambiguousDefinitions.has(word) || (meaning === word && abbreviations.has(word) && word.length > 1);
}

const ambiguousDefinitions = new Set([
  'informal', 'formal', 'slang', 'colloquial', 'literary', 'archaic', 'obsolete', 'offensive', 'dialect',
  'past', 'present', 'form', 'tense', 'past tense', 'present tense', 'relative', 'possessive', 'article',
  'phrase', 'idiom', 'abbreviation', 'prefix', 'suffix', 'singular', 'plural', 'comparative', 'superlative',
  'definite', 'indefinite', 'countable', 'uncountable', 'adjective', 'adverb', 'also',
]);

function hasDefinition(masked: string) {
  if (/[\p{N}\p{Script=Han}]/u.test(masked)) return true;
  // 可数性缩写本身不算释义。
  const main = masked.toLowerCase()
    .replace(/[(（\[]\s*[cu]\s*[)）\]]/gu, ' ')
    .replace(/(?:^|[\s,;])[-–]\p{L}+/gu, ' ');
  const words = main.match(/\p{L}+\.?/gu) ?? [];
  const labelled = words.some(token => shortLabels.has(token.replace(/\.$/u, '')));
  return words.some(token => {
    const word = token.replace(/\.$/u, '');
    if (shortLabels.has(word) || fullLabels.has(word)) return false;
    return !(labelled || token.endsWith('.')) || !abbreviations.has(word);
  });
}

// art、sing 等本身有词义，只有存在缩写标记时才作为标签处理。
const abbreviations = new Set([
  'art', 'pref', 'suff', 'comb', 'sing', 'i', 't', 'p', 'rel', 'poss', 'infml', 'esp', 'usu',
  'lit', 'fig', 'abbrev', 'pres', 'part', 'comp', 'superl', 'def', 'indef', 'fem', 'masc', 'neut', 'int', 'imp',
  'and', 'or',
]);

const shortLabels = new Set([
  'n', 'v', 'vi', 'vt', 'aux', 'adj', 'adv', 'prep', 'pron', 'det', 'conj', 'interj', 'num',
  'pl', 'tr', 'intr', 'pp', 'phr', 'abbr',
]);

const fullLabels = new Set([
  'noun', 'verb', 'transitive', 'intransitive', 'auxiliary', 'modal',
  'preposition', 'pronoun', 'determiner', 'conjunction', 'interjection', 'numeral',
  'participle', 'infinitive', 'gerund', 'phrasal', 'combining', 'exclamation',
  ...ambiguousDefinitions,
]);

// 识别题的释义遮住常见词形。填空只接受题目明确指定的完整目标。
function recognitionTarget(head: string) {
  if (!/^[a-z][a-z'-]+$/i.test(head)) return literalTarget(head);
  const word = escapeRe(head);
  const forms = [word];
  if (head.length >= 3) forms.push(word + '(?:ly|ful|less|ness)');
  if (head.length >= 3 && !/e$/i.test(head)) forms.push(word + '(?:ers?|est)');
  if (/[^aeiou]y$/i.test(head)) {
    forms.push(word.slice(0, -1) + 'i(?:es|ed|ly|er|est)');
  } else {
    forms.push(word + (/(?:s|x|z|ch|sh)$/i.test(head) ? 'es' : 's'));
    if (/o$/i.test(head)) forms.push(word + 'es');
    if (head.length > 2) forms.push(word + (/e$/i.test(head) ? 'd' : 'ed'));
  }
  const stem = word.length > 2 ? word.replace(/ie$/i, 'y').replace(/([^ei])e$/i, '$1') : word;
  forms.push(stem + 'ing');
  if (/[^aeiou][aeiou][b-df-hj-np-tv-z]$/i.test(head)) {
    forms.push(word + word.slice(-1) + '(?:ed|ing|er|est)');
  }
  return `(?:${forms.join('|')})`;
}

export function maskRecognitionGloss(card: Pick<SessionCard, 'head' | 'gloss' | 'lang'>): string {
  const head = card.head.trim();
  if (!card.gloss || !head) return card.gloss;
  if (!/[\p{L}\p{N}]/u.test(head)) return card.gloss.replaceAll(head, '____');
  if (card.lang === 'zh' || /\p{Script=Han}/u.test(head)) {
    return head.length >= 2 ? card.gloss.replaceAll(head, '____') : card.gloss;
  }
  return sentenceSegments(card.gloss, head, recognitionTarget).map(s => s.blank ? '____' : s.text).join('');
}

const answerSeparator = /[\s\p{P}\p{S}]/gu;
export const normalizeAnswer = (value: string) => value.trim().toLowerCase().replace(answerSeparator, '');
export const clozeMatches = (target: string, input: string) => normalizeAnswer(input) === normalizeAnswer(target);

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
      if (entry.requestId !== undefined && (typeof entry.requestId !== 'string' || entry.requestId.length > 100)) {
        return null;
      }
      if (entry.firstOpportunity !== undefined
        && (typeof entry.firstOpportunity !== 'string' || entry.firstOpportunity.length > 100)) {
        return null;
      }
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

// 旧版只遮首个子串。只有同一空位的首答可以继续，不能把旧题的判定交给翻卡或另一道填空。
function samePendingTask(card: SessionCard, pending: NonNullable<CardProgress['pending']>) {
  const { mode, cloze } = resolveTask(card);
  if (pending.taskMode !== undefined) return pending.taskMode === mode;
  if (!cloze) return mode !== 'recall' || isRecallCard(card);
  // 未记录题型的旧快照在有三个干扰项时判的是识别题。
  if (card.mode === 'recognize' && (card.distractors?.length ?? 0) >= 3) return false;
  const example = card.example ?? '';
  const target = card.cloze?.target ?? card.head;
  const at = card.lang === 'zh' ? example.indexOf(target) : example.toLowerCase().indexOf(target.toLowerCase());
  const blanks = cloze.segments.filter(s => s.blank);
  return blanks.length === 1 && blanks[0]!.text.length === target.length
    && at === (cloze.segments[0]!.blank ? 0 : cloze.segments[0]!.text.length);
}

export function reconcilePendingTask(saved: DeserializedSession): DeserializedSession {
  const card = saved.cards[saved.index];
  if (!card) return saved;
  const entry = saved.progress.get(card.key);
  if (!entry?.pending || samePendingTask(card, entry.pending)) return saved;
  const { pending, pendingId, ...prior } = entry;
  return { ...saved, progress: new Map(saved.progress).set(card.key, prior) };
}

// 排程统计会随作答更新，不参与题面比较。保留选项及顺序，跟读后的小检查也依赖这些选项。
function questionSignature(card: SessionCard) {
  return JSON.stringify([
    card.mode, card.kind, card.example, card.phonetic, card.cloze?.hint, card.audioKey,
    card.distractors, card.backtrace, card.sourceContext?.label, card.sourceContext?.href,
  ]);
}

function sameStringList(a?: readonly string[], b?: readonly string[]) {
  if (!a?.length && !b?.length) return true;
  return Boolean(a && b && a.length === b.length && a.every((item, idx) => item === b[idx]));
}

function sameCardIdentity(card: SessionCard, old: SessionCard) {
  return card.key === old.key && card.lang === old.lang && card.origin === old.origin
    && card.deckId === old.deckId && card.dripId === old.dripId && card.conceptId === old.conceptId
    && card.head === old.head && card.gloss === old.gloss && card.cloze?.target === old.cloze?.target
    && card.cardVersion === old.cardVersion;
}

function sameCardVersion(card: SessionCard, old: SessionCard) {
  return sameCardIdentity(card, old) && card.kind === old.kind && card.example === old.example
    && card.phonetic === old.phonetic && card.cloze?.hint === old.cloze?.hint && card.audioKey === old.audioKey
    && card.sourceContext?.label === old.sourceContext?.label
    && card.sourceContext?.href === old.sourceContext?.href
    && sameStringList(card.backtrace, old.backtrace);
}

function stripTransientCardMeta(card: SessionCard): SessionCard {
  if (!card.latestEncounter) return card;
  const { latestEncounter: _latest, ...rest } = card;
  return rest;
}

function requeuedMatchesServer(
  card: SessionCard,
  old: SessionCard,
  entry: CardProgress,
  day: string,
  reports?: readonly EncounterReport[],
): 'match' | 'superseded' | 'mismatch' {
  const report = entry.requestId ? reports?.find(r => r.id === entry.requestId) : undefined;
  if (report && ['rejected', 'discarded', 'expired'].includes(report.status)) return 'mismatch';
  const expectedOpp = entry.firstOpportunity ?? old.opportunity;
  const latest = card.latestEncounter;
  if (card.opportunity === old.opportunity) {
    if (!latest) return 'match';
    if (latest.day === day && latest.outcome !== 'correct'
      && (!entry.requestId || !latest.requestId || latest.requestId === entry.requestId)) {
      return 'match';
    }
    return latest.opportunity && expectedOpp && latest.opportunity !== expectedOpp ? 'superseded' : 'match';
  }
  if (!latest || latest.day !== day || latest.outcome === 'correct') return 'superseded';
  if (expectedOpp && latest.opportunity !== expectedOpp) return 'superseded';
  if (entry.requestId && latest.requestId && latest.requestId !== entry.requestId) return 'superseded';
  return 'match';
}

function interruptionOf(
  reasons: ReadonlySet<'revoked' | 'mismatch' | 'unverifiable'>,
): SessionInterruption | undefined {
  if (reasons.has('revoked')) {
    return { kind: 'revoked', message: '部分原待巩固或待继续的卡片当前无权读取或已移出，已中断旧内容恢复。' };
  }
  if (reasons.has('mismatch')) {
    return { kind: 'mismatch', message: '部分原待巩固或待继续的卡片版本或题面已变化，已中断旧内容恢复。' };
  }
  if (reasons.has('unverifiable')) {
    return { kind: 'unverifiable', message: '暂时无法核验原待巩固卡片的当前权限与版本，已中断旧内容恢复。' };
  }
  return undefined;
}

export function collectRevisitKeys(saved: DeserializedSession | null): readonly string[] {
  if (!saved || saved.done || !saved.progress.size) return [];
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const card of saved.cards.slice(saved.index)) {
    const entry = saved.progress.get(card.key);
    if (!entry || (!entry.requeued && !entry.pending) || seen.has(card.key)) continue;
    seen.add(card.key);
    keys.push(card.key);
  }
  return keys;
}

// 只有同日、同一批次、同一首答回执和服务端再次确认的卡片可沿用减量。旧页面不保存题面副本。
function verifiedOmissions(fresh: DeserializedSession, saved: DeserializedSession) {
  const first = fresh.cards[0];
  if (!first?.compressionTargets || !saved.cards[0] || !sameCardVersion(first, saved.cards[0]) ||
    first.opportunity !== saved.cards[0].opportunity) return [];
  const attempt = saved.progress.get(first.key);
  if (!attempt?.requestId || attempt.outcome !== 'correct' || attempt.hintUsed || attempt.requeued ||
      !Array.isArray(attempt.omitted) || !saved.reports?.some(r => r.id === attempt.requestId && r.status === 'confirmed')) {
    return [];
  }
  const omitted = attempt.omitted;
  return fresh.cards.filter(card => {
    if (!card.dripId || card.deckId || saved.progress.has(card.key) || saved.cards.some(c => c.key === card.key)) return false;
    const same = (v: { key: string; conceptId: string; dripId: string }) =>
      v?.key === card.key && v.dripId === card.dripId && v.conceptId === card.conceptId;
    return first.compressionTargets?.some(same) && omitted.some(v =>
      same(v) && v.cardVersion === card.cardVersion && v.opportunity === card.opportunity);
  });
}

// 只沿用当天同一批卡的作答状态。题面、出处和可用卡片始终以服务端重读为准。
export function resumeSession(
  fresh: DeserializedSession,
  saved: DeserializedSession | null,
  revisitCards?: readonly SessionCard[],
): DeserializedSession {
  if (!saved || saved.done || saved.day !== fresh.day || !saved.progress.size) return fresh;
  const available = new Map(fresh.cards.map(card => [card.key, card]));
  const omitted = verifiedOmissions(fresh, saved);
  for (const card of omitted) available.delete(card.key);
  const revisit = new Map((revisitCards ?? []).map(card => [card.key, card]));
  const progress = new Map<string, CardProgress>();
  const cards: SessionCard[] = [];
  const interrupted = new Set<'revoked' | 'mismatch' | 'unverifiable'>();
  let index = 0;
  for (const [at, old] of saved.cards.entries()) {
    const entry = saved.progress.get(old?.key);
    const remaining = at >= saved.index;
    const needsCarryover = remaining && Boolean(entry?.requeued || entry?.pending);
    const inFresh = available.get(old?.key);
    const inRevisit = revisit.get(old?.key);
    const mergedFresh = inFresh && inRevisit?.latestEncounter && !inFresh.latestEncounter
      ? { ...inFresh, latestEncounter: inRevisit.latestEncounter } : inFresh;
    const candidate = mergedFresh ?? (needsCarryover ? inRevisit : undefined);
    if (!candidate) {
      if (needsCarryover) interrupted.add(revisitCards === undefined ? 'unverifiable' : 'revoked');
      continue;
    }
    if (needsCarryover && entry) {
      if (!sameCardVersion(candidate, old)) {
        interrupted.add('mismatch');
        if (inFresh) {
          cards.push(stripTransientCardMeta(inFresh));
          available.delete(candidate.key);
        }
        continue;
      }
      if (entry.requeued) {
        const match = requeuedMatchesServer(candidate, old, entry, fresh.day, saved.reports);
        if (match !== 'match') {
          if (match === 'mismatch') interrupted.add('mismatch');
          continue;
        }
        const firstOpportunity = entry.firstOpportunity ?? old.opportunity;
        const samePrompt = questionSignature(candidate) === questionSignature(old);
        progress.set(candidate.key, samePrompt ? {
          ...entry,
          requeued: true,
          ...(firstOpportunity ? { firstOpportunity } : {}),
        } : {
          ...(entry.outcome ? { outcome: entry.outcome } : {}),
          hintUsed: entry.hintUsed,
          requeued: true,
          ...(entry.requestId ? { requestId: entry.requestId } : {}),
          ...(firstOpportunity ? { firstOpportunity } : {}),
        });
        cards.push(stripTransientCardMeta(candidate));
        available.delete(candidate.key);
        continue;
      }
      if (candidate.opportunity && old.opportunity && candidate.opportunity !== old.opportunity) {
        if (inFresh) {
          cards.push(stripTransientCardMeta(inFresh));
          available.delete(candidate.key);
        }
        continue;
      }
      if (questionSignature(candidate) !== questionSignature(old)) {
        interrupted.add('mismatch');
        if (inFresh) {
          cards.push(stripTransientCardMeta(inFresh));
          available.delete(candidate.key);
        }
        continue;
      }
      progress.set(candidate.key, entry);
      cards.push(stripTransientCardMeta(candidate));
      available.delete(candidate.key);
      continue;
    }
    if (!sameCardIdentity(candidate, old)) continue;
    const sameOpp = !candidate.opportunity || !old.opportunity || candidate.opportunity === old.opportunity;
    if (entry && sameOpp && questionSignature(candidate) === questionSignature(old)) {
      progress.set(candidate.key, entry);
    }
    if (at < saved.index) index++;
    cards.push(stripTransientCardMeta(candidate));
    available.delete(candidate.key);
  }
  const activeTail = cards.slice(index);
  const onlyConsolidationLeft = activeTail.length > 0 && activeTail.every(card => progress.get(card.key)?.requeued);
  if (!onlyConsolidationLeft && available.size) {
    const rest = [...available.values()].map(stripTransientCardMeta);
    const firstRequeued = cards.findIndex((card, pos) => pos >= index && progress.get(card.key)?.requeued);
    if (firstRequeued >= 0) cards.splice(firstRequeued, 0, ...rest);
    else cards.push(...rest);
  }
  const interruption = interruptionOf(interrupted);
  if (!progress.size && !interruption) {
    return fresh.done ? fresh : { ...fresh, cards: fresh.cards.map(stripTransientCardMeta) };
  }
  return {
    ...fresh,
    cards,
    index,
    done: index >= cards.length,
    progress,
    recentAttempts: saved.recentAttempts,
    ...(omitted.length && { compressionReceipt: reviewReceipt(omitted.map(card =>
      ({ prereqConceptId: card.conceptId!, label: card.head }))) }),
    ...(saved.reports ? { reports: saved.reports } : {}),
    ...(interruption ? { interruption } : {}),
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
