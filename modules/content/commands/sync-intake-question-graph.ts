import { defineCommand, isFactUnavailable, type FactId, type FactSnapshot, type FactWrite } from '@mangekyo/kernel';
import { AssetBasisError, assetType, checkQuestionTeachingSources, parseAsset, type AssetReadContext } from '../views/asset-contract.ts';
import { checkIntakeAssetContinuation, openIntakeMaterial } from '../facts/question/intake-sources.ts';
import {
  intakeConceptId, intakeConceptScope, intakeQuestionConceptEdgeId, intakeSharedParentSources, materialType,
} from '../views/intake-question-bank.ts';
import { refreshIntakeQuestionSources } from './question/refresh-sources.ts';
import {
  KnowledgeEdgeBasisError, knowledgeEdgeType, knowledgeUseKey, parseKnowledgeEdge, readKnowledgeUse, verifyKnowledgeEdge,
  type KnowledgeSourceUse,
} from '../views/knowledge-edge.ts';
import { choice, dedupeBy, fields, hasPurpose, list, pageId, record, revision, sourceUseOf } from '../views/parse.ts';
import { intakeGraphSteps, syncIntakeQuestionGraphCommand, type IntakeGraphStep } from '../views/intake-question-graph.ts';

const teaching = (fact: FactSnapshot) => hasPurpose(fact.purpose, 'teaching');
const allowTeaching = (fact: FactSnapshot): FactWrite =>
  ({ kind: 'set_purpose', id: fact.ref.id, expectedRev: fact.ref.rev, purpose: [...fact.purpose, 'teaching'] });

async function available<T>(open: () => Promise<T>): Promise<T | undefined> {
  try { return await open(); } catch (error) {
    if (isFactUnavailable(error) || error instanceof AssetBasisError || error instanceof KnowledgeEdgeBasisError) return undefined;
    throw error;
  }
}

async function openIntakeConcept(ctx: AssetReadContext, use: KnowledgeSourceUse, material: FactSnapshot) {
  const pinned = await ctx.read.fact(use.id, { mode: 'pinned', rev: use.rev });
  if (pinned.type !== assetType) return;
  const concept = parseAsset(pinned.value);
  const [source] = concept.basis ?? [];
  if (concept.kind !== 'concept' || concept.merged_into !== null || concept.blocks.length || concept.aliases.length ||
      concept.basis?.length !== 1 || source?.id !== material.ref.id || source.type !== materialType ||
      use.id !== await intakeConceptId(concept.title, concept.intakeConfirmationId)) return;
  const origin = await openIntakeMaterial(ctx.read, source);
  const rebound = { ...concept, basis: [{ ...source, rev: origin.ref.rev, epoch: origin.accessEpoch }] };
  const current = await ctx.read.fact(use.id, { mode: 'following' });
  await checkIntakeAssetContinuation(ctx.read, use.accessEpoch, pinned, current, rebound);
  return { current, rebound };
}

async function rebindQuestionUse(ctx: AssetReadContext, use: KnowledgeSourceUse) {
  const current = await ctx.read.fact(use.id, { mode: 'following' });
  const currentUse = sourceUseOf(current);
  if (knowledgeUseKey(use) !== knowledgeUseKey(currentUse)) {
    const pinned = await ctx.read.fact(use.id, { mode: 'pinned', rev: use.rev });
    await checkIntakeAssetContinuation(ctx.read, use.accessEpoch, pinned, current, await refreshIntakeQuestionSources(ctx.read, pinned));
  }
  return currentUse;
}

async function readIntakeGraph(ctx: AssetReadContext, questionId: FactId, edgeIds: readonly FactId[]) {
  const edges = [];
  for (const id of edgeIds) {
    const fact = await available(() => ctx.read.fact(id, { mode: 'following' }));
    if (fact?.type !== knowledgeEdgeType) continue;
    const edge = parseKnowledgeEdge(fact.value);
    if (!edge.verification) edges.push({ fact, edge });
  }
  const concepts = new Map<FactId, KnowledgeSourceUse>();
  for (const { fact, edge } of edges) {
    const { from, to } = edge;
    if (edge.kind !== 'targets_concept' || edge.scope !== intakeConceptScope || from.sourceUse.id !== questionId ||
        from.blockId || to.blockId || edge.sourceUses.length !== 2 ||
        fact.ref.id !== await intakeQuestionConceptEdgeId(questionId, to.sourceUse.id)) continue;
    if (await available(() => rebindQuestionUse(ctx, from.sourceUse))) concepts.set(to.sourceUse.id, to.sourceUse);
  }
  return { edges, concepts };
}

async function writeIntakeQuestionGraph(
  ctx: AssetReadContext, question: FactSnapshot, edgeIds: readonly FactId[], step: IntakeGraphStep,
): Promise<readonly FactWrite[]> {
  const { read } = ctx;
  const shared = await intakeSharedParentSources(read, question);
  if (!shared || ![question, shared.parent, shared.material].every(teaching)) return [];
  const questionIds = new Set([question.ref.id, shared.parent.ref.id]);
  const { edges, concepts } = await readIntakeGraph(ctx, question.ref.id, edgeIds);
  const ownedConcepts = new Set<FactId>();
  const writes: FactWrite[] = [];
  for (const [id, use] of concepts) {
    const opened = await available(() => openIntakeConcept(ctx, use, shared.material));
    if (!opened) continue;
    ownedConcepts.add(id);
    const { current, rebound } = opened;
    const source = parseAsset(current.value).basis?.[0];
    const bound = source?.rev === shared.material.ref.rev && source.epoch === shared.material.accessEpoch;
    if (step === 'rebind_concepts' && !bound) writes.push({ kind: 'correct', id, expectedRev: current.ref.rev, data: rebound });
    if (step === 'teach_concepts' && bound && !teaching(current)) writes.push(allowTeaching(current));
  }
  if (step === 'rebind_concepts' || step === 'teach_concepts') return writes;
  const teachingRead = Object.assign({}, read, {
    async fact(id: Parameters<typeof read.fact>[0], options: Parameters<typeof read.fact>[1]) {
      const fact = await read.fact(id, options.mode === 'pinned' ? { ...options, requirePurpose: 'teaching' } : options);
      if (!teaching(fact)) throw new KnowledgeEdgeBasisError('知识边的来源未授权教学用途。');
      return fact;
    },
  });
  const teachingCtx: AssetReadContext = { ...ctx, read: teachingRead };
  for (const { fact, edge } of edges) {
    const touchesQuestion = edge.sourceUses.some(use => questionIds.has(use.id));
    const eligible = step === 'teach_edges'
      ? touchesQuestion && !teaching(fact)
      : touchesQuestion || edge.sourceUses.some(use => ownedConcepts.has(use.id));
    if (!eligible) continue;
    const replacements = await available(async () => {
      const uses = new Map<string, KnowledgeSourceUse>();
      for (const use of edge.sourceUses) {
        let next = use;
        if (questionIds.has(use.id)) next = await rebindQuestionUse(ctx, use);
        else if (ownedConcepts.has(use.id)) {
          const opened = await openIntakeConcept(ctx, use, shared.material);
          if (opened) next = sourceUseOf(opened.current);
        } else await readKnowledgeUse(ctx, use);
        uses.set(knowledgeUseKey(use), next);
      }
      return uses;
    });
    if (!replacements) continue;
    const changed = [...replacements].some(([key, use]) => key !== knowledgeUseKey(use));
    if (step === 'rebind_edges' && changed) {
      writes.push({
        kind: 'correct', id: fact.ref.id, expectedRev: fact.ref.rev,
        data: parseKnowledgeEdge({
          ...edge, sourceUses: dedupeBy([...replacements.values()], knowledgeUseKey),
          from: { ...edge.from, sourceUse: replacements.get(knowledgeUseKey(edge.from.sourceUse))! },
          to: { ...edge.to, sourceUse: replacements.get(knowledgeUseKey(edge.to.sourceUse))! },
        }),
      });
    }
    if (step === 'teach_edges' && !changed && await available(async () => {
      for (const source of await verifyKnowledgeEdge(teachingCtx, edge)) {
        if (source.type === assetType) await checkQuestionTeachingSources(teachingCtx.read, parseAsset(source.value));
      }
      return true;
    })) writes.push(allowTeaching(fact));
  }
  return writes;
}

export default defineCommand({
  type: syncIntakeQuestionGraphCommand,
  destructive: true,
  schema: { parse(input: unknown) {
    const value = record(input);
    fields(value, 'id', 'expectedRev', 'edgeIds', 'step');
    const step = choice(value.step, intakeGraphSteps, '拍卷图谱同步步骤');
    return { id: pageId(value.id), expectedRev: revision(value.expectedRev), edgeIds: [...new Set(list(value.edgeIds).map(pageId))], step };
  } },
  async write(ctx, { id, expectedRev, edgeIds, step }) {
    const question = await ctx.read.fact(id, { mode: 'following' });
    if (question.type !== assetType || question.ref.rev !== expectedRev) throw new Error('题目基版已变化。');
    return writeIntakeQuestionGraph(ctx, question, edgeIds, step);
  },
});
