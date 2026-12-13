import { answerControlView, type Json, type Outcome } from '@mangekyo/kernel';
import { validateArtifact } from '@mangekyo/presentation-runtime';
import {
  assetType, checkQuestionTeachingSources, parseAsset, publicQuestionBlocks, questionPrompt,
  type AssetReadContext, type Block, type QuestionAsset,
} from './asset-contract.ts';
import type { AnswerSlot } from './assessment.ts';
import { compact, jsonDeepEqual, pageId, record, revision } from './parse.ts';
import { publicAnswerControls } from './question-controls.ts';
import { readQuestionVerificationEffect } from '../derivers/question/receipts.ts';
import { jsonObject, verificationSteps, type QuestionEffectReceipt, type SealedQuestionEffects } from './question-effects.ts';
import { projectPublicCaptureMaterial, publicQuestionImage, readPublicSource } from './question-public-capture.ts';
import {
  evaluateQuestionVerification, questionVerificationMethodVersion, questionVerificationReview,
  type QuestionVerification, type QuestionVerificationBasis, type VerificationReceipt,
} from './question-state.ts';
import { structuredBlocks, type StructuredBlock, type StructuredImageBlock, type StructuredInteractionBlock } from './question-structure.ts';
import { projectTopologyDiagram, questionTopologyInputs } from './question-topology.ts';

export { openQuestionForRelease, questionVerificationKey, questionVerificationMethodVersion, questionVerificationType } from './question-state.ts';
export type { QuestionVerification, QuestionVerificationBasis } from './question-state.ts';
export { questionVerificationEffectResult } from './question-effects.ts';
export type { QuestionEffectReceipt as QuestionVerificationEffectReceipt } from './question-effects.ts';
export const questionVerificationDeriver = 'content/question-verification';

export async function projectQuestionBlocks(
  read: AssetReadContext['read'], asset: QuestionAsset, slots?: readonly AnswerSlot[],
  question?: StructuredImageBlock['question'], preview = false,
) {
  const checked = new Map<string, StructuredImageBlock | StructuredInteractionBlock>();
  const controls = [];
  let blocks: readonly Block[];
  try {
    blocks = publicQuestionBlocks(asset, slots);
  } catch {
    return { kind: 'blocked', reason: '题面交互与作答字段不匹配，或含有不能公开的内容。' } as const;
  }
  const hasMkx = blocks.some(({ body }) => body.kind === 'mkx');
  for (const { id, body } of blocks) {
    if (body.kind === 'reference' && body.role === 'question') return { kind: 'blocked', reason: '题目含未能安全投影的嵌套题。' } as const;
    if (body.kind === 'image') {
      if (!await publicQuestionImage(read, asset, body.source)) return { kind: 'blocked', reason: '图像缺少已授权的公开题面区域。' } as const;
      checked.set(id, { kind: 'image', id, alt: body.alt, ...compact({ question: question ? { id: question.id, rev: question.rev } : undefined }) });
    }
    if (body.kind !== 'interaction') continue;
    const diagram = body.view.kind === 'diagram_overlay';
    const projection = slots && (diagram
      ? projectTopologyDiagram(body.view, questionTopologyInputs(asset.assessment_contract, slots))
      : publicAnswerControls(body.view, questionPrompt(asset), slots, hasMkx));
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
        !request.input.verification || !jsonDeepEqual(request.input.verification, basis)) {
      return review('封存请求与题版或复验代次不一致。');
    }
    const checked = readQuestionVerificationEffect(sealed.id, request, receipts.find(entry => entry.request.stepKey === step.stepKey));
    if (checked.kind !== 'done') return review(checked.reason);
    checks.push({ invocationId: checked.invocationId, result: checked.result, execution: checked.execution });
  }
  return { kind: 'value', value: evaluateQuestionVerification(basis, checks) };
}
