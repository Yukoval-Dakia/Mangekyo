import type { BusWitness, FactId, FactRef, FactSnapshot, Tick } from '@mangekyo/kernel';
import {
  assetType, checkTextbookBasis, frozenBankQuestionBasis, locateTextbookBlock, parseAsset,
  textbookPageFrom, textbookPageType, verifyAssetBlockReference,
} from './asset-contract.ts';
import { readUnexposedArchetypeVariant, type CorrectionMicroVariantAccess, type ReadVariantExposure } from './correction-micro-variant.ts';
import {
  canUseDistinguishingVariant, knowledgeEndpointKind, knowledgeUseKey, openKnowledgeWalkEdge,
  openKnowledgeWalkRoot, readKnowledgeUse, walkKnowledgeEdges,
  type KnowledgeEdge, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import {
  isKnowledgeUnavailable, openKnowledgeQuestion, proofReader, type KnowledgeReadAccess, type ProofDependencyAccess,
} from './knowledge-reads.ts';
import { list, record, sourceUseOf } from './parse.ts';

export { proofReader } from './knowledge-reads.ts';

export type TextbookPulseEdgeSet = { readonly complete: boolean; readonly edgeIds: readonly FactId[] };
export type TextbookPulseBlock = KnowledgeSourceUse & { readonly blockId: string };
type QuestionWitness = FactRef & Pick<FactSnapshot, 'accessEpoch'>;
type BlockAccess = KnowledgeReadAccess & ProofDependencyAccess;
type TextbookBlockAccess = BlockAccess & { readonly preloadFollowingEdges?: (ids: readonly FactId[]) => Promise<void> };
export type TextbookPulseBlockProof = {
  readonly blockId: string;
  readonly page: BusWitness;
  readonly basis: readonly BusWitness[];
  readonly concepts: readonly { readonly conceptId: FactId; readonly edge: BusWitness; readonly basis: readonly BusWitness[] }[];
};
type ConceptQuestions = { readonly conceptId: FactId; readonly targetEdges: TextbookPulseEdgeSet };
export type TextbookPulseObservation = {
  readonly conceptIds: readonly FactId[];
  readonly question: KnowledgeSourceUse;
  readonly itemId: string;
  readonly submissionAccessEpoch: Tick;
  readonly observation: {
    readonly submission: Pick<FactRef, 'id' | 'rev'>;
    readonly admittedAt: Tick;
    readonly submittedAt: string;
    readonly result: 'correct' | 'incorrect' | 'unknown';
    readonly exposure: { readonly kind: 'independent' | 'exposed' | 'unknown' };
  };
  readonly process: { readonly helpLevel: string };
  readonly priorStable?: { readonly conceptIds: readonly FactId[]; readonly basis: readonly [BusWitness, ...BusWitness[]] };
};
type TrackPulseFacts = (facts: readonly BusWitness[]) => void;

const usable = (access: KnowledgeReadAccess, edges: TextbookPulseEdgeSet) =>
  Boolean(access.purpose.trim() && access.recipient.trim() && edges.complete && edges.edgeIds.length <= 128);
const followingWitness = (fact: FactSnapshot): BusWitness => ({
  ...fact.ref,
  type: fact.type,
  accessEpoch: fact.accessEpoch,
  mode: 'following',
});

export const isTextbookLinkKind = (kind?: string) => kind === 'explains' || kind === 'maps_to_chapter';

export function chapterConceptPair<E extends { kind?: string; sourceUse?: { id?: string } }>(
  edge: { kind?: string; from?: E; to?: E } | null | undefined, page: string,
) {
  if (!edge || !isTextbookLinkKind(edge.kind)) return;
  const [chapter, concept] = edge.from?.kind === 'chapter' ? [edge.from, edge.to] : [edge.to, edge.from];
  return chapter?.kind === 'chapter' && chapter.sourceUse?.id === page && concept?.kind === 'concept'
    ? { chapter, concept } : undefined;
}

export async function openCurrentTextbookBlock(access: KnowledgeReadAccess, block: TextbookPulseBlock) {
  const current = await access.read.fact(block.id, { mode: 'following' });
  if (current.ref.learner !== access.learner || knowledgeUseKey(sourceUseOf(current)) !== knowledgeUseKey(block)) return;
  const page =
    current.type === textbookPageType ? textbookPageFrom(current) : current.type === assetType ? parseAsset(current.value) : undefined;
  if (!page || knowledgeEndpointKind(current) !== 'chapter' || ('archived' in page && page.archived)) return;
  const location = locateTextbookBlock(page.blocks, block.blockId);
  if (!location) return;
  await checkTextbookBasis(access.read, page.basis ?? []);
  await verifyAssetBlockReference(access, location.block.body);
  return { current, body: location.block.body };
}

/** 整章依据只供摘要使用。重开来源后只接受当前版或逐跳证明用途扩大的当前见证。 */
export async function readTextbookChapterConcepts(
  access: TextbookBlockAccess, page: KnowledgeSourceUse, edges: TextbookPulseEdgeSet,
) {
  const concepts = new Set<FactId>();
  if (!usable(access, edges)) return [];
  await access.preloadFollowingEdges?.(edges.edgeIds);
  for (const id of edges.edgeIds) {
    try {
      const opened = await openKnowledgeWalkEdge(access, id, {
        mode: 'following', classifyMalformed: true,
        acceptEdge: edge => {
          const pair = chapterConceptPair(edge, page.id);
          return !!pair && !pair.chapter.blockId && !pair.concept.blockId;
        },
      });
      if (!opened) continue;
      const pair = chapterConceptPair(opened.projected, page.id)!;
      const witnessed = (use: KnowledgeSourceUse) =>
        opened.basis.some(fact => knowledgeUseKey(sourceUseOf(fact)) === knowledgeUseKey(use));
      if (witnessed(page) && witnessed(pair.concept.sourceUse)) concepts.add(pair.concept.sourceUse.id);
    } catch (error) {
      if (!isKnowledgeUnavailable(access, error)) throw error;
    }
  }
  return [...concepts];
}

/** Enumerate current `explains` and `maps_to_chapter` edges touching this exact block witness. */
export async function readTextbookBlockConcepts(
  access: TextbookBlockAccess,
  { block, edges }: { readonly block: TextbookPulseBlock; readonly edges: TextbookPulseEdgeSet },
  onProof?: (proof: TextbookPulseBlockProof) => void,
) {
  if (!usable(access, edges)) return;
  try {
    const [scopedRead, blockProof] = [proofReader(access), new Map<string, BusWitness>()];
    const opened = await openCurrentTextbookBlock({ ...access, read: scopedRead(blockProof) }, block);
    if (!opened) return;
    const edgeIds = [...new Set(edges.edgeIds)].sort();
    if (edgeIds.length > 1) await access.preloadFollowingEdges?.(edgeIds);
    const root = { kind: 'chapter', sourceUse: block, blockId: block.blockId } as const;
    const acceptEdge = (edge: KnowledgeEdge) => {
      const pair = chapterConceptPair(edge, block.id);
      return !!pair && pair.chapter.blockId === block.blockId && pair.concept.blockId === undefined &&
        knowledgeUseKey(pair.chapter.sourceUse) === knowledgeUseKey(block);
    };
    const links: TextbookPulseBlockProof['concepts'][number][] = [];
    let [rootProof, incomplete]: [Map<string, BusWitness> | undefined, boolean] = [undefined, false];
    for (const id of edgeIds) {
      const proof = new Map<string, BusWitness>();
      const read = scopedRead(proof);
      try {
        await read.fact(id, { mode: 'following' });
      } catch (error) {
        if (!isKnowledgeUnavailable(access, error)) throw error;
        continue;
      }
      if (!rootProof) {
        rootProof = new Map();
        await openKnowledgeWalkRoot({ ...access, read: scopedRead(rootProof) }, root, 'following');
      }
      for (const [k, witness] of rootProof) proof.set(k, witness);
      try {
        const edgeOpened = await openKnowledgeWalkEdge({ ...access, read }, id, { mode: 'following', acceptEdge, classifyMalformed: true });
        if (!edgeOpened) continue;
        const {
          fact,
          projected: { from, to },
        } = edgeOpened;
        links.push({
          conceptId: (from.kind === 'concept' ? from : to).sourceUse.id,
          edge: followingWitness(fact),
          basis: [...proof.values()],
        });
      } catch (error) {
        if (!isKnowledgeUnavailable(access, error)) throw error;
        incomplete = true;
      }
    }
    if (incomplete && !links.length) return;
    onProof?.({ blockId: block.blockId, page: followingWitness(opened.current), basis: [...blockProof.values()], concepts: links });
    return {
      block: { ...sourceUseOf(opened.current), blockId: block.blockId },
      conceptIds: [...new Set(links.map(({ conceptId }) => conceptId))].sort(),
    };
  } catch (error) {
    if (!isKnowledgeUnavailable(access, error)) throw error;
  }
  return undefined;
}

async function conceptQuestions(access: KnowledgeReadAccess, { conceptId, targetEdges }: ConceptQuestions) {
  if (!usable(access, targetEdges)) return;
  const concept = await access.read.fact(conceptId, { mode: 'following' });
  if (concept.ref.learner !== access.learner || concept.ref.id !== conceptId || knowledgeEndpointKind(concept) !== 'concept') return;
  const { paths, root } = await walkKnowledgeEdges(access, {
    root: { kind: 'concept', sourceUse: sourceUseOf(concept) },
    edgeIds: targetEdges.edgeIds,
    mode: 'following',
    hops: 1,
    direction: 'inbound',
    acceptEdge: ({ kind, from, to }) => kind === 'targets_concept' && from.blockId === undefined && to.blockId === undefined,
  });
  return root.sourceUse.id === conceptId ? paths.map(({ endpoint }) => endpoint.sourceUse) : undefined;
}

function pulseSignal({ observation, process }: TextbookPulseObservation, time: number, since: number) {
  if (observation.result === 'incorrect' && time >= since) return 'recent-error';
  if (observation.result === 'correct' && observation.exposure.kind === 'independent' && process.helpLevel === 'independent')
    return 'independent-correct';
  return undefined;
}

async function reopenPulseItem(access: BlockAccess, { itemId, question, observation, submissionAccessEpoch }: TextbookPulseObservation) {
  const submission = await readKnowledgeUse(access, { ...observation.submission, accessEpoch: submissionAccessEpoch });
  if (submission.type !== 'activity.workbookAttempt' && submission.type !== 'activity.retentionPosttestSubmission') return;
  const value = record(submission.value);
  const item = list(record(value.paper).questions).map(record).find(item => item.id === itemId);
  if (!item?.sourceQuestionRef || value.submittedAt !== observation.submittedAt) return;
  const ref = record(item.sourceQuestionRef);
  if (ref.id !== question.id || ref.rev !== question.rev) return;
  if (item.kind === 'bank') {
    if (item.sourceAccessEpoch !== question.accessEpoch) return;
    await checkTextbookBasis(access.read, frozenBankQuestionBasis(item));
  }
  return { submission, kind: item.kind };
}

async function reopenStability(
  access: BlockAccess,
  conceptId: FactId,
  question: KnowledgeSourceUse,
  submission: FactSnapshot,
  proof: TextbookPulseObservation['priorStable'],
) {
  if (
    !proof?.conceptIds.includes(conceptId) ||
    !proof.basis.some(r => r.id === conceptId) ||
    !proof.basis.some(r => knowledgeUseKey(r) === knowledgeUseKey(question)) ||
    !proof.basis.some(r => knowledgeUseKey(r) === knowledgeUseKey(sourceUseOf(submission))) ||
    !proof.basis.some(r => r.type === 'activity.retentionPosttest') ||
    new Set(
      proof.basis.filter(r => r.type === 'activity.workbookAttempt' || r.type === 'activity.retentionPosttestSubmission').map(r => r.id),
    ).size < 2
  )
    return false;
  for (const w of proof.basis) {
    const fact = await access.read.fact(w.id, w.mode === 'pinned' ? { mode: 'pinned', rev: w.rev } : { mode: 'following' });
    if (
      w.learner !== access.learner ||
      fact.ref.learner !== w.learner ||
      fact.type !== w.type ||
      knowledgeUseKey(sourceUseOf(fact)) !== knowledgeUseKey(w)
    )
      return false;
  }
  return true;
}

/** Feed authorized Activity observations and their exact frozen item witnesses. */
export async function readTextbookPulseHistory(
  access: BlockAccess,
  input: ConceptQuestions & {
    readonly asOf: string;
    readonly recentErrorSince: string;
    readonly activity: { readonly complete: boolean; readonly observations: readonly TextbookPulseObservation[] };
  },
  onProof?: TrackPulseFacts,
) {
  const [asOf, since] = [Date.parse(input.asOf), Date.parse(input.recentErrorSince)];
  const { activity, conceptId } = input;
  if (!activity.complete || activity.observations.length > 128) return;
  if (!Number.isFinite(asOf) || !Number.isFinite(since) || since > asOf) return;
  const proof = new Map<string, BusWitness>();
  const scoped = { ...access, read: proofReader(access)(proof) };
  try {
    const questions = await conceptQuestions(scoped, input);
    if (!questions?.length) return;
    const linked = new Set(questions.map(knowledgeUseKey));
    const evidence = activity.observations
      .flatMap(row => {
        const time = Date.parse(row.observation.submittedAt);
        if (!row.conceptIds.includes(conceptId) || !linked.has(knowledgeUseKey(row.question))) return [];
        if (!Number.isFinite(time) || time > asOf) return [];
        return [{ row, time, tick: BigInt(row.observation.admittedAt) }];
      })
      .sort((a, b) => b.time - a.time || (a.tick < b.tick ? 1 : a.tick > b.tick ? -1 : 0));
    const latest = new Set<FactId>();
    let stable: KnowledgeSourceUse | undefined;
    for (const { row, time } of evidence) {
      const { question, priorStable } = row;
      if (latest.has(question.id)) continue;
      const signal = pulseSignal(row, time, since);
      const item = await reopenPulseItem(scoped, row);
      if (!item) continue;
      latest.add(question.id);
      if (!signal || (signal === 'independent-correct' && stable)) continue;
      const fact = await openKnowledgeQuestion(scoped, question);
      if (!fact) continue;
      if (signal === 'recent-error') {
        if (item.kind !== 'bank') continue;
        onProof?.([...proof.values()]);
        return { kind: 'recent-error' as const, question: sourceUseOf(fact) };
      }
      if (await reopenStability(scoped, conceptId, question, item.submission, priorStable)) stable = sourceUseOf(fact);
    }
    if (stable) {
      onProof?.([...proof.values()]);
      return { kind: 'past-stable' as const, question: stable };
    }
  } catch (error) {
    if (!isKnowledgeUnavailable(access, error)) throw error;
  }
  return undefined;
}

export type TextbookPulseQuestionAccess = CorrectionMicroVariantAccess & ProofDependencyAccess;
export type ReadPulseDuration = (question: QuestionWitness) =>
  Promise<{ readonly question: QuestionWitness; readonly upperMs: number } | undefined>;

export async function readTextbookPulseQuestion(
  access: TextbookPulseQuestionAccess,
  input: ConceptQuestions & {
    readonly source?: QuestionWitness;
    readonly excludeQuestionId?: FactId;
    readonly complete: boolean;
    readonly variantEdgeIds: readonly FactId[];
    readonly archetypeEdgeIds: readonly FactId[];
  },
  readExposure: ReadVariantExposure,
  readDuration: ReadPulseDuration,
  onProof?: TrackPulseFacts,
) {
  if (
    !input.complete ||
    input.variantEdgeIds.length > 128 ||
    input.archetypeEdgeIds.length > 128 ||
    (input.source && input.source.learner !== access.learner)
  )
    return;
  const proof = new Map<string, BusWitness>();
  const scoped = { ...access, read: { ...access.read, ...proofReader(access)(proof) }, releaseUses: ['practice', ...access.releaseUses] };
  try {
    const roots = (await conceptQuestions(scoped, input))?.filter(
      q => !input.source || knowledgeUseKey(q) === knowledgeUseKey(input.source),
    );
    if (!roots || roots.length > 8) return;
    for (const question of roots.sort((a, b) => knowledgeUseKey(a).localeCompare(knowledgeUseKey(b)))) {
      const source = { learner: access.learner, ...question };
      const candidate = await readUnexposedArchetypeVariant(
        scoped,
        { ...input, source },
        readExposure,
        edge => {
          const relation = edge.variant?.relation;
          if (relation === 'numbers_only' || relation === 'single_condition')
            return canUseDistinguishingVariant(edge, source.id, 'solution_seen', relation);
          return (
            (relation === 'same_source' || relation === 'translation' || relation === 'representation_transfer') &&
            edge.variant?.spoilsNext === 'none'
          );
        },
        async witness => {
          if (witness.id === input.excludeQuestionId) return false;
          const d = await readDuration(witness);
          return Boolean(
            d &&
              d.question.learner === access.learner &&
              knowledgeUseKey(d.question) === knowledgeUseKey(witness) &&
              Number.isSafeInteger(d.upperMs) &&
              d.upperMs > 0 &&
              d.upperMs <= 120_000,
          );
        },
      );
      if (candidate) {
        onProof?.([...proof.values()]);
        return candidate;
      }
    }
  } catch (error) {
    if (!isKnowledgeUnavailable(access, error)) throw error;
  }
  return undefined;
}
