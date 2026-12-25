import { teachingSkillSections } from '../skill-content.ts';
import { clipText } from '../authoring-shared.ts';

export type LateralIntuitionChannel = 'extreme_case' | 'geometric_picture' | 'life_analogy';
export type LateralIntuitionAnchorRef = { readonly domain: string; readonly metaphor: string };
export type LateralIntuitionPromptInput = {
  readonly channel: LateralIntuitionChannel; readonly questionPrompt?: string;
  readonly conceptTitle?: string; readonly intuitionAnchors?: readonly LateralIntuitionAnchorRef[]; readonly allowGenUi?: boolean;
};
export type MasterFirst30sCard = {
  readonly problemEye: string; readonly candidateOpenings: readonly string[];
  readonly temptingDeadEnd: { readonly trap: string; readonly retreatSignal: string };
} | { readonly source: 'explanation'; readonly prompt: string; readonly explanation: string };

export const LATERAL_CHANNEL_LABELS: Readonly<Record<LateralIntuitionChannel, string>> = Object.freeze({
  extreme_case: '极限特例', geometric_picture: '几何画面', life_analogy: '生活类比',
});
const craftText = teachingSkillSections('master-teacher-craft', 'prompt-protocol');
const CHANNEL_DIRECTIVES: Record<LateralIntuitionChannel, string> = {
  extreme_case: craftText('extreme_case'),
  geometric_picture: craftText('geometric_picture'),
  life_analogy: craftText('life_analogy'),
};

export function composeLateralIntuitionPrompt(input: LateralIntuitionPromptInput): string {
  const anchors = (input.intuitionAnchors ?? []).slice(0, 3);
  return [
    `【横向换频道直觉翻译 · ${LATERAL_CHANNEL_LABELS[input.channel]}（严格零剧透）】`,
    `频道要求：${CHANNEL_DIRECTIVES[input.channel]}`,
    ...(input.conceptTitle ? [`相关概念：${clipText(input.conceptTitle, 60)}`] : []),
    ...(input.questionPrompt ? [`当前卡点背景（只用于对齐结构，绝不直接求解）：${clipText(input.questionPrompt, 240)}`] : []),
    ...(input.channel === 'life_analogy' && anchors.length
      ? [`学习者自然流露过的熟悉直觉锚点（可直接借用，零问卷）：${anchors.map(a => `${clipText(a.domain, 24)}（${clipText(a.metaphor, 42)}）`).join('；')}`] : []),
    ...(input.allowGenUi !== false
      ? [craftText('visual-aid')] : []),
    craftText('spoiler-header'),
    craftText('withhold-solution'),
    craftText('withhold-hint'),
    craftText('natural-anchors'),
  ].join('\n');
}

export function composeMasterFirst30sPrompt(input: { readonly prompt: string; readonly cleanSolution?: string }): string {
  return [
    craftText('first-30s-header'),
    `题面：${clipText(input.prompt, 400)}`,
    ...(input.cleanSolution ? [`洁净解法参考：${clipText(input.cleanSolution, 400)}`] : []),
    craftText('first-30s-protocol'),
    craftText('problem-eye'),
    craftText('candidate-openings'),
    craftText('tempting-dead-end'),
  ].join('\n');
}

export function buildFallbackMasterFirst30s(input: {
  readonly prompt?: string; readonly rubric?: string; readonly explanation?: string | null;
}): MasterFirst30sCard | undefined {
  const prompt = input.prompt?.trim();
  const explanation = input.explanation?.trim();
  // Only an authored card can identify a trap. Keep the two original texts intact for comparison.
  return prompt && explanation ? { source: 'explanation', prompt, explanation } : undefined;
}
