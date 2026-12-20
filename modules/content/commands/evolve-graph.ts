import {
  defineCommand, KernelCommandError, type CommandContext, type FactSnapshot, type FactWrite, type ReadContext,
} from '@mangekyo/kernel';
import { parseGraphEvolution, type GraphEvolution } from '../facts/knowledge-entity/proposal.ts';
import { evolveGraphCommand, splitConceptHierarchyEdgeId } from '../views/graph-evolution.ts';
import {
  KnowledgeEdgeBasisError, knowledgeEdgeType, knowledgeUseKey, openKnowledgeEdgeRevision,
  parseKnowledgeEdge, readKnowledgeUse, sourceUse, type KnowledgeSourceUse,
} from '../views/knowledge-edge.ts';
import { openKnowledgeEntity } from '../views/knowledge-entity.ts';
import { contentConflict, contentInvalid, dedupeBy, hasPurpose, sourceUseOf } from '../views/parse.ts';
import { createKnowledgeEntity, mergeKnowledgeEntity } from './knowledge-entity/writes.ts';

const uniqueUses = (uses: readonly KnowledgeSourceUse[]) => dedupeBy(uses, knowledgeUseKey);

function readForPurposes(read: ReadContext, purposes: readonly string[]): ReadContext {
  const verify = (fact: FactSnapshot<unknown>) => {
    if (purposes.some(purpose => !hasPurpose(fact.purpose, purpose))) throw new KnowledgeEdgeBasisError('图谱演化依据没有覆盖关系的用途。');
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

async function splitKnowledgeEntity(ctx: CommandContext, input: Extract<GraphEvolution, { action: 'split' }>) {
  const { id, expectedRev, purpose, children, reattachments, reason } = input;
  const purposes = purpose === 'teaching' ? ['storage', 'teaching'] : ['storage'];
  const access = { ...ctx, read: readForPurposes(ctx.read, purposes) };
  const { snapshot, entity, redirects } = await openKnowledgeEntity(access.read, id);
  if (redirects.length || snapshot.ref.rev !== expectedRev) {
    throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${id}`);
  }
  if (children.some(child => child.entity.kind !== entity.kind)) throw contentInvalid('子实体须与原实体同类。');
  const parent = sourceUseOf(snapshot);
  const writes: FactWrite[] = [];
  for (const child of children) {
    const sources = uniqueUses([parent, ...child.sources]);
    writes.push(...await createKnowledgeEntity(access, { ...child, sources }));
    const childUse = sourceUse({ id: child.id, rev: 1, accessEpoch: '0' });
    writes.push({
      kind: 'create', id: await splitConceptHierarchyEdgeId(child.id, id), factType: knowledgeEdgeType, purpose: purposes,
      data: parseKnowledgeEdge({
        kind: 'part_of', from: { kind: entity.kind, sourceUse: childUse }, to: { kind: entity.kind, sourceUse: parent },
        sourceUses: [...sources, childUse], scope: reason,
      }),
    });
  }
  for (const item of reattachments) {
    const current = await ctx.read.fact(item.edge.id, { mode: 'following' });
    if (knowledgeUseKey(sourceUseOf(current)) !== knowledgeUseKey(item.edge)) {
      throw new KernelCommandError('revision_conflict', `Fact revision conflict: ${item.edge.id}`);
    }
    if (current.ref.rev !== 1) throw contentConflict('关系已有修订，请保留其标注并单独审查。', 'edge_revised');
    if (current.purpose.some(p => !purposes.includes(p))) throw new KnowledgeEdgeBasisError('子概念没有覆盖原关系的用途。');
    const edgeAccess = { ...ctx, read: readForPurposes(ctx.read, current.purpose) };
    const { edge: previous } = await openKnowledgeEdgeRevision(edgeAccess, item.edge.id, { mode: 'pinned', rev: current.ref.rev });
    const assignment = previous.kind === 'targets_concept' || previous.kind === 'instance_of' ||
      (previous.kind === 'related_to' && (previous.from.kind === 'work' || previous.from.kind === 'question'));
    if (!assignment || previous.to.kind !== entity.kind || previous.to.sourceUse.id !== id || previous.to.blockId !== undefined) {
      throw contentInvalid('只可重挂指向原实体的整项题目或作答归属。');
    }
    if (item.evidence.some(use => use.id === id || use.id === item.edge.id)) throw contentInvalid('细分依据需要具体来源。');
    for (const use of item.evidence) await readKnowledgeUse(edgeAccess, use);
    const childUse = sourceUse({ id: item.childId, rev: 1, accessEpoch: '0' });
    const { verification, ...claim } = previous;
    writes.push({
      kind: 'correct', id: current.ref.id, expectedRev: current.ref.rev,
      data: parseKnowledgeEdge({
        ...claim, to: { kind: entity.kind, sourceUse: childUse },
        sourceUses: uniqueUses([...previous.sourceUses, ...(verification ? [verification] : []), ...item.evidence, childUse]),
      }),
    });
  }
  return writes;
}

const evolveGraph = (ctx: CommandContext, input: GraphEvolution): Promise<readonly FactWrite[]> =>
  input.action === 'merge' ? mergeKnowledgeEntity(ctx, input) : splitKnowledgeEntity(ctx, input);

export default defineCommand({
  type: evolveGraphCommand,
  destructive: true,
  schema: { parse: parseGraphEvolution },
  write: evolveGraph,
});
