import type { AssetReadContext } from '../../views/asset-contract.ts';
import {
  edgePurposes, KnowledgeEdgeEvidenceError, knowledgeEdgeType, matchingKnowledgeEdgeEvidence,
  readKnowledgeUse, verifyKnowledgeEdge, verifyPrerequisiteEdgeDag, type KnowledgeSourceUse, type parseEdgeWrite,
} from '../../views/knowledge-edge.ts';

export async function writeKnowledgeEdge(
  ctx: AssetReadContext, input: ReturnType<typeof parseEdgeWrite> & { readonly verification?: KnowledgeSourceUse },
) {
  const proof = input.verification ? await readKnowledgeUse(ctx, input.verification) : undefined;
  if (proof && !matchingKnowledgeEdgeEvidence(proof, input.edge)) throw new KnowledgeEdgeEvidenceError('核验证明与待确认的有向边不符。');
  const sources = await verifyKnowledgeEdge(ctx, input.edge);
  await verifyPrerequisiteEdgeDag(ctx, input.edge, input.existingPrerequisiteEdgeIds);
  return [{
    kind: 'create' as const, id: input.id, factType: knowledgeEdgeType,
    data: input.verification ? { ...input.edge, verification: input.verification } : input.edge,
    purpose: edgePurposes(input.purpose, proof ? [...sources, proof] : sources),
  }];
}
