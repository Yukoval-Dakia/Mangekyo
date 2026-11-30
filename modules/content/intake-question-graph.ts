import { isFactUnavailable, type FactId, type FactSnapshot, type FactWrite } from '@mangekyo/kernel';
import { AssetBasisError, assetType, checkQuestionTeachingSources, parseAsset, type AssetReadContext } from './asset.ts';
import {
  checkIntakeAssetContinuation, intakeConceptId, intakeConceptScope, intakeQuestionConceptEdgeId,
  intakeSharedParentSources, materialType, openIntakeMaterial, refreshIntakeQuestionSources,
} from './intake-question-bank.ts';
import {
  KnowledgeEdgeBasisError, knowledgeEdgeType, knowledgeUseKey, parseKnowledgeEdge, readKnowledgeUse, verifyKnowledgeEdge,
  type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import type { ContentReadScope } from './knowledge-graph-overview.ts';

export const syncIntakeQuestionGraphCommand = 'content.syncIntakeQuestionGraph';
export const intakeGraphSteps = ['rebind_concepts', 'teach_concepts', 'rebind_edges', 'teach_edges'] as const;
export type IntakeGraphStep = (typeof intakeGraphSteps)[number];

export async function listIntakeQuestionEdgeIds(tx: ContentReadScope, questionIds: readonly FactId[]) {
  const { rows } = await tx.query<{ id: FactId }>(`
    WITH edges AS (
      SELECT f.id, r.data FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
      WHERE f.learner_id=$1 AND f.type=$2 AND f.retracted_rev IS NULL AND r.kind='value'
        AND f.purpose && ARRAY['storage','all']::text[]
        AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
    ), linked_concepts AS (
      SELECT data#>>'{to,sourceUse,id}' AS id FROM edges
      WHERE data->>'kind'='targets_concept' AND data->>'scope'=$4 AND data#>>'{from,sourceUse,id}'=ANY($3::text[])
    )
    SELECT id FROM edges WHERE EXISTS (
      SELECT 1 FROM jsonb_array_elements(data->'sourceUses') AS witness
      WHERE witness->>'id'=ANY($3::text[]) OR witness->>'id' IN (SELECT id FROM linked_concepts)
    ) ORDER BY id`, [tx.learner, knowledgeEdgeType, questionIds, intakeConceptScope]);
  return rows.map(({ id }) => id);
}

function teaching(fact: FactSnapshot) {
  return fact.purpose.includes('teaching') || fact.purpose.includes('all');
}

function allowTeaching(fact: FactSnapshot): FactWrite {
  return { kind: 'set_purpose', id: fact.ref.id, expectedRev: fact.ref.rev, purpose: [...fact.purpose, 'teaching'] };
}

function unavailable(error: unknown) {
  return isFactUnavailable(error) || error instanceof AssetBasisError || error instanceof KnowledgeEdgeBasisError;
}

async function available<T>(open: () => Promise<T>): Promise<T | undefined> {
  try { return await open(); }
  catch (error) {
    if (!unavailable(error)) throw error;
    return undefined;
  }
}

function snapshotUse({ ref, accessEpoch }: FactSnapshot): KnowledgeSourceUse {
  return { id: ref.id, rev: ref.rev, accessEpoch };
}

async function openIntakeConcept(ctx: AssetReadContext, use: KnowledgeSourceUse, material: FactSnapshot) {
  const { read } = ctx;
  const pinned = await read.fact(use.id, { mode: 'pinned', rev: use.rev });
  if (pinned.type !== assetType) return;
  const concept = parseAsset(pinned.value);
  const [source] = concept.basis ?? [];
  if (concept.kind !== 'concept' || concept.merged_into !== null || concept.blocks.length || concept.aliases.length ||
      concept.basis?.length !== 1 || source?.id !== material.ref.id || source.type !== materialType ||
      use.id !== await intakeConceptId(concept.title)) return;
  const origin = await openIntakeMaterial(read, source);
  const rebound = { ...concept, basis: [{ ...source, rev: origin.ref.rev, epoch: origin.accessEpoch }] };
  const current = await read.fact(use.id, { mode: 'following' });
  await checkIntakeAssetContinuation(read, use.accessEpoch, pinned, current, rebound);
  return { current, rebound };
}

async function rebindQuestionUse(ctx: AssetReadContext, use: KnowledgeSourceUse) {
  const { read } = ctx;
  const current = await read.fact(use.id, { mode: 'following' });
  if (knowledgeUseKey(use) !== knowledgeUseKey(snapshotUse(current))) {
    const pinned = await read.fact(use.id, { mode: 'pinned', rev: use.rev });
    const rebound = await refreshIntakeQuestionSources(read, pinned);
    await checkIntakeAssetContinuation(read, use.accessEpoch, pinned, current, rebound);
  }
  return snapshotUse(current);
}

export async function writeIntakeQuestionGraph(
  ctx: AssetReadContext, question: FactSnapshot, edgeIds: readonly FactId[], step: IntakeGraphStep,
): Promise<readonly FactWrite[]> {
  const { read } = ctx;
  const shared = await intakeSharedParentSources(read, question);
  if (!shared || !teaching(question) || !teaching(shared.parent) || !teaching(shared.material)) return [];
  const questionIds = new Set([question.ref.id, shared.parent.ref.id]);
  const edges = [];
  for (const id of edgeIds) {
    const fact = await available(() => read.fact(id, { mode: 'following' }));
    if (fact?.type !== knowledgeEdgeType) continue;
    const edge = parseKnowledgeEdge(fact.value);
    // A separately verified edge must keep the exact claim its proof attests.
    if (!edge.verification) edges.push({ fact, edge });
  }
  const concepts = new Map<FactId, KnowledgeSourceUse>();
  for (const { fact, edge } of edges) {
    const { from, to } = edge;
    if (edge.kind !== 'targets_concept' || edge.scope !== intakeConceptScope || from.sourceUse.id !== question.ref.id ||
        from.blockId || to.blockId || edge.sourceUses.length !== 2 ||
        fact.ref.id !== await intakeQuestionConceptEdgeId(question.ref.id, to.sourceUse.id)) continue;
    if (await available(() => rebindQuestionUse(ctx, from.sourceUse))) concepts.set(to.sourceUse.id, to.sourceUse);
  }
  const ownedConcepts = new Set<FactId>();
  const writes: FactWrite[] = [];
  for (const [id, use] of concepts) {
    const opened = await available(() => openIntakeConcept(ctx, use, shared.material));
    if (!opened) continue;
    ownedConcepts.add(id);
    const { current, rebound } = opened;
    const source = parseAsset(current.value).basis?.[0];
    const bound = source?.rev === shared.material.ref.rev && source.epoch === shared.material.accessEpoch;
    if (step === 'rebind_concepts' && !bound)
      writes.push({ kind: 'correct', id, expectedRev: current.ref.rev, data: rebound });
    if (step === 'teach_concepts' && bound && !teaching(current)) writes.push(allowTeaching(current));
  }
  if (step === 'rebind_concepts' || step === 'teach_concepts') return writes;
  const teachingCtx: AssetReadContext = { ...ctx, read: {
    async fact(id, options) {
      const fact = await read.fact(id, options.mode === 'pinned' ? { ...options, requirePurpose: 'teaching' } : options);
      if (!teaching(fact)) throw new KnowledgeEdgeBasisError('知识边的来源未授权教学用途。');
      return fact;
    },
  } };
  for (const { fact, edge } of edges) {
    const touchesQuestion = edge.sourceUses.some(use => questionIds.has(use.id));
    if (step === 'teach_edges' && (!touchesQuestion || teaching(fact))) continue;
    if (!touchesQuestion && !edge.sourceUses.some(use => ownedConcepts.has(use.id))) continue;
    const replacements = await available(async () => {
      const uses = new Map<string, KnowledgeSourceUse>();
      for (const use of edge.sourceUses) {
        let next = use;
        if (questionIds.has(use.id)) next = await rebindQuestionUse(ctx, use);
        else if (ownedConcepts.has(use.id)) {
          const opened = await openIntakeConcept(ctx, use, shared.material);
          if (opened) next = snapshotUse(opened.current);
        } else await readKnowledgeUse(ctx, use);
        uses.set(knowledgeUseKey(use), next);
      }
      return uses;
    });
    if (!replacements) continue;
    const changed = [...replacements].some(([key, use]) => key !== knowledgeUseKey(use));
    if (step === 'rebind_edges' && changed) {
      const distinct = new Map([...replacements.values()].map(use => [knowledgeUseKey(use), use]));
      writes.push({ kind: 'correct', id: fact.ref.id, expectedRev: fact.ref.rev, data: parseKnowledgeEdge({
        ...edge, sourceUses: [...distinct.values()],
        from: { ...edge.from, sourceUse: replacements.get(knowledgeUseKey(edge.from.sourceUse))! },
        to: { ...edge.to, sourceUse: replacements.get(knowledgeUseKey(edge.to.sourceUse))! },
      }) });
    }
    if (step === 'teach_edges' && !changed && await available(async () => {
      const sources = await verifyKnowledgeEdge(teachingCtx, edge);
      for (const source of sources) {
        if (source.type === assetType) await checkQuestionTeachingSources(teachingCtx.read, parseAsset(source.value));
      }
      return true;
    })) writes.push(allowTeaching(fact));
  }
  return writes;
}
