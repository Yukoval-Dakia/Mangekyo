export type * from './primitives.ts';
export * from './tool-error.ts';
export type * from './pipeline.ts';
export type * from './wire.ts';
export * from './presentation.ts';
export * from './learner-context.ts';
export type * from './faculty-flywheel.ts';
export * from './answer-control.ts';
export * from './skill-spec.ts';
export * from './agent-harness.ts';
export * from './source-ref.ts';
export * from './recall.ts';

// Web counts local edits for silence, while the host sees only submitted revisions.
export const DIALOGUE_PACING = {
  revisionBurst: 3,
  maxDraftRevisions: 10_000,
  pauseStartMs: 2_500,
  pauseEndMs: 90_000,
  stuckRounds: 2,
} as const;

export type DialogueWritingSignals = {
  readonly isScratching: boolean;
  readonly draftRevisionCount: number;
  readonly thinkingPauseMs: number;
};

export function isDialogueWritingActive(signals: Partial<DialogueWritingSignals>): boolean {
  const pause = signals.thinkingPauseMs ?? 0;
  return signals.isScratching === true || (signals.draftRevisionCount ?? 0) >= DIALOGUE_PACING.revisionBurst ||
    (pause >= DIALOGUE_PACING.pauseStartMs && pause < DIALOGUE_PACING.pauseEndMs);
}

// 旧考试范围可能以学科 key 入库。只转换完整学科名，保留自定义考点的原文和大小写。
const examDisciplines = new Map([
  ['physics', '物理'], ['chemistry', '化学'], ['biology', '生物'], ['math', '数学'], ['mathematics', '数学'],
  ['chinese', '语文'], ['english', '英语'], ['history', '历史'], ['geography', '地理'], ['politics', '政治'],
]);

export function examScopeTitle(value: string): string {
  const topic = value.trim();
  return examDisciplines.get(topic.toLowerCase()) ?? topic;
}

export function examScopeLabel(scope: { scopeId: string; label?: string }, entryLabel?: string): string {
  const label = scope.label?.trim();
  const id = scope.scopeId.trim();
  return examScopeTitle(label && label !== id ? label : entryLabel?.trim() || id);
}

// 全仓唯一字符比例 token 估算口径：非 ASCII 码点 1.5 token、ASCII 0.4 token（整数十分位）。

export function estimateTokenTenths(text: string): number {
  let tenths = 0;
  for (const char of text) tenths += (char.codePointAt(0) ?? 0) > 0x7f ? 15 : 4;
  return tenths;
}

export function estimateTokenCount(text: string): number {
  return Math.ceil(estimateTokenTenths(text) / 10);
}

// 背诵前后端唯一可核卡型判定：只读显式 card.kind / deckKind / recall 模式，不凭字面长度、问号或公式文本猜问答模式。
export const MEMORIZE_CARD_KINDS = ['vocab', 'formula', 'concept_pair', 'fact'] as const;
export type MemorizeCardKind = (typeof MEMORIZE_CARD_KINDS)[number];
export const MEMORIZE_DECK_KINDS = ['vocab', 'qa', 'mixed'] as const;
export type MemorizeDeckKind = (typeof MEMORIZE_DECK_KINDS)[number];

export type MemorizeCardKindInput = {
  readonly kind?: MemorizeCardKind | string;
  readonly deckKind?: MemorizeDeckKind | string;
  readonly mode?: string;
  readonly origin?: string;
};

export function parseMemorizeCardKind(value: unknown): MemorizeCardKind | undefined {
  return typeof value === 'string' && (MEMORIZE_CARD_KINDS as readonly string[]).includes(value)
    ? (value as MemorizeCardKind)
    : undefined;
}

export function parseMemorizeDeckKind(value: unknown): MemorizeDeckKind | undefined {
  return typeof value === 'string' && (MEMORIZE_DECK_KINDS as readonly string[]).includes(value)
    ? (value as MemorizeDeckKind)
    : undefined;
}

export function resolveMemorizeCardKind(
  card: MemorizeCardKindInput,
  deckKind?: MemorizeDeckKind,
): MemorizeCardKind {
  const explicit = parseMemorizeCardKind(card.kind);
  if (explicit) return explicit;
  const resolvedDeck = parseMemorizeDeckKind(card.deckKind) ?? parseMemorizeDeckKind(deckKind);
  if (resolvedDeck === 'qa' || card.mode === 'recall') return 'fact';
  return 'vocab';
}

export function isQaMemorizeCard(card: MemorizeCardKindInput, deckKind?: MemorizeDeckKind): boolean {
  if (card.mode === 'recall') return true;
  const kind = resolveMemorizeCardKind(card, deckKind);
  const resolvedDeck = parseMemorizeDeckKind(card.deckKind) ?? parseMemorizeDeckKind(deckKind);
  if (kind === 'formula' || kind === 'fact') {
    return card.origin !== 'personal' || resolvedDeck === 'qa';
  }
  return false;
}

export function classifyMemorizeDeck(
  entries: readonly MemorizeCardKindInput[],
  declaredDeckKind?: MemorizeDeckKind,
): MemorizeDeckKind {
  const declared = parseMemorizeDeckKind(declaredDeckKind);
  if (declared) return declared;
  if (!entries.length) return 'vocab';
  let qaCount = 0;
  let vocabCount = 0;
  for (const entry of entries) {
    const kind = parseMemorizeCardKind(entry.kind);
    const entryDeck = parseMemorizeDeckKind(entry.deckKind);
    if (kind === 'formula' || kind === 'fact' || entryDeck === 'qa') qaCount += 1;
    else if (kind === 'vocab' || kind === 'concept_pair' || entryDeck === 'vocab') vocabCount += 1;
  }
  if (qaCount > 0 && vocabCount === 0 && qaCount === entries.length) return 'qa';
  if (qaCount > 0) return 'mixed';
  return 'vocab';
}
