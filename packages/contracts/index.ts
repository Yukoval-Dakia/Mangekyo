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
