import { FactNotFoundError, isFactMemoryHeld, type FactId } from '@mangekyo/kernel';
import { assetType, type AssetReadContext } from '../../views/asset-contract.ts';
import {
  assertPrerequisiteDag, isEntityEndpoint, isPrerequisiteDagEdgeKind, KnowledgeEdgeBasisError,
  KnowledgeEdgeCycleError, KnowledgeEdgeEvidenceError, knowledgeEdgeType, matchingKnowledgeEdgeEvidence,
  openKnowledgeEdgeRevision, readKnowledgeUse, verifyKnowledgeEdge, type KnowledgeEdge, type KnowledgeEndpoint,
  type KnowledgeSourceUse, type parseEdgeWrite, type PrerequisiteDagEdgeInput,
} from '../../views/knowledge-edge.ts';
import { openKnowledgeEntity } from '../../views/knowledge-entity.ts';
import { findFact } from '../../views/parse.ts';
import { edgePurposes } from './purposes.ts';

async function canonicalDagNodeId(ctx: AssetReadContext, endpoint: KnowledgeEndpoint): Promise<FactId> {
  if (!isEntityEndpoint(endpoint.kind)) return endpoint.sourceUse.id;
  const current = await findFact(ctx.read, endpoint.sourceUse.id);
  return current?.type === assetType ? (await openKnowledgeEntity(ctx.read, current.ref.id)).snapshot.ref.id : endpoint.sourceUse.id;
}

async function verifyPrerequisiteEdgeDag(
  ctx: AssetReadContext, candidate: KnowledgeEdge, existingEdgeIds: readonly FactId[] = [],
): Promise<void> {
  if (!isPrerequisiteDagEdgeKind(candidate.kind)) return;
  const { kind, from, to, sourceUses } = candidate;
  const projected = { kind, fromId: await canonicalDagNodeId(ctx, from), toId: await canonicalDagNodeId(ctx, to) };
  const candidateIds = new Set(existingEdgeIds);
  for (const { id, rev } of sourceUses) {
    if (id === from.sourceUse.id || id === to.sourceUse.id) continue;
    try {
      if ((await ctx.read.fact(id, { mode: 'pinned', rev })).type === knowledgeEdgeType) candidateIds.add(id);
    } catch (error) { if (!(error instanceof FactNotFoundError)) throw error; }
  }
  const existing: PrerequisiteDagEdgeInput[] = [];
  for (const edgeId of candidateIds) {
    try {
      existing.push((await openKnowledgeEdgeRevision(ctx, edgeId, { mode: 'following' })).edge);
    } catch (error) { if (!(error instanceof FactNotFoundError || error instanceof KnowledgeEdgeBasisError)) throw error; }
  }
  assertPrerequisiteDag(existing, projected);
}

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
  if (proof && !matchingKnowledgeEdgeEvidence(proof, input.edge)) {
    throw new KnowledgeEdgeEvidenceError('核验证明与待确认的有向边不符。');
  }
  const sources = await verifyKnowledgeEdge(ctx, input.edge);
  if (input.edge.kind === 'shares_motif') {
    const [fromId, toId] = await Promise.all([
      canonicalDagNodeId(ctx, input.edge.from),
      canonicalDagNodeId(ctx, input.edge.to),
    ]);
    if (fromId === toId) throw new KnowledgeEdgeCycleError('跨域母题边重定向后指向同一实体。');
  }
  await verifyPrerequisiteEdgeDag(ctx, input.edge, input.existingPrerequisiteEdgeIds);
  return [{
    kind: 'create' as const, id: input.id, factType: knowledgeEdgeType,
    data: input.verification ? { ...input.edge, verification: input.verification } : input.edge,
    purpose: edgePurposes(input.purpose, proof ? [...sources, proof] : sources),
  }];
}
