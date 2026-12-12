import { type FactSnapshot, type ReadContext } from '@mangekyo/kernel';
import { assetType, checkQuestionTeachingSources, questionAsset } from './asset-contract.ts';
import {
  knowledgeEdgeType, knowledgeUseKey, parseKnowledgeEdge, readEdgeSources, readKnowledgeUse, type KnowledgeEdge,
} from './knowledge-edge.ts';
import { projectQuestionPrompt } from './question-verification.ts';

type Ref = Pick<FactSnapshot['ref'], 'id' | 'rev'>;

export const isQuestionPartEdge = (edge: KnowledgeEdge) =>
  edge.kind === 'part_of' && edge.from.kind === 'question' && edge.to.kind === 'question' &&
  edge.from.sourceUse.id !== edge.to.sourceUse.id;

export async function readQuestionPartMaterial(read: ReadContext, ref: Ref, edgeRef: Ref) {
  const link = await read.fact(edgeRef.id, { mode: 'pinned', rev: edgeRef.rev, requirePurpose: 'teaching' });
  if (link.type !== knowledgeEdgeType) throw new Error('题组关系无效。');
  const edge = parseKnowledgeEdge(link.value);
  const child = edge.from.sourceUse, parent = edge.to.sourceUse;
  if (!isQuestionPartEdge(edge) || child.id !== ref.id || child.rev !== ref.rev) throw new Error('题组关系已变化。');
  const ctx = { learner: link.ref.learner, read };
  const sources = await readEdgeSources(ctx, edge, 'teaching');
  if (edge.verification) await readKnowledgeUse(ctx, edge.verification, 'teaching');
  const owner = sources.get(knowledgeUseKey(parent));
  if (owner?.type !== assetType || owner.ref.rev !== parent.rev) throw new Error('母题版本已变化。');
  const asset = questionAsset(owner.value);
  await checkQuestionTeachingSources(read, asset);
  const material = await projectQuestionPrompt(read, asset, undefined, owner.ref);
  if (material.kind !== 'ready' || material.content.sharedMaterials.length) throw new Error('母题材料无法发放。');
  return { blockId: asset.promptBlockId,
    source: { id: parent.id, rev: parent.rev, type: owner.type, accessEpoch: owner.accessEpoch },
    pieces: [{ blockId: asset.promptBlockId, text: material.content.prompt }],
    ...(material.content.blocks ? { blocks: material.content.blocks } : {}) };
}
