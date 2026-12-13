import type { FactId, FactSnapshot, GatherContext, GatherInput, Revision } from '@mangekyo/kernel';
import { assetType, checkQuestionTeachingSources, interactiveQuestionSlots, questionAsset, type AssetBasis } from '../../views/asset-contract.ts';
import { dedupeBy, hasPurpose } from '../../views/parse.ts';
import { questionMetaMethodVersion } from '../../views/question-meta-effects.ts';
import { openQuestionMetaDraft } from '../../views/question-state.ts';
import { projectQuestionPrompt } from '../../views/question-verification.ts';
import { gardeningStep, project, skipped, type GardeningPlan, type PlanData } from './gardening.ts';

const witness = ({ ref, type, accessEpoch }: FactSnapshot): AssetBasis => ({ id: ref.id, rev: ref.rev, type, epoch: accessEpoch });
const source = (basis: AssetBasis, blockId: string): GardeningPlan['sources'][number] => ({
  ref: JSON.stringify({ v: 1, fact: { id: basis.id, rev: basis.rev, type: basis.type }, anchor: { kind: 'block', blockId } }), basis,
});

export async function gather(ctx: GatherContext, { id, rev }: { id: FactId; rev: Revision }): Promise<GatherInput<PlanData>> {
  const question = await ctx.read.fact(id, { mode: 'pinned', rev });
  if (question.type !== assetType) throw new Error('目标不是题目资产。');
  const asset = questionAsset(question.value);
  const { snapshot: metadata, draft } = await openQuestionMetaDraft(ctx.read, question.ref);
  const skip = (reason: string): GatherInput<PlanData> => ({ kind: 'input', data: { draft, reason }, effects: [] });
  const current = await ctx.read.fact(id, { mode: 'following' });
  if (!hasPurpose(question.purpose, 'teaching') || !hasPurpose(current.purpose, 'teaching')) return skip('题目尚无有效的教学用途授权。');
  await checkQuestionTeachingSources(ctx.read, asset);
  const projected = await projectQuestionPrompt(ctx.read, asset, interactiveQuestionSlots(asset, question.ref));
  if (projected.kind === 'blocked') return skip(projected.reason);
  const questionBasis = witness(question);
  const sources = [
    source(questionBasis, asset.promptBlockId),
    ...projected.content.sharedMaterials.flatMap(({ source: m, pieces }) =>
      pieces.map(piece => source({ id: m.id, rev: m.rev, type: m.type, epoch: m.accessEpoch }, piece.blockId))),
  ];
  const gardening: GardeningPlan = {
    methodVersion: questionMetaMethodVersion, question: questionBasis, metadata: witness(metadata),
    sources: dedupeBy(sources, entry => entry.ref),
  };
  return { kind: 'input', data: { draft, gardening }, effects: [{ ...gardeningStep, input: { ...projected.content, gardening } }] };
}

export function derive({ draft, gardening, reason }: PlanData) {
  return gardening
    ? project(draft, { status: 'needs-review', reason: '园艺候选需要封存计划和效果回执。' })
    : skipped(draft, reason);
}
