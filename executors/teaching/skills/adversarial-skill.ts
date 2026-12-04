import { cleanText, isRecord, whitelistedIds, type StructuredSkillSpec } from '@mangekyo/executor-agent-platform';
import {
  AuthoringError, mapTeachingErrorToAuthoringError, runBackgroundSkill,
  type AuthoringUsage, type BackgroundLlmProvider, type BackgroundLlmTransport,
} from '../authoring-shared.ts';

export type SpotTheFlawInput = {
  readonly questionId?: string; readonly title?: string; readonly prompt: string;
  readonly correctAnswer?: string | null; readonly correctSolution?: string | null;
  readonly conceptId?: string; readonly conceptTitle?: string; readonly errorStage?: string | null;
  readonly errorStageLabel?: string | null; readonly misconceptionSummary?: string | null;
  readonly learnerAnswer?: string | null; readonly sourceIds?: readonly string[];
};
export type MasteryBridgeAnchor = { readonly id: string; readonly kind?: 'concept' | 'question' | 'method' | 'note'; readonly title: string; readonly summary?: string | null; readonly mastery: number; readonly subject?: string | null };
export type MasteryBridgeInput = {
  readonly targetConceptId?: string; readonly targetConceptTitle: string;
  readonly targetConceptSummary?: string | null; readonly targetSubject?: string | null;
  readonly learnerStickingPoint?: string | null; readonly masteredAnchors: readonly MasteryBridgeAnchor[];
};
export type AdversarialActivityOptions = {
  readonly provider?: BackgroundLlmProvider | null; readonly requestId?: string;
  readonly maxTokens?: number; readonly timeoutMs?: number; readonly now?: () => Date;
  readonly transport?: BackgroundLlmTransport; readonly signal?: AbortSignal;
};
export type SpotTheFlawStep = { readonly stepNumber: number; readonly statement: string };
export type SpotTheFlawCheckpoint = { readonly flawedStepNumber: number; readonly divergencePoint: string; readonly hiddenTrapReason: string; readonly correctionDirection: string };
export type SpotTheFlawActivity = {
  readonly kind: 'spot_the_flaw'; readonly title: string; readonly prompt: string;
  readonly flawedSteps: readonly SpotTheFlawStep[]; readonly plausibleConclusion: string;
  readonly checkpoint: SpotTheFlawCheckpoint; readonly targetErrorStage?: string;
  readonly conceptId?: string; readonly questionId?: string; readonly sourceIds: readonly string[];
};
export type MasteryBridgeMapping = { readonly anchorElement: string; readonly targetElement: string; readonly whyItMaps: string };
export type MasteryBridgeAnalogy = {
  readonly kind: 'mastery_bridge'; readonly targetConceptTitle: string; readonly targetConceptId?: string;
  readonly anchorId: string; readonly anchorTitle: string; readonly headline: string;
  readonly bridgeExplanation: string; readonly structuralMappings: readonly MasteryBridgeMapping[];
  readonly analogyLimits: readonly string[]; readonly quickCheckPrompt: string; readonly sourceIds: readonly string[];
};
export type AdversarialUsage = AuthoringUsage;
export type SpotTheFlawResult = { readonly activity: SpotTheFlawActivity; readonly usage: AdversarialUsage };
export type MasteryBridgeResult = { readonly analogy: MasteryBridgeAnalogy; readonly usage: AdversarialUsage };

const spotPrompt = [
  '你是学习者的私人教研教练，负责构造「给伪解答挑隐藏漏洞」的高阶反向迁移活动：学习者要审阅一份看似严谨的伪解答，亲手揪出其中唯一一处隐藏漏洞。',
  '严格针对输入中学习者的 errorStage（错步阶段）与 misconceptionSummary（错因）构造漏洞：漏洞必须与该学习者真实错法结构同构，是「看起来合理、实际隐蔽分叉」的逻辑陷阱，而不是 random 笔误或明显胡说。',
  '硬约束：1. flawedSteps 写 2-8 步表面严谨、语气自然、步骤连贯的解题过程，按顺序编号，绝不在正文剧透漏洞；2. 全篇仅一处漏洞，plausibleConclusion 是看似合理却错误的结论；3. checkpoint.flawedStepNumber 精确指向含漏洞步，divergencePoint/hiddenTrapReason/correctionDirection 写给教研诊断；4. sourceIds 逐字复用输入；5. 仅输出 JSON。',
  '输出 Schema：{"title":string,"flawedSteps":[{"statement":string}],"plausibleConclusion":string,"checkpoint":{"flawedStepNumber":number,"divergencePoint":string,"hiddenTrapReason":string,"correctionDirection":string},"sourceIds":[string]}',
].join('\n');

const bridgePrompt = [
  '你是学习者的私人教研教练，负责「旧稳桥接新知」：用学习者已经彻底掌握的旧知识锚点，为正在卡住的新概念搭建个性化类比桥，实现正向迁移。',
  '硬约束：1. 只能从输入 masteredAnchors 中选择掌握度 >= 0.8 的锚点，逐字复用 anchorId；2. structuralMappings 至少 2 组真同构映射（anchorElement/targetElement/whyItMaps）；3. 至少 1 条 honest analogyLimits；4. bridgeExplanation 与 quickCheckPrompt 紧扣卡点；5. 仅输出 JSON。',
  '输出 Schema：{"anchorId":string,"headline":string,"bridgeExplanation":string,"structuralMappings":[{"anchorElement":string,"targetElement":string,"whyItMaps":string}],"analogyLimits":[string],"quickCheckPrompt":string}',
].join('\n');

const fail = (msg: string): never => { throw new AuthoringError('model_failed', msg); };

function sanitizeSpot(raw: Record<string, unknown>, input: SpotTheFlawInput, prompt: string): SpotTheFlawActivity {
  if (!Array.isArray(raw.flawedSteps)) fail('模型伪解答缺少 flawedSteps。');
  const flawedSteps: SpotTheFlawStep[] = [];
  for (const item of raw.flawedSteps as unknown[]) {
    const statement = isRecord(item) ? cleanText(item.statement, 2_000) : '';
    if (!statement) fail('模型伪解答包含空步骤或结构损坏的步骤。');
    flawedSteps.push({ stepNumber: flawedSteps.length + 1, statement });
  }
  if (flawedSteps.length < 2) fail('模型伪解答步骤不足两步。');
  if (flawedSteps.length > 8) fail('模型伪解答步骤超出 8 步上限。');
  const cp = raw.checkpoint;
  if (!isRecord(cp)) throw new AuthoringError('model_failed', '模型伪解答缺少 checkpoint 诊断。');
  const flawedStepNumber = cp.flawedStepNumber;
  if (!Number.isInteger(flawedStepNumber) || (flawedStepNumber as number) < 1 || (flawedStepNumber as number) > flawedSteps.length) {
    fail('模型检查点 flawedStepNumber 未指向伪解答中真实存在的步骤。');
  }
  const divergencePoint = cleanText(cp.divergencePoint, 1_000);
  const hiddenTrapReason = cleanText(cp.hiddenTrapReason, 1_000);
  const correctionDirection = cleanText(cp.correctionDirection, 1_000);
  const plausibleConclusion = cleanText(raw.plausibleConclusion, 2_000);
  const title = cleanText(raw.title, 240);
  if (!divergencePoint || !hiddenTrapReason || !correctionDirection || !plausibleConclusion || !title) fail('模型伪解答的关键诊断字段不完整。');
  return {
    kind: 'spot_the_flaw', title, prompt, flawedSteps, plausibleConclusion,
    checkpoint: { flawedStepNumber: flawedStepNumber as number, divergencePoint, hiddenTrapReason, correctionDirection },
    ...(input.errorStage?.trim() ? { targetErrorStage: input.errorStage.trim() } : {}),
    ...(input.conceptId?.trim() ? { conceptId: input.conceptId.trim() } : {}),
    ...(input.questionId?.trim() ? { questionId: input.questionId.trim() } : {}),
    sourceIds: whitelistedIds(raw.sourceIds, new Set(input.sourceIds ?? []), 16),
  };
}

function sanitizeBridge(raw: Record<string, unknown>, input: MasteryBridgeInput, targetTitle: string, qualified: readonly MasteryBridgeAnchor[]): MasteryBridgeAnalogy {
  const rawAnchorId = cleanText(raw.anchorId, 200);
  const anchor = rawAnchorId ? qualified.find(c => c.id.trim() === rawAnchorId) : qualified.length === 1 ? qualified[0] : undefined;
  if (!anchor) fail('模型 anchorId 不在已彻底掌握（掌握度 ≥ 0.8）的旧稳锚点白名单内。');
  if (!Array.isArray(raw.structuralMappings)) fail('模型桥接缺少 structuralMappings。');
  const structuralMappings: MasteryBridgeMapping[] = [];
  for (const item of raw.structuralMappings as unknown[]) {
    if (!isRecord(item)) continue;
    const anchorElement = cleanText(item.anchorElement, 400), targetElement = cleanText(item.targetElement, 400), whyItMaps = cleanText(item.whyItMaps, 600);
    if (anchorElement && targetElement && whyItMaps) structuralMappings.push({ anchorElement, targetElement, whyItMaps });
    if (structuralMappings.length >= 6) break;
  }
  if (structuralMappings.length < 2) fail('模型桥接的有效结构映射不足两组。');
  const analogyLimits = Array.isArray(raw.analogyLimits) ? [...new Set(raw.analogyLimits.map(l => cleanText(l, 400)).filter(Boolean))].slice(0, 6) : [];
  if (!analogyLimits.length) fail('模型桥接缺少类比边界 analogyLimits。');
  const headline = cleanText(raw.headline, 240), bridgeExplanation = cleanText(raw.bridgeExplanation, 4_000), quickCheckPrompt = cleanText(raw.quickCheckPrompt, 600);
  if (!headline || !bridgeExplanation || !quickCheckPrompt) fail('模型桥接的 headline、bridgeExplanation 或 quickCheckPrompt 不完整。');
  return {
    kind: 'mastery_bridge', targetConceptTitle: targetTitle, ...(input.targetConceptId?.trim() ? { targetConceptId: input.targetConceptId.trim() } : {}),
    anchorId: anchor!.id, anchorTitle: anchor!.title.trim(), headline, bridgeExplanation, structuralMappings, analogyLimits, quickCheckPrompt, sourceIds: [anchor!.id],
  };
}

export const SpotTheFlawSkill: StructuredSkillSpec<{ readonly input: SpotTheFlawInput; readonly prompt: string }, SpotTheFlawActivity> = {
  id: 'spot-the-flaw', mode: 'background', autoRepairRounds: 0,
  buildPrompt: ({ input }) => [{ role: 'system', content: spotPrompt }, { role: 'user', content: `请为以下题目与学习者错因构造「给伪解答挑隐藏漏洞」活动。上下文：\n${JSON.stringify(input)}` }],
  parse: (extracted, _raw, { input, prompt }) => sanitizeSpot(extracted, input, prompt),
};

export const MasteryBridgeSkill: StructuredSkillSpec<{ readonly input: MasteryBridgeInput; readonly targetTitle: string; readonly qualified: readonly MasteryBridgeAnchor[] }, MasteryBridgeAnalogy> = {
  id: 'mastery-bridge', mode: 'background', autoRepairRounds: 0,
  buildPrompt: ({ input, targetTitle, qualified }) => [{ role: 'system', content: bridgePrompt }, { role: 'user', content: `请为学习目标概念「${targetTitle}」从已彻底掌握的旧稳锚点中选择其一搭建个性化类比桥。上下文：\n${JSON.stringify({ ...input, masteredAnchors: qualified })}` }],
  parse: (extracted, _raw, { input, targetTitle, qualified }) => sanitizeBridge(extracted, input, targetTitle, qualified),
};

export async function generateSpotTheFlawActivity(input: SpotTheFlawInput, options: AdversarialActivityOptions = {}): Promise<SpotTheFlawResult> {
  const prompt = input.prompt?.trim();
  if (!prompt) throw new AuthoringError('invalid_input', '挑隐藏漏洞活动需要非空原题题干。');
  try {
    const { output, usage } = await runBackgroundSkill(SpotTheFlawSkill, { input, prompt }, options);
    return { activity: output, usage };
  } catch (error) {
    throw mapTeachingErrorToAuthoringError(error);
  }
}

export async function generateMasteryBridgeAnalogy(input: MasteryBridgeInput, options: AdversarialActivityOptions = {}): Promise<MasteryBridgeResult> {
  const targetTitle = input.targetConceptTitle?.trim();
  if (!targetTitle) throw new AuthoringError('invalid_input', '旧稳桥接类比需要非空目标概念标题。');
  const qualified = (Array.isArray(input.masteredAnchors) ? input.masteredAnchors : []).filter(a => Number.isFinite(a.mastery) && a.mastery >= 0.8 && !!a.id?.trim() && !!a.title?.trim());
  if (!qualified.length) throw new AuthoringError('invalid_input', '缺少已彻底掌握（掌握度 ≥ 0.8）的旧稳锚点，无法生成个性化桥接类比。');
  try {
    const { output, usage } = await runBackgroundSkill(MasteryBridgeSkill, { input, targetTitle, qualified }, options);
    return { analogy: output, usage };
  } catch (error) {
    throw mapTeachingErrorToAuthoringError(error);
  }
}
