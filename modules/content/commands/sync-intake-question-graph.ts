import {
  defineCommand, isFactMemoryHeld, isFactUnavailable, type FactId, type FactSnapshot, type FactWrite, type Revision,
} from '@mangekyo/kernel';
import {
  AssetBasisError, assetType, checkQuestionTeachingSources, isPurposeWidenedContinuation, parseAsset,
  type AssetReadContext,
} from '../views/asset-contract.ts';
import {
  checkIntakeAssetContinuation, openIntakeMaterial,
} from '../facts/question/intake-sources.ts';
import {
  intakeConceptId, intakeConceptScope, intakeQuestionConceptEdgeId, intakeSharedParentSources, materialType,
} from '../views/intake-question-bank.ts';
import { refreshIntakeQuestionSources } from './question/refresh-sources.ts';
import {
  KnowledgeEdgeBasisError, knowledgeEdgeType, knowledgeUseKey, parseKnowledgeEdge, readKnowledgeUse, verifyKnowledgeEdge,
  knowledgeEndpointKind, matchingKnowledgeEdgeEvidence, workspaceEntryType, type KnowledgeSourceUse,
} from '../views/knowledge-edge.ts';
import {
  choice, contentRevisionConflict, dedupeBy, fields, hasPurpose, list, pageId, record, revision, sourceUseOf,
} from '../views/parse.ts';
import {
  intakeGraphSteps, resolveTeachingConcept, syncIntakeQuestionGraphCommand, unheldSourceRead, type IntakeGraphStep,
} from '../views/intake-question-graph.ts';

const teaching = (fact: FactSnapshot) => hasPurpose(fact.purpose, 'teaching');
const allowTeaching = (fact: FactSnapshot): FactWrite =>
  ({ kind: 'set_purpose', id: fact.ref.id, expectedRev: fact.ref.rev, purpose: [...fact.purpose, 'teaching'] });

async function available<T>(open: () => Promise<T>): Promise<T | undefined> {
  try { return await open(); } catch (error) {
    if (isFactUnavailable(error) || error instanceof AssetBasisError || error instanceof KnowledgeEdgeBasisError) return undefined;
    throw error;
  }
}

const expandable = (fact: FactSnapshot) =>
  fact.accessEpoch === '0' && fact.purpose.length === 1 && fact.purpose[0] === 'storage';

async function openConcept(ctx: AssetReadContext, use: KnowledgeSourceUse, material?: FactSnapshot) {
  const pinned = await ctx.read.fact(use.id, { mode: 'pinned', rev: use.rev });
  const current = await ctx.read.fact(use.id, { mode: 'following' });
  if (!teaching(current) && !expandable(current)) return;
  if (pinned.type === workspaceEntryType && !material) {
    const { kind, basis, links } = record(pinned.value);
    if (kind !== 'concept' || !Array.isArray(basis) || basis.length || !Array.isArray(links) || links.length) return;
    if ((await readKnowledgeUse(ctx, use)).ref.rev !== current.ref.rev) return;
    return { current, bound: true, rebound: current.value };
  }
  if (pinned.type !== assetType) return;
  const concept = parseAsset(pinned.value);
  if (concept.kind !== 'concept' || concept.merged_into) return;
  const sources = concept.basis ?? [];
  if (material && !teaching(pinned)) {
    const [source] = sources;
    if (concept.blocks.length || concept.aliases.length || sources.length !== 1 ||
        source?.type !== materialType || source.id !== material.ref.id ||
        use.id !== await intakeConceptId(concept.title, concept.intakeConfirmationId)) {
      return;
    }
  }
  if (!material && !teaching(pinned) && sources.some(source => source.type === materialType)) return;
  return resolveTeachingConcept(ctx.read, use.accessEpoch, pinned, current, concept);
}

async function rebindQuestionUse(ctx: AssetReadContext, use: KnowledgeSourceUse) {
  const current = await ctx.read.fact(use.id, { mode: 'following' });
  if (current.type !== assetType) {
    const opened = await readKnowledgeUse(ctx, use);
    if (opened.ref.rev !== current.ref.rev) throw new KnowledgeEdgeBasisError();
    return sourceUseOf(opened);
  }
  const currentUse = sourceUseOf(current);
  if (knowledgeUseKey(use) !== knowledgeUseKey(currentUse)) {
    const pinned = await ctx.read.fact(use.id, { mode: 'pinned', rev: use.rev });
    await checkIntakeAssetContinuation(ctx.read, use.accessEpoch, pinned, current, await refreshIntakeQuestionSources(ctx.read, pinned));
  }
  return currentUse;
}

async function readIntakeGraph(
  ctx: AssetReadContext, questionIds: Set<FactId>, edgeIds: readonly FactId[], shared: boolean,
) {
  const edges = [];
  for (const id of edgeIds) {
    const fact = await available(() => ctx.read.fact(id, { mode: 'following' }));
    if (fact?.type !== knowledgeEdgeType || (!teaching(fact) && !expandable(fact))) continue;
    const edge = parseKnowledgeEdge(fact.value);
    if (!shared && edge.kind !== 'targets_concept') continue;
    if (edge.kind === 'targets_concept' && !questionIds.has(edge.from.sourceUse.id)) continue;
    const live = await available(async () => {
      if (edge.verification) {
        const { verification, ...claim } = edge;
        const proof = await readKnowledgeUse(ctx, verification, 'teaching');
        if (!matchingKnowledgeEdgeEvidence(proof, claim)) return false;
        for (const use of edge.sourceUses) await readKnowledgeUse(ctx, use, 'teaching');
      }
      if (edge.from.blockId || edge.to.blockId) await verifyKnowledgeEdge(ctx, edge);
      for (const use of edge.sourceUses) {
        if (questionIds.has(use.id)) await rebindQuestionUse(ctx, use);
        else if (knowledgeUseKey(use) !== knowledgeUseKey(edge.to.sourceUse)) {
          await readKnowledgeUse(ctx, use, 'teaching');
        }
      }
      await ctx.read.fact(edge.to.sourceUse.id, { mode: 'following' });
      return true;
    });
    if (live) edges.push({ fact, edge });
  }
  const concepts = new Map<string, KnowledgeSourceUse>();
  for (const { fact, edge } of edges) {
    const { from, to } = edge;
    if (edge.kind !== 'targets_concept' || !questionIds.has(from.sourceUse.id)) continue;
    if (edge.scope === intakeConceptScope && (from.blockId || to.blockId || edge.sourceUses.length !== 2 ||
        fact.ref.id !== await intakeQuestionConceptEdgeId(from.sourceUse.id, to.sourceUse.id))) continue;
    concepts.set(knowledgeUseKey(to.sourceUse), to.sourceUse);
  }
  return { edges, concepts };
}

async function checkGraphSources(read: AssetReadContext['read'], fact: FactSnapshot) {
  if (fact.type === assetType) {
    const asset = parseAsset(fact.value);
    // Basis witnesses may lag behind a monotonic pure-widening grant chain on the source.
    const grantOnly = async (id: FactId, before: Revision, after: Revision, epoch: string) => {
      try {
        const pinned = await read.fact(id, { mode: 'pinned', rev: before });
        if (pinned.ref.id !== id || pinned.ref.rev !== before) return false;
        const widened = await isPurposeWidenedContinuation(read, pinned, epoch);
        return widened?.ref.rev === after;
      } catch {
        return false;
      }
    };
    await checkQuestionTeachingSources(read, asset, grantOnly);
    return asset;
  }
  if (fact.type === workspaceEntryType) {
    // Start at the entry so the shared checker follows its untyped revision witnesses.
    const { ref: { id, rev }, accessEpoch: epoch, type } = fact;
    await checkQuestionTeachingSources(read, { basis: [{ id, rev, epoch, type }] });
  }
  return undefined;
}

async function writeIntakeQuestionGraph(
  ctx: AssetReadContext, question: FactSnapshot, edgeIds: readonly FactId[], step: IntakeGraphStep,
): Promise<readonly FactWrite[]> {
  const { read } = ctx;
  if (!teaching(question) || knowledgeEndpointKind(question) !== 'question') return [];
  const asset = await checkGraphSources(read, question);
  const shared = asset && await intakeSharedParentSources(read, question);
  const basis = asset?.basis?.find(w => w.type === materialType);
  const material = shared?.material ?? (basis && await openIntakeMaterial(read, basis));
  if ((shared && !teaching(shared.parent)) || (material && !teaching(material))) return [];
  const questionIds = new Set([question.ref.id]);
  if (shared) questionIds.add(shared.parent.ref.id);
  const { edges, concepts } = await readIntakeGraph(ctx, questionIds, edgeIds, Boolean(shared));
  const ownedConcepts = new Set<FactId>();
  const writes: FactWrite[] = [];
  for (const use of concepts.values()) {
    const { id } = use;
    if (ownedConcepts.has(id)) continue;
    const opened = await available(() => openConcept(ctx, use, material));
    if (!opened) continue;
    ownedConcepts.add(id);
    const { current, rebound, bound } = opened;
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
    if (edge.kind === 'targets_concept' && !ownedConcepts.has(edge.to.sourceUse.id)) continue;
    if (!questionIds.has(edge.from.sourceUse.id) || (step === 'teach_edges' && teaching(fact))) continue;
    const replacements = await available(async () => {
      const uses = new Map<string, KnowledgeSourceUse>();
      for (const use of edge.sourceUses) {
        let next = use;
        if (questionIds.has(use.id)) next = await rebindQuestionUse(ctx, use);
        else if (ownedConcepts.has(use.id)) {
          const opened = await openConcept(ctx, use, material);
          if (!opened) throw new KnowledgeEdgeBasisError();
          next = sourceUseOf(opened.current);
        } else await readKnowledgeUse(ctx, use);
        uses.set(knowledgeUseKey(use), next);
      }
      return uses;
    });
    if (!replacements) continue;
    const changed = [...replacements].some(([key, use]) => key !== knowledgeUseKey(use));
    if (step === 'rebind_edges' && changed && !edge.verification) {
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
        await checkGraphSources(teachingCtx.read, source);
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
    if (question.ref.rev !== expectedRev) throw contentRevisionConflict('题目基版已变化。', 'question_revision_conflict');
    const read = unheldSourceRead(ctx.read);
    if (await isFactMemoryHeld(ctx.read, id)) return [];
    return await available(() => writeIntakeQuestionGraph({ ...ctx, read }, question, edgeIds, step)) ?? [];
  },
});
