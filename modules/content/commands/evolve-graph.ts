import {
  defineCommand, isFactMemoryHeld, KernelCommandError, type CommandContext, type FactSnapshot, type FactWrite,
  type ReadContext,
} from '@mangekyo/kernel';
import { parseGraphEvolution, type GraphEvolution } from '../facts/knowledge-entity/proposal.ts';
import { evolveGraphCommand, splitConceptHierarchyEdgeId } from '../views/graph-evolution.ts';
import {
  isIsolatedGraphFact, KnowledgeEdgeBasisError, knowledgeEdgeType, knowledgeUseKey, openKnowledgeEdgeRevision,
  parseKnowledgeEdge, readKnowledgeUse, sourceUse, verifyKnowledgeEdgeProposal, verifyPrerequisiteDagBounded,
  type KnowledgeSourceUse,
} from '../views/knowledge-edge.ts';
import { openKnowledgeEntity } from '../views/knowledge-entity.ts';
import { contentConflict, contentInvalid, dedupeBy, hasPurpose, sourceUseOf } from '../views/parse.ts';
import { createKnowledgeEntity, mergeKnowledgeEntity } from './knowledge-entity/writes.ts';

const uniqueUses = (uses: readonly KnowledgeSourceUse[]) => dedupeBy(uses, knowledgeUseKey);

function readForPurposes(read: ReadContext, purposes: readonly string[]): ReadContext {
  const verify = (fact: FactSnapshot<unknown>) => {
    if (purposes.some(purpose => !hasPurpose(fact.purpose, purpose))) {
      throw new KnowledgeEdgeBasisError('图谱演化依据没有覆盖关系的用途。');
    }
  };
  return {
    ...read,
    async fact<Value>(id: Parameters<ReadContext['fact']>[0], options: Parameters<ReadContext['fact']>[1]) {
      const fact = await read.fact<Value>(id, options);
      verify(fact);
      if (options.mode === 'pinned') verify(await read.fact(id, { mode: 'following' }));
      return fact;
    },
  };
}

async function verifyLiveUse(
  ctx: CommandContext, read: ReadContext, use: KnowledgeSourceUse, requiredPurposes: readonly string[],
): Promise<FactSnapshot> {
  if (await isFactMemoryHeld(ctx.read, use.id)) {
    throw new KnowledgeEdgeBasisError('知识边端点、来源或核验证明已暂缓。');
  }
  const live = await read.fact(use.id, { mode: 'following' });
  if (live.ref.rev !== use.rev || live.accessEpoch !== use.accessEpoch) {
    throw new KnowledgeEdgeBasisError('图谱演进依据版本或授权代次已变化。');
  }
  if (requiredPurposes.some(p => !hasPurpose(live.purpose, p))) {
    throw new KnowledgeEdgeBasisError('图谱演进依据未覆盖所需用途。');
  }
  if (isIsolatedGraphFact(live)) {
    throw new KnowledgeEdgeBasisError('图谱演进涉及受隔离内容。');
  }
  return live;
}

async function splitKnowledgeEntity(ctx: CommandContext, input: Extract<GraphEvolution, { action: 'split' }>) {
  const { id, expectedRev, purpose, children, reattachments, reason } = input;
  if (await isFactMemoryHeld(ctx.read, id)) throw new KnowledgeEdgeBasisError('暂缓实体不能拆分。');
  const purposes = purpose === 'teaching' ? ['storage', 'teaching'] : ['storage'];
  const access = { ...ctx, read: readForPurposes(ctx.read, purposes) };
  const { snapshot, entity, redirects } = await openKnowledgeEntity(access.read, id);
  if (redirects.length || snapshot.ref.rev !== expectedRev) {
    throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
  }
  if (isIsolatedGraphFact(snapshot)) throw new KnowledgeEdgeBasisError('受隔离实体不能拆分。');
  if (children.some(child => child.entity.kind !== entity.kind)) throw contentInvalid('子实体须与原实体同类。');
  const parent = sourceUseOf(snapshot);
  const writes: FactWrite[] = [];
  for (const child of children) {
    for (const src of child.sources) await verifyLiveUse(ctx, access.read, src, purposes);
    for (const cand of child.candidates) await verifyLiveUse(ctx, access.read, cand, purposes);
    const sources = uniqueUses([parent, ...child.sources]);
    writes.push(...await createKnowledgeEntity(access, { ...child, sources }));
    const childUse = sourceUse({ id: child.id, rev: 1, accessEpoch: '0' });
    writes.push({
      kind: 'create', id: await splitConceptHierarchyEdgeId(child.id, id), factType: knowledgeEdgeType,
      purpose: purposes,
      data: parseKnowledgeEdge({
        kind: 'part_of', from: { kind: entity.kind, sourceUse: childUse }, to: { kind: entity.kind, sourceUse: parent },
        sourceUses: [...sources, childUse], scope: reason,
      }),
    });
  }
  for (const item of reattachments) {
    if (await isFactMemoryHeld(ctx.read, item.edge.id)) throw new KnowledgeEdgeBasisError('待重挂的关系已暂缓。');
    const current = await ctx.read.fact(item.edge.id, { mode: 'following' });
    if (knowledgeUseKey(sourceUseOf(current)) !== knowledgeUseKey(item.edge)) {
      throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${item.edge.id}`);
    }
    if (isIsolatedGraphFact(current)) throw new KnowledgeEdgeBasisError('受隔离关系不可重挂。');
    if (current.ref.rev !== 1) throw contentConflict('关系已有修订，请保留其标注并单独审查。', 'edge_revised');
    if (current.purpose.some(p => !purposes.includes(p))) {
      throw new KnowledgeEdgeBasisError('子概念没有覆盖原关系的用途。');
    }
    const edgeAccess = { ...ctx, read: readForPurposes(ctx.read, current.purpose) };
    const { edge: previous } = await openKnowledgeEdgeRevision(
      edgeAccess, item.edge.id, { mode: 'pinned', rev: current.ref.rev },
    );
    const prevUses = [...previous.sourceUses, ...(previous.verification ? [previous.verification] : [])];
    for (const prevUse of prevUses) await verifyLiveUse(ctx, edgeAccess.read, prevUse, current.purpose);
    const assignment = previous.kind === 'targets_concept' || previous.kind === 'instance_of' ||
      (previous.kind === 'related_to' && (previous.from.kind === 'work' || previous.from.kind === 'question'));
    if (!assignment || previous.to.kind !== entity.kind || previous.to.sourceUse.id !== id ||
        previous.to.blockId !== undefined) {
      throw contentInvalid('只可重挂指向原实体的整项题目或作答归属。');
    }
    if (item.evidence.some(use => use.id === id || use.id === item.edge.id)) {
      throw contentInvalid('细分依据需要具体来源。');
    }
    for (const use of item.evidence) {
      await verifyLiveUse(ctx, edgeAccess.read, use, current.purpose);
      const openedEv = await readKnowledgeUse(edgeAccess, use);
      if (isIsolatedGraphFact(openedEv)) throw new KnowledgeEdgeBasisError('细分依据受隔离保护。');
    }
    const childUse = sourceUse({ id: item.childId, rev: 1, accessEpoch: '0' });
    const { verification, ...claim } = previous;
    writes.push({
      kind: 'correct', id: current.ref.id, expectedRev: current.ref.rev,
      data: parseKnowledgeEdge({
        ...claim, to: { kind: entity.kind, sourceUse: childUse },
        sourceUses: uniqueUses([
          ...previous.sourceUses, ...(verification ? [verification] : []), ...item.evidence, childUse,
        ]),
      }),
    });
  }
  return writes;
}

async function updateKnowledgeEdge(ctx: CommandContext, input: Extract<GraphEvolution, { action: 'update_edge' }>) {
  const { id, expectedRev, expectedAccessEpoch, purpose, edge, existingPrerequisiteEdgeIds } = input;
  if (await isFactMemoryHeld(ctx.read, id)) throw new KnowledgeEdgeBasisError('待修改的知识边已暂缓。');
  const current = await ctx.read.fact(id, { mode: 'following' });
  if (
    current.type !== knowledgeEdgeType ||
    current.ref.rev !== expectedRev ||
    (expectedAccessEpoch !== undefined && current.accessEpoch !== expectedAccessEpoch)
  ) {
    throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
  }
  if (isIsolatedGraphFact(current)) throw new KnowledgeEdgeBasisError('受隔离知识边不可修改。');
  const previous = parseKnowledgeEdge(current.value);
  const purposes = purpose === 'teaching' ? ['storage', 'teaching'] : ['storage'];
  if (current.purpose.some(p => !purposes.includes(p))) {
    throw new KnowledgeEdgeBasisError('改边用途未覆盖原知识边的用途。');
  }
  const access = { ...ctx, read: readForPurposes(ctx.read, purposes) };
  const prevUses = [...previous.sourceUses, ...(previous.verification ? [previous.verification] : [])];
  for (const prevUse of prevUses) await verifyLiveUse(ctx, access.read, prevUse, purposes);
  for (const use of edge.sourceUses) {
    if (await isFactMemoryHeld(ctx.read, use.id)) throw new KnowledgeEdgeBasisError('知识边端点或来源已暂缓。');
  }
  const verifiedNew = await verifyKnowledgeEdgeProposal(access, edge, purpose);
  if (verifiedNew.some(isIsolatedGraphFact)) {
    throw new KnowledgeEdgeBasisError('新知识边端点或来源受隔离保护。');
  }
  await verifyPrerequisiteDagBounded(ctx, edge, existingPrerequisiteEdgeIds, {
    excludeEdgeId: id,
    useCommandStorageScope: true,
  });
  return [{ kind: 'correct' as const, id, expectedRev, data: edge }];
}

async function withdrawKnowledgeEdge(
  ctx: CommandContext, input: Extract<GraphEvolution, { action: 'withdraw_edge' }>,
): Promise<readonly FactWrite[]> {
  const { id, expectedRev, expectedAccessEpoch } = input;
  if (await isFactMemoryHeld(ctx.read, id)) throw new KnowledgeEdgeBasisError('待撤回的知识边已暂缓。');
  const current = await ctx.read.fact(id, { mode: 'following' });
  if (
    current.type !== knowledgeEdgeType ||
    current.ref.rev !== expectedRev ||
    (expectedAccessEpoch !== undefined && current.accessEpoch !== expectedAccessEpoch)
  ) {
    throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
  }
  if (isIsolatedGraphFact(current)) throw new KnowledgeEdgeBasisError('受隔离知识边不可撤回。');
  const edge = parseKnowledgeEdge(current.value);
  const requiredPurposes = hasPurpose(current.purpose, 'teaching') ? ['storage', 'teaching'] : ['storage'];
  const existingUses = [...edge.sourceUses, ...(edge.verification ? [edge.verification] : [])];
  for (const use of existingUses) await verifyLiveUse(ctx, ctx.read, use, requiredPurposes);
  return [{ kind: 'retract', id, expectedRev }];
}

const evolveGraph = async (ctx: CommandContext, input: GraphEvolution): Promise<readonly FactWrite[]> => {
  if (input.action === 'merge') {
    const [src, dst] = await Promise.all([
      ctx.read.fact(input.id, { mode: 'following' }),
      ctx.read.fact(input.into, { mode: 'following' }),
    ]);
    if (isIsolatedGraphFact(src) || isIsolatedGraphFact(dst)) {
      throw new KnowledgeEdgeBasisError('受隔离实体不能合并。');
    }
    return mergeKnowledgeEntity(ctx, input);
  }
  if (input.action === 'split') return splitKnowledgeEntity(ctx, input);
  if (input.action === 'update_edge') return updateKnowledgeEdge(ctx, input);
  return withdrawKnowledgeEdge(ctx, input);
};

export default defineCommand({
  type: evolveGraphCommand,
  destructive: true,
  schema: { parse: parseGraphEvolution },
  write: evolveGraph,
});
