import type { FactId, FactRef, FactSnapshot, Json, ReadContext } from '@mangekyo/kernel';
import { assetType, type AssetReadContext } from './views/asset-contract.ts';
import {
  canUseDistinguishingVariant, knowledgeEndpointKind, knowledgeUseKey, walkKnowledgeEdges,
  type KnowledgeEdge, type KnowledgeEndpoint,
} from './views/knowledge-edge.ts';
import { isKnowledgeUnavailable } from './views/knowledge-reads.ts';
import { openQuestionForRelease } from './views/question-release.ts';

type QuestionRef = Pick<FactRef, 'id' | 'rev'>;
type QuestionWitness = FactRef & Pick<FactSnapshot, 'accessEpoch'>;

export type CorrectionMicroVariantAccess = {
  readonly learner: FactRef['learner']; readonly purpose: string; readonly recipient: string;
  readonly releaseUses: readonly string[]; readonly read: Pick<ReadContext, 'fact' | 'slot'>;
  readonly readExposure: (query: {
    readonly candidate: FactRef; readonly archetype: FactRef; readonly familyId: string;
  }) => Promise<{ readonly kind: 'unexposed' | 'exposed' | 'unknown' }>;
  readonly isUnavailable: (error: unknown) => boolean;
};

const matchesQuestion = (endpoint: KnowledgeEndpoint, question: KnowledgeEndpoint) =>
  endpoint.kind === 'question' && endpoint.blockId === undefined &&
  knowledgeUseKey(endpoint.sourceUse) === knowledgeUseKey(question.sourceUse);

async function readArchetype(
  ctx: AssetReadContext, root: KnowledgeEndpoint, edgeIds: readonly FactId[], unavailable: (error: unknown) => boolean,
) {
  const { paths } = await walkKnowledgeEdges(ctx, {
    root, edgeIds, mode: 'following', hops: 1, direction: 'outbound', unavailable,
    acceptEdge: edge => edge.kind === 'instance_of' && edge.to.blockId === undefined && matchesQuestion(edge.from, root),
  });
  return paths.length === 1 ? paths[0]?.endpoint.sourceUse : undefined;
}

class ReleaseReadFailure extends Error {}

async function releaseCurrent(access: CorrectionMicroVariantAccess, question: QuestionRef & Pick<FactSnapshot, 'accessEpoch'>) {
  const read = async <T>(run: () => Promise<T>) => {
    try {
      return await run();
    } catch (cause) {
      throw new ReleaseReadFailure('题目发放读取失败。', { cause });
    }
  };
  try {
    let currentEpoch: FactSnapshot['accessEpoch'] | undefined;
    const released = await openQuestionForRelease({
      async fact<Value = Json>(...args: Parameters<ReadContext['fact']>) {
        const [id, options] = args;
        const fact = await read(() => access.read.fact<Value>(id, options));
        if (id === question.id && options.mode === 'following') currentEpoch = fact.accessEpoch;
        return fact;
      },
      slot: (ref, options) => read(() => access.read.slot(ref, options)),
    }, question.id, ['teaching', access.purpose, ...access.releaseUses]);
    if (released.ref.learner === access.learner && released.ref.id === question.id &&
        released.ref.rev === question.rev && currentEpoch === question.accessEpoch) {
      return { id: question.id, rev: question.rev };
    }
    return undefined;
  } catch (error) {
    if (error instanceof ReleaseReadFailure) throw error.cause;
    if (!(error instanceof Error)) throw error;
    return undefined;
  }
}

export async function readCorrectionMicroVariant(access: CorrectionMicroVariantAccess, input: {
  readonly source: QuestionWitness; readonly variantEdgeIds: readonly FactId[]; readonly archetypeEdgeIds: readonly FactId[];
}): Promise<QuestionRef | undefined> {
  return readUnexposedArchetypeVariant(access, input,
    edge => canUseDistinguishingVariant(edge, input.source.id, 'solution_seen', 'numbers_only'));
}

export async function readUnexposedArchetypeVariant(
  access: CorrectionMicroVariantAccess,
  input: Parameters<typeof readCorrectionMicroVariant>[1],
  acceptVariant: (edge: KnowledgeEdge) => boolean,
  acceptCurrent?: (question: QuestionWitness) => Promise<boolean>,
): Promise<QuestionRef | undefined> {
  const { source, variantEdgeIds, archetypeEdgeIds } = input;
  if (source.learner !== access.learner || !access.purpose.trim() || !access.recipient.trim() ||
      !access.releaseUses.length || !variantEdgeIds.length || !archetypeEdgeIds.length) return;
  const unavailable = (error: unknown) => isKnowledgeUnavailable(access, error);
  const opened = new Map<string, Promise<FactSnapshot>>();
  const graph: AssetReadContext = {
    learner: access.learner,
    read: {
      fact(id, options) {
        const key = `${id}:${options.mode === 'pinned' ? options.rev : 'following'}`;
        let pending = opened.get(key);
        if (!pending) {
          pending = access.read.fact(id, options);
          opened.set(key, pending);
        }
        return pending;
      },
    },
  };
  try {
    const fact = await graph.read.fact(source.id, { mode: 'pinned', rev: source.rev });
    if (fact.type !== assetType || knowledgeEndpointKind(fact) !== 'question' ||
        fact.accessEpoch !== source.accessEpoch || fact.ref.learner !== source.learner ||
        fact.ref.id !== source.id || fact.ref.rev !== source.rev) return;
    const root = { kind: 'question' as const, sourceUse: { id: source.id, rev: source.rev, accessEpoch: fact.accessEpoch } };
    const { paths } = await walkKnowledgeEdges(graph, {
      root, edgeIds: variantEdgeIds, mode: 'pinned', hops: 1, uniquePaths: true, unavailable,
      acceptEdge: edge => edge.kind === 'variant_of' && edge.from.blockId === undefined && edge.to.blockId === undefined &&
        (matchesQuestion(edge.from, root) || matchesQuestion(edge.to, root)),
    });
    if (!paths.length) return;
    const archetype = await readArchetype(graph, root, archetypeEdgeIds, unavailable);
    if (!archetype) return;
    const candidates = paths.sort((a, b) =>
      a.endpoint.sourceUse.id.localeCompare(b.endpoint.sourceUse.id) || a.endpoint.sourceUse.rev - b.endpoint.sourceUse.rev);
    for (const { endpoint, edge } of candidates) {
      const { id, rev, accessEpoch } = endpoint.sourceUse;
      if (id === source.id || !edge.variant || !acceptVariant(edge)) continue;
      try {
        const candidateArchetype = await readArchetype(graph, endpoint, archetypeEdgeIds, unavailable);
        if (!candidateArchetype || knowledgeUseKey(candidateArchetype) !== knowledgeUseKey(archetype)) continue;
        const question = await releaseCurrent(access, { id, rev, accessEpoch });
        if (!question) continue;
        const candidate = { learner: access.learner, ...question };
        if (acceptCurrent && !await acceptCurrent({ ...candidate, accessEpoch })) continue;
        const exposure = await access.readExposure({
          candidate, archetype: { learner: access.learner, id: archetype.id, rev: archetype.rev }, familyId: edge.variant.familyId,
        });
        if (exposure.kind === 'unexposed') return question;
      } catch (error) {
        if (!unavailable(error)) throw error;
      }
    }
  } catch (error) {
    if (!unavailable(error)) throw error;
  }
  return undefined;
}
