import { answerControlView, type EffectRequest, type FactId, type GatherContext, type GatherInput, type Json, type Outcome, type Revision } from '@mangekyo/kernel';
import { validateArtifact } from '@mangekyo/presentation-runtime';
import {
  assetType, checkQuestionTeachingSources, freezeQuestionAssessment, parseAsset, publicQuestionBlocks, questionAsset, questionPrompt,
  type AssetReadContext, type Block, type QuestionAsset,
} from './views/asset-contract.ts';
import type { AnswerSlot } from './views/assessment.ts';
import { compact, hasPurpose, pageId, record, revision } from './views/parse.ts';
import { publicAnswerControls } from './views/question-controls.ts';
import {
  jsonObject, readQuestionVerificationEffect, sameEffectInput, verificationSteps,
  type QuestionEffectReceipt, type SealedQuestionEffects,
} from './views/question-effects.ts';
import { projectPublicCaptureMaterial, publicQuestionImage, readPublicSource } from './views/question-public-capture.ts';
import {
  evaluateQuestionVerification, questionVerificationMethodVersion, questionVerificationReview,
  type QuestionVerification, type QuestionVerificationBasis, type VerificationReceipt,
} from './views/question-state.ts';
import { structuredBlocks, type StructuredBlock, type StructuredImageBlock, type StructuredInteractionBlock } from './views/question-structure.ts';
import { projectTopologyDiagram, questionTopologyInputs } from './views/question-topology.ts';

export { openQuestionForRelease, questionVerificationKey, questionVerificationMethodVersion, questionVerificationType } from './views/question-state.ts';
export type { QuestionVerification, QuestionVerificationBasis } from './views/question-state.ts';
export { questionVerificationEffectResult } from './views/question-effects.ts';
export type { QuestionEffectReceipt as QuestionVerificationEffectReceipt } from './views/question-effects.ts';

type QuestionVerificationPlanData = QuestionVerificationBasis & { readonly blockedReason?: string };
type QuestionVerificationKey = { readonly id: FactId; readonly rev: Revision; readonly recheck?: number };

export async function gather(
  ctx: GatherContext, { id, rev, recheck = 0 }: QuestionVerificationKey,
): Promise<GatherInput<QuestionVerificationPlanData>> {
  const question = await ctx.read.fact(id, { mode: 'following' });
  if (question.type !== assetType || question.ref.rev !== rev) throw new Error('只核验当前题版。');
  const asset = questionAsset(question.value);
  if (!hasPurpose(question.purpose, 'teaching')) throw new Error('题目未授权教学用途。');
  await checkQuestionTeachingSources(ctx.read, asset);
  if (!Number.isSafeInteger(recheck) || recheck < 0) throw new Error('复验代次无效。');
  const data = { id, rev, accessEpoch: question.accessEpoch, recheck, methodVersion: questionVerificationMethodVersion };
  const blocked = (reason: string): GatherInput<QuestionVerificationPlanData> => ({ kind: 'input', data: { ...data, blockedReason: reason }, effects: [] });
  if (!asset.response_schema || !asset.assessment_contract) return blocked('题目缺少完整作答与评分契约。');
  const contract = freezeQuestionAssessment(asset, { id, rev });
  const slots = contract.items[0]!.slots;
  const projection = await projectQuestionPrompt(ctx.read, asset, slots);
  if (projection.kind === 'blocked') return blocked(projection.reason);
  const publicInput = { ...projection.content, response_schema: slots, ref: { id, rev }, verification: data };
  const effects: EffectRequest[] = verificationSteps.map(step => ({
    ...step, input: step.stepKey === 'contract' ? { ...publicInput, contract } : publicInput,
  }));
  return { kind: 'input', data, effects };
}

export async function projectQuestionBlocks(
  read: AssetReadContext['read'], asset: QuestionAsset, slots?: readonly AnswerSlot[],
  question?: StructuredImageBlock['question'], preview = false,
) {
  const checked = new Map<string, StructuredImageBlock | StructuredInteractionBlock>();
  const controls = [];
  for (const { id, body } of publicQuestionBlocks(asset)) {
    if (body.kind === 'reference' && body.role === 'question') return { kind: 'blocked', reason: '题目含未能安全投影的嵌套题。' } as const;
    if (body.kind === 'image') {
      if (!await publicQuestionImage(read, asset, body.source)) return { kind: 'blocked', reason: '图像缺少已授权的公开题面区域。' } as const;
      checked.set(id, { kind: 'image', id, alt: body.alt, ...compact({ question: question ? { id: question.id, rev: question.rev } : undefined }) });
    }
    if (body.kind !== 'interaction') continue;
    const diagram = body.view.kind === 'diagram_overlay';
    const projection = slots && (diagram
      ? projectTopologyDiagram(body.view, questionTopologyInputs(asset.assessment_contract, slots))
      : publicAnswerControls(body.view, questionPrompt(asset), slots));
    if (!projection || controls.length || (!diagram && !validateArtifact(answerControlView(projection)).ok)) {
      return { kind: 'blocked', reason: '交互块无法投影为明确的公开作答选项。' } as const;
    }
    controls.push(projection);
    if (preview) checked.set(id, { kind: 'interaction', id, view: projection });
  }
  return { kind: 'ready', blocks: structuredBlocks(asset, checked), controls } as const;
}

export async function projectQuestionPrompt(
  read: AssetReadContext['read'], asset: QuestionAsset, slots?: readonly AnswerSlot[], question?: StructuredImageBlock['question'],
) {
  const projected = await projectQuestionBlocks(read, asset, slots, question);
  if (projected.kind === 'blocked') return projected;
  const sharedMaterials = [];
  for (const block of publicQuestionBlocks(asset)) {
    if (block.body.kind !== 'sharedMaterial') continue;
    const material = await projectSharedMaterial(read, asset, block);
    if (!material) return { kind: 'blocked', reason: '题目有未能安全投影的必需共享材料。' } as const;
    sharedMaterials.push(material);
  }
  const { blocks, controls } = projected;
  return { kind: 'ready', content: { prompt: questionPrompt(asset), sharedMaterials, controls, ...compact({ blocks: blocks.length ? blocks : undefined }) } } as const;
}

async function projectSharedMaterial(read: AssetReadContext['read'], question: QuestionAsset, block: Block) {
  if (block.body.kind !== 'sharedMaterial') return undefined;
  const { source: { fact: ref, type, anchor } } = block.body;
  if (anchor.kind === 'path') return undefined;
  const fact = await readPublicSource(read, question, block.body.source);
  if (!fact) return undefined;
  let blocks: readonly StructuredBlock[] = [];
  let pieces;
  if (fact.type === 'capture.source') pieces = projectPublicCaptureMaterial(fact.value, anchor);
  else if (fact.type === assetType) {
    const material = parseAsset(fact.value);
    if (material.kind !== 'question' || (anchor.kind === 'block' && anchor.blockId !== material.promptBlockId) ||
        publicQuestionBlocks(material).some(({ body }) => body.kind === 'sharedMaterial')) return undefined;
    await checkQuestionTeachingSources(read, material);
    const projected = await projectQuestionBlocks(read, material, undefined, ref);
    if (projected.kind === 'blocked') return undefined;
    blocks = projected.blocks;
    pieces = [{ blockId: material.promptBlockId, text: questionPrompt(material) }];
  }
  if (!pieces) return undefined;
  return { blockId: block.id, source: { id: ref.id, rev: ref.rev, type, accessEpoch: fact.accessEpoch }, pieces, ...compact({ blocks: blocks.length ? blocks : undefined }) };
}

function readBasis(input: Json): QuestionVerificationBasis {
  const value = record(input);
  const { accessEpoch, recheck, methodVersion } = value;
  if (typeof accessEpoch !== 'string' || typeof recheck !== 'number' ||
      !Number.isSafeInteger(recheck) || recheck < 0 || typeof methodVersion !== 'string') {
    throw new Error('封存计划的题版或复验依据无效。');
  }
  return { id: pageId(value.id), rev: revision(value.rev), accessEpoch, recheck, methodVersion };
}

/** Match ledger receipts to the exact sealed requests before applying the consensus rules. */
export function settle(sealed: SealedQuestionEffects, receipts: readonly QuestionEffectReceipt[]): Outcome<QuestionVerification> {
  const basis = readBasis(sealed.plan.data);
  const review = (reason: string) => ({ kind: 'value' as const, value: questionVerificationReview(basis, reason) });
  if (basis.methodVersion !== questionVerificationMethodVersion || sealed.plan.effects.length !== verificationSteps.length) {
    const reason = jsonObject(sealed.plan.data) ? sealed.plan.data.blockedReason : undefined;
    return review(typeof reason === 'string' ? reason : '封存计划缺少当前方法的完整验题请求。');
  }
  if (receipts.length !== verificationSteps.length) return review('验题效果回执缺失或重复。');
  const checks: VerificationReceipt[] = [];
  for (const step of verificationSteps) {
    const request = sealed.plan.effects.find(effect => effect.stepKey === step.stepKey);
    if (!request || request.label !== step.label || !jsonObject(request.input) ||
        !request.input.verification || !sameEffectInput(request.input.verification, basis)) {
      return review('封存请求与题版或复验代次不一致。');
    }
    const checked = readQuestionVerificationEffect(sealed.id, request, receipts.find(entry => entry.request.stepKey === step.stepKey));
    if (checked.kind !== 'done') return review(checked.reason);
    checks.push({ invocationId: checked.invocationId, result: checked.result, execution: checked.execution });
  }
  return { kind: 'value', value: evaluateQuestionVerification(basis, checks) };
}
