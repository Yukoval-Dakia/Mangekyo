import { teachingSkillSections } from '../skill-content.ts';
import { isRecord } from '@mangekyo/kernel';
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
};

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

export function parseMasterFirst30s(raw: unknown): MasterFirst30sCard | undefined {
  if (!isRecord(raw)) return undefined;
  const problemEye = clipText(raw.problemEye ?? raw.problem_eye ?? raw.eye, 160);
  const rawOpenings = raw.candidateOpenings ?? raw.candidate_openings ?? raw.openings;
  const candidateOpenings = Array.isArray(rawOpenings)
    ? rawOpenings.map(item => clipText(item, 140)).filter(Boolean).slice(0, 3)
    : typeof rawOpenings === 'string' && clipText(rawOpenings, 140) ? [clipText(rawOpenings, 140)] : [];
  const rawDead = raw.temptingDeadEnd ?? raw.tempting_dead_end ?? raw.deadEnd;
  const trap = typeof rawDead === 'string' ? clipText(rawDead, 160)
    : isRecord(rawDead) ? clipText(rawDead.trap ?? rawDead.path ?? rawDead.summary, 160) : '';
  const retreatSignal = typeof rawDead === 'string'
    ? clipText(raw.retreatSignal ?? raw.retreat_signal ?? '列式两步后仍消不掉关键未知量时立刻停手换路', 140)
    : isRecord(rawDead) ? clipText(rawDead.retreatSignal ?? rawDead.retreat_signal ?? rawDead.signal, 160) : '';
  if (!problemEye || !candidateOpenings.length || !trap) return undefined;
  return { problemEye, candidateOpenings, temptingDeadEnd: { trap, retreatSignal: retreatSignal || '推演两步发现表达式越来越臃肿且未用到关键条件时立刻撤退。' } };
}

export function buildFallbackMasterFirst30s(input: { readonly prompt?: string; readonly rubric?: string; readonly explanation?: string | null }): MasterFirst30sCard | undefined {
  const source = clipText(input.explanation ?? input.rubric ?? '', 360);
  if (!source && !clipText(input.prompt ?? '', 240)) return undefined;
  const sentences = source.split(/[。！？；\n]+/).map(s => s.trim()).filter(s => s.length >= 4);
  return {
    problemEye: sentences[0] ? `先盯住核心结构与隐含约束：${clipText(sentences[0], 90)}` : '先盯住题干里给出的不变量、边界条件和目标量之间的直接联系。',
    candidateOpenings: [
      sentences[1] ? `顺着核心条件直连目标：${clipText(sentences[1], 88)}` : '先翻译已知条件与目标量之间的守恒/等价关系，再决定是否设元。',
      '先用极端情形或特值快速验证方向，再动笔展开正式推导。',
    ],
    temptingDeadEnd: {
      trap: '没看清关键约束就直接暴力硬算或套用表面相似的旧模板。',
      retreatSignal: '展开两步后未知量越设越多、却始终没用上题干里的核心条件，立即停手回看题眼。',
    },
  };
}
