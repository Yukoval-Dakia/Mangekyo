import {
  FactNotFoundError, factId, type BusWitness, type FactId, type FactSnapshot, type Json, type ReadContext, type Tick,
} from '@mangekyo/kernel';
import { assessmentRelease, type AssessmentRelease, type AssessmentRevisionRef } from './assessment.ts';
import { AssetBasisError, assetType, checkQuestionTeachingSources, checkTextbookBasis, questionAsset, type AssetReadContext } from './asset-contract.ts';
import {
  KnowledgeEdgeBasisError, knowledgeEndpointKind, knowledgeUseKey, openKnowledgeEdgeRevision, readKnowledgeUse,
  walkKnowledgeEdges, workspaceEntryType, type KnowledgeEdge, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import { hasPurpose, isPlainObject } from './parse.ts';
import { projectQuestionPrompt } from '../question-verification.ts';

/** The host binds read to one snapshot, the actual recipient, and the requested purpose. */
export type KnowledgeReadAccess = AssetReadContext & {
  readonly purpose: string;
  readonly recipient: string;
  readonly isUnavailable: (error: unknown) => boolean;
  readonly reopenLegacyQuestion?: (use: KnowledgeSourceUse) => Promise<boolean>;
};

export type ProofDependencyAccess = {
  readonly dependenciesFor?: (witness: BusWitness) => readonly BusWitness[];
};

type CandidateSet = { readonly edgeIds: readonly FactId[]; readonly complete: boolean };

export const isKnowledgeUnavailable = (access: Pick<KnowledgeReadAccess, 'isUnavailable'>, error: unknown): boolean =>
  error instanceof FactNotFoundError || error instanceof KnowledgeEdgeBasisError ||
  error instanceof AssetBasisError || access.isUnavailable(error);

export const validPurposes = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.length > 0 &&
  value.every(item => typeof item === 'string' && item.isWellFormed() && item.trim().length > 0);

function normalizeWitness(input: unknown): BusWitness | undefined {
  if (!isPlainObject(input)) return undefined;
  let id: FactId;
  try {
    id = factId(input.id as string);
  } catch {
    return undefined;
  }
  if (typeof input.learner !== 'string' || !input.learner.trim() ||
      typeof input.rev !== 'number' || !Number.isSafeInteger(input.rev) || input.rev < 1 ||
      typeof input.type !== 'string' || !input.type.trim() ||
      (input.mode !== 'pinned' && input.mode !== 'following') ||
      typeof input.accessEpoch !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(input.accessEpoch)) return undefined;
  return {
    learner: input.learner as BusWitness['learner'], id, rev: input.rev as BusWitness['rev'],
    type: input.type, mode: input.mode, accessEpoch: input.accessEpoch as Tick,
  };
}

export function proofReader(access: KnowledgeReadAccess & ProofDependencyAccess, strict = false) {
  const cache = new Map<string, Promise<{ readonly fact: FactSnapshot; readonly proofs: readonly BusWitness[] }>>();
  return (witnesses: Map<string, BusWitness>) => ({
    async fact<Value = Json>(id: FactId, options: Parameters<ReadContext['fact']>[1]): Promise<FactSnapshot<Value>> {
      const scoped = strict && options.mode === 'pinned'
        ? { ...options, requirePurpose: options.requirePurpose ?? access.purpose }
        : options;
      const key = JSON.stringify([id, scoped.mode, scoped.mode === 'pinned' ? [scoped.rev, scoped.requirePurpose] : null]);
      let pending = cache.get(key);
      if (!pending) {
        pending = access.read.fact(id, scoped).then(fact => {
          const rawWitness = { ...fact?.ref, type: fact?.type, accessEpoch: fact?.accessEpoch, mode: scoped.mode };
          if (!strict) {
            const witness = rawWitness as BusWitness;
            return { fact, proofs: [witness, ...(access.dependenciesFor?.(witness) ?? [])] };
          }
          if (!fact?.ref || fact.ref.learner !== access.learner ||
              !validPurposes(fact.purpose) || !hasPurpose(fact.purpose, access.purpose)) {
            throw new KnowledgeEdgeBasisError('事实用途或归属未获授权。');
          }
          const witness = normalizeWitness(rawWitness);
          if (!witness) throw new KnowledgeEdgeBasisError('事实证明字段不完整。');
          const rawDeps = access.dependenciesFor?.(witness);
          const deps = Array.isArray(rawDeps) ? rawDeps.map(normalizeWitness).filter((item): item is BusWitness => item !== undefined) : [];
          return { fact, proofs: [witness, ...deps] };
        });
        cache.set(key, pending);
      }
      const { fact, proofs } = await pending;
      for (const proof of proofs) witnesses.set(`${knowledgeUseKey(proof)}:${proof.type}:${proof.mode}`, proof);
      return fact as FactSnapshot<Value>;
    },
  });
}

const bound = (access: KnowledgeReadAccess) => Boolean(access.purpose.trim() && access.recipient.trim());
const whole = (edge: KnowledgeEdge) => edge.from.blockId === undefined && edge.to.blockId === undefined;

export async function openKnowledgeQuestion(access: KnowledgeReadAccess, use: KnowledgeSourceUse) {
  const fact = await readKnowledgeUse(access, use);
  if (knowledgeEndpointKind(fact) !== 'question') return undefined;
  if (fact.type === assetType) {
    await checkTextbookBasis(access.read, questionAsset(fact.value).basis ?? []);
    return fact;
  }
  return fact.type === workspaceEntryType && await access.reopenLegacyQuestion?.(use) ? fact : undefined;
}

export async function readArchetypeCoverage(
  access: KnowledgeReadAccess,
  input: {
    readonly archetype: KnowledgeSourceUse; readonly scope: string;
    readonly memberships: CandidateSet; readonly variants: CandidateSet;
  },
  readOrigin: (question: KnowledgeSourceUse) =>
    Promise<{ readonly kind: 'original'; readonly key: string } | { readonly kind: 'non-paper' } | undefined>,
) {
  const { archetype, memberships, variants } = input;
  const scope = input.scope.trim();
  if (!bound(access) || !scope || !memberships.complete || !variants.complete ||
      memberships.edgeIds.length > 128 || variants.edgeIds.length > 128) return;
  try {
    if ((await readKnowledgeUse(access, archetype)).type !== assetType) return;
    const graph = await walkKnowledgeEdges(access, {
      root: { kind: 'archetype', sourceUse: archetype }, edgeIds: memberships.edgeIds,
      mode: 'following', direction: 'inbound', hops: 1,
      acceptEdge: edge => edge.kind === 'instance_of' && edge.scope === scope && whole(edge),
    });
    const originals = new Map<string, string>();
    for (const { endpoint } of graph.paths) {
      const use = endpoint.sourceUse;
      if (!await openKnowledgeQuestion(access, use)) return;
      const origin = await readOrigin(use);
      if (!origin || (origin.kind === 'original' && !origin.key.trim())) return;
      if (origin.kind === 'original') originals.set(knowledgeUseKey(use), origin.key);
    }
    const dimensions = new Map<string, KnowledgeSourceUse>();
    for (const id of new Set(variants.edgeIds)) {
      const { edge, snapshot } = await openKnowledgeEdgeRevision(access, id, { mode: 'following' });
      if (edge.kind !== 'variant_of' || edge.scope !== scope || !edge.variant || !whole(edge)) continue;
      const from = originals.get(knowledgeUseKey(edge.from.sourceUse));
      const to = originals.get(knowledgeUseKey(edge.to.sourceUse));
      if (!from || !to || from === to) continue;
      for (const dimension of edge.variant.changed) {
        const name = dimension.trim();
        if (!dimensions.has(name)) dimensions.set(name, { id: snapshot.ref.id, rev: snapshot.ref.rev, accessEpoch: snapshot.accessEpoch });
      }
    }
    return {
      archetype: graph.root.sourceUse,
      coveredQuestionCount: new Set(originals.values()).size,
      variationDimensions: [...dimensions].map(([dimension, evidence]) => ({ dimension, evidence })),
    };
  } catch (error) {
    if (!isKnowledgeUnavailable(access, error)) throw error;
    return undefined;
  }
}

export async function readFrozenGradeQuestion(
  access: KnowledgeReadAccess,
  input: { readonly question: KnowledgeSourceUse; readonly release: AssessmentRevisionRef; readonly itemId: string },
  reopenPublishedRelease: (ref: AssessmentRevisionRef) => Promise<AssessmentRelease | undefined>,
) {
  if (!bound(access)) return;
  try {
    const published = await reopenPublishedRelease(input.release);
    if (!published) return;
    const { releaseRef, items } = assessmentRelease(published);
    if (releaseRef.id !== input.release.id || releaseRef.rev !== input.release.rev) return;
    const item = items.find(({ itemId }) => itemId === input.itemId);
    if (item?.promptRef?.id !== input.question.id || item.promptRef.rev !== input.question.rev) return;
    const question = await readKnowledgeUse(access, input.question, 'teaching');
    if (question.type !== assetType || knowledgeEndpointKind(question) !== 'question') return;
    const asset = questionAsset(question.value);
    await checkQuestionTeachingSources(access.read, asset);
    const prompt = await projectQuestionPrompt(access.read, asset, item.slots);
    if (prompt.kind !== 'ready') return;
    return { question: input.question, prompt: prompt.content, releaseRef, item };
  } catch (error) {
    if (!isKnowledgeUnavailable(access, error)) throw error;
    return undefined;
  }
}
