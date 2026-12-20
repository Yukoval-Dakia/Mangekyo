import { isFactMemoryHeld } from '@mangekyo/kernel';
import { type AssetReadContext } from '../../views/asset-contract.ts';
import {
  isIsolatedGraphFact, KnowledgeEdgeBasisError, KnowledgeEdgeEvidenceError, knowledgeEdgeType,
  matchingKnowledgeEdgeEvidence, readKnowledgeUse, verifyKnowledgeEdge, verifyPrerequisiteDagBounded,
  type KnowledgeSourceUse, type parseEdgeWrite,
} from '../../views/knowledge-edge.ts';
import { edgePurposes } from './purposes.ts';

export async function writeKnowledgeEdge(
  ctx: AssetReadContext, input: ReturnType<typeof parseEdgeWrite> & { readonly verification?: KnowledgeSourceUse },
) {
  for (const use of input.edge.sourceUses) {
    if (await isFactMemoryHeld(ctx.read, use.id)) {
      throw new KnowledgeEdgeBasisError('知识边端点或来源已暂缓。');
    }
  }
  if (input.verification && await isFactMemoryHeld(ctx.read, input.verification.id)) {
    throw new KnowledgeEdgeBasisError('核验证明已暂缓。');
  }
  const proof = input.verification ? await readKnowledgeUse(ctx, input.verification) : undefined;
  if (proof && isIsolatedGraphFact(proof)) {
    throw new KnowledgeEdgeBasisError('核验证明受隔离保护。');
  }
  if (proof && !matchingKnowledgeEdgeEvidence(proof, input.edge)) {
    throw new KnowledgeEdgeEvidenceError('核验证明与待确认的有向边不符。');
  }
  const sources = await verifyKnowledgeEdge(ctx, input.edge);
  if (sources.some(isIsolatedGraphFact)) {
    throw new KnowledgeEdgeBasisError('知识边端点或来源受隔离保护。');
  }
  await verifyPrerequisiteDagBounded(ctx, input.edge, input.existingPrerequisiteEdgeIds, {
    useCommandStorageScope: true,
  });
  return [{
    kind: 'create' as const, id: input.id, factType: knowledgeEdgeType,
    data: input.verification ? { ...input.edge, verification: input.verification } : input.edge,
    purpose: edgePurposes(input.purpose, proof ? [...sources, proof] : sources),
  }];
}
