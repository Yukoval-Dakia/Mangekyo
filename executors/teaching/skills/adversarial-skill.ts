import { teachingSkillSections } from '../skill-content.ts';
import { cleanText, isRecord, stringList, whitelistedIds, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import { AuthoringError, runAuthoringSkill, type AuthoringUsage, type BackgroundSkillOptions } from '../authoring-shared.ts';

export type SpotTheFlawInput = {
  readonly questionId?: string;
  readonly title?: string;
  readonly prompt: string;
  readonly correctAnswer?: string | null;
  readonly correctSolution?: string | null;
  readonly conceptId?: string;
  readonly conceptTitle?: string;
  readonly errorStage?: string | null;
  readonly errorStageLabel?: string | null;
  readonly misconceptionSummary?: string | null;
  readonly learnerAnswer?: string | null;
  readonly sourceIds?: readonly string[];
};
export type MasteryBridgeAnchor = {
  readonly id: string;
  readonly kind?: 'concept' | 'question' | 'method' | 'note';
  readonly title: string;
  readonly summary?: string | null;
  readonly mastery: number;
  readonly subject?: string | null;
};
export type MasteryBridgeInput = {
  readonly targetConceptId?: string;
  readonly targetConceptTitle: string;
  readonly targetConceptSummary?: string | null;
  readonly targetSubject?: string | null;
  readonly learnerStickingPoint?: string | null;
  readonly masteredAnchors: readonly MasteryBridgeAnchor[];
};
export type AdversarialActivityOptions = BackgroundSkillOptions;
export type SpotTheFlawStep = { readonly stepNumber: number; readonly statement: string };
export type SpotTheFlawCheckpoint = {
  readonly flawedStepNumber: number;
  readonly divergencePoint: string;
  readonly hiddenTrapReason: string;
  readonly correctionDirection: string;
};
export type SpotTheFlawActivity = {
  readonly kind: 'spot_the_flaw';
  readonly title: string;
  readonly prompt: string;
  readonly flawedSteps: readonly SpotTheFlawStep[];
  readonly plausibleConclusion: string;
  readonly checkpoint: SpotTheFlawCheckpoint;
  readonly targetErrorStage?: string;
  readonly conceptId?: string;
  readonly questionId?: string;
  readonly sourceIds: readonly string[];
};
export type MasteryBridgeMapping = { readonly anchorElement: string; readonly targetElement: string; readonly whyItMaps: string };
export type MasteryBridgeAnalogy = {
  readonly kind: 'mastery_bridge';
  readonly targetConceptTitle: string;
  readonly targetConceptId?: string;
  readonly anchorId: string;
  readonly anchorTitle: string;
  readonly headline: string;
  readonly bridgeExplanation: string;
  readonly structuralMappings: readonly MasteryBridgeMapping[];
  readonly analogyLimits: readonly string[];
  readonly quickCheckPrompt: string;
  readonly sourceIds: readonly string[];
};
export type AdversarialUsage = AuthoringUsage;
export type SpotTheFlawResult = { readonly activity: SpotTheFlawActivity; readonly usage: AdversarialUsage };
export type MasteryBridgeResult = { readonly analogy: MasteryBridgeAnalogy; readonly usage: AdversarialUsage };

const skillText = teachingSkillSections('adversarial-skill');
const spotPrompt =
  skillText('spot-the-flaw');
const bridgePrompt =
  skillText('mastery-bridge');
const fail = (msg: string) => new AuthoringError('model_failed', msg);

function sanitizeSpot(raw: Record<string, unknown>, input: SpotTheFlawInput, prompt: string): SpotTheFlawActivity {
  if (!Array.isArray(raw.flawedSteps)) throw fail('模型伪解答缺少 flawedSteps。');
  const flawedSteps = (raw.flawedSteps as unknown[]).map((item, i) => {
    const statement = isRecord(item) ? cleanText(item.statement, 2_000) : '';
    if (!statement) throw fail('模型伪解答包含空步骤或结构损坏的步骤。');
    return { stepNumber: i + 1, statement };
  });
  if (flawedSteps.length < 2) throw fail('模型伪解答步骤不足两步。');
  if (flawedSteps.length > 8) throw fail('模型伪解答步骤超出 8 步上限。');
  const cp = raw.checkpoint;
  if (!isRecord(cp)) throw fail('模型伪解答缺少 checkpoint 诊断。');
  const flawedStepNumber = cp.flawedStepNumber;
  if (!Number.isInteger(flawedStepNumber) || (flawedStepNumber as number) < 1 || (flawedStepNumber as number) > flawedSteps.length) {
    throw fail('模型检查点 flawedStepNumber 未指向伪解答中真实存在的步骤。');
  }
  const divergencePoint = cleanText(cp.divergencePoint, 1_000),
    hiddenTrapReason = cleanText(cp.hiddenTrapReason, 1_000);
  const correctionDirection = cleanText(cp.correctionDirection, 1_000),
    plausibleConclusion = cleanText(raw.plausibleConclusion, 2_000),
    title = cleanText(raw.title, 240);
  if (!divergencePoint || !hiddenTrapReason || !correctionDirection || !plausibleConclusion || !title)
    throw fail('模型伪解答的关键诊断字段不完整。');
  return {
    kind: 'spot_the_flaw',
    title,
    prompt,
    flawedSteps,
    plausibleConclusion,
    checkpoint: { flawedStepNumber: flawedStepNumber as number, divergencePoint, hiddenTrapReason, correctionDirection },
    ...(input.errorStage?.trim() ? { targetErrorStage: input.errorStage.trim() } : {}),
    ...(input.conceptId?.trim() ? { conceptId: input.conceptId.trim() } : {}),
    ...(input.questionId?.trim() ? { questionId: input.questionId.trim() } : {}),
    sourceIds: whitelistedIds(raw.sourceIds, new Set(input.sourceIds ?? []), 16),
  };
}

function sanitizeBridge(
  raw: Record<string, unknown>,
  input: MasteryBridgeInput,
  targetTitle: string,
  qualified: readonly MasteryBridgeAnchor[],
): MasteryBridgeAnalogy {
  const rawAnchorId = cleanText(raw.anchorId, 200);
  const anchor = rawAnchorId ? qualified.find(c => c.id.trim() === rawAnchorId) : qualified.length === 1 ? qualified[0] : undefined;
  if (!anchor) throw fail('模型 anchorId 不在已彻底掌握（掌握度 ≥ 0.8）的旧稳锚点白名单内。');
  if (!Array.isArray(raw.structuralMappings)) throw fail('模型桥接缺少 structuralMappings。');
  const structuralMappings: MasteryBridgeMapping[] = [];
  for (const item of raw.structuralMappings as unknown[]) {
    if (!isRecord(item) || structuralMappings.length >= 6) continue;
    const anchorElement = cleanText(item.anchorElement, 400),
      targetElement = cleanText(item.targetElement, 400),
      whyItMaps = cleanText(item.whyItMaps, 600);
    if (anchorElement && targetElement && whyItMaps) structuralMappings.push({ anchorElement, targetElement, whyItMaps });
  }
  if (structuralMappings.length < 2) throw fail('模型桥接的有效结构映射不足两组。');
  const analogyLimits = [...new Set(stringList(raw.analogyLimits, 6, 400))];
  if (!analogyLimits.length) throw fail('模型桥接缺少类比边界 analogyLimits。');
  const headline = cleanText(raw.headline, 240),
    bridgeExplanation = cleanText(raw.bridgeExplanation, 4_000),
    quickCheckPrompt = cleanText(raw.quickCheckPrompt, 600);
  if (!headline || !bridgeExplanation || !quickCheckPrompt)
    throw fail('模型桥接的 headline、bridgeExplanation 或 quickCheckPrompt 不完整。');
  return {
    kind: 'mastery_bridge',
    targetConceptTitle: targetTitle,
    ...(input.targetConceptId?.trim() ? { targetConceptId: input.targetConceptId.trim() } : {}),
    anchorId: anchor.id,
    anchorTitle: anchor.title.trim(),
    headline,
    bridgeExplanation,
    structuralMappings,
    analogyLimits,
    quickCheckPrompt,
    sourceIds: [anchor.id],
  };
}

export const SpotTheFlawSkill: StructuredSkillSpec<{ readonly input: SpotTheFlawInput; readonly prompt: string }, SpotTheFlawActivity> = {
  id: 'spot-the-flaw',
  mode: 'background',
  autoRepairRounds: 0,
  buildPrompt: ({ input }) => [
    { role: 'system', content: spotPrompt },
    { role: 'user', content: `请为以下题目与学习者错因构造「给伪解答挑隐藏漏洞」活动。上下文：\n${JSON.stringify(input)}` },
  ],
  parse: (extracted, _raw, { input, prompt }) => sanitizeSpot(extracted, input, prompt),
};

export const MasteryBridgeSkill: StructuredSkillSpec<
  { readonly input: MasteryBridgeInput; readonly targetTitle: string; readonly qualified: readonly MasteryBridgeAnchor[] },
  MasteryBridgeAnalogy
> = {
  id: 'mastery-bridge',
  mode: 'background',
  autoRepairRounds: 0,
  buildPrompt: ({ input, targetTitle, qualified }) => [
    { role: 'system', content: bridgePrompt },
    {
      role: 'user',
      content: `请为学习目标概念「${targetTitle}」从已彻底掌握的旧稳锚点中选择其一搭建个性化类比桥。上下文：\n${JSON.stringify({ ...input, masteredAnchors: qualified })}`,
    },
  ],
  parse: (extracted, _raw, { input, targetTitle, qualified }) => sanitizeBridge(extracted, input, targetTitle, qualified),
};

export async function generateSpotTheFlawActivity(
  input: SpotTheFlawInput,
  options: AdversarialActivityOptions = {},
): Promise<SpotTheFlawResult> {
  const prompt = input.prompt?.trim();
  if (!prompt) throw new AuthoringError('invalid_input', '挑隐藏漏洞活动需要非空原题题干。');
  const { output: activity, usage } = await runAuthoringSkill(SpotTheFlawSkill, { input, prompt }, options);
  return { activity, usage };
}

export async function generateMasteryBridgeAnalogy(
  input: MasteryBridgeInput,
  options: AdversarialActivityOptions = {},
): Promise<MasteryBridgeResult> {
  const targetTitle = input.targetConceptTitle?.trim();
  if (!targetTitle) throw new AuthoringError('invalid_input', '旧稳桥接类比需要非空目标概念标题。');
  const qualified = (Array.isArray(input.masteredAnchors) ? input.masteredAnchors : []).filter(
    a => Number.isFinite(a.mastery) && a.mastery >= 0.8 && !!a.id?.trim() && !!a.title?.trim(),
  );
  if (!qualified.length) throw new AuthoringError('invalid_input', '缺少已彻底掌握（掌握度 ≥ 0.8）的旧稳锚点，无法生成个性化桥接类比。');
  const { output: analogy, usage } = await runAuthoringSkill(MasteryBridgeSkill, { input, targetTitle, qualified }, options);
  return { analogy, usage };
}
