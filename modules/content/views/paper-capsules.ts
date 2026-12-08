import type { FactId, LearnerId, Revision } from '@mangekyo/kernel';
import { assetType, checkTextbookBasis, openAssetReference, questionAsset, type AssetReadContext } from './asset-contract.ts';
import { openKnowledgeEntity } from './knowledge-entity.ts';
import {
  knowledgeEndpointKind, knowledgeUseKey, readKnowledgeUse, walkKnowledgeEdges, workspaceEntryType,
  type KnowledgeEdge, type KnowledgeEndpoint, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import { isKnowledgeUnavailable } from './knowledge-reads.ts';
import { isPlainObject } from './parse.ts';

type FrozenQuestionRef = { readonly id: FactId; readonly rev: Revision };
type CapsuleKind = 'external-block' | 'archetype';
type Trail = readonly { readonly edge: KnowledgeSourceUse; readonly endpoint: KnowledgeEndpoint }[];

export type PaperCapsuleBinding = {
  readonly version: 1; readonly learner: LearnerId; readonly purpose: string; readonly recipient: string;
  readonly question: KnowledgeSourceUse; readonly kind: CapsuleKind; readonly trail: Trail;
};

export type PaperCapsuleContent = { readonly kind: 'external-block'; readonly text: string } | { readonly kind: 'archetype'; readonly title: string };
export type PaperCapsuleDiscovery = { readonly binding: PaperCapsuleBinding; readonly content: PaperCapsuleContent };

export type PaperCapsuleAccess = {
  readonly learner: LearnerId; readonly purpose: string; readonly recipient: string;
  readonly read: AssetReadContext['read'];
  readonly reopenLegacyQuestion?: (ref: FrozenQuestionRef) => Promise<KnowledgeSourceUse | undefined>;
  readonly isUnavailable: (error: unknown) => boolean;
};

function acceptedPaperEdge(question: KnowledgeSourceUse, edge: KnowledgeEdge) {
  if (edge.from.blockId !== undefined || edge.to.blockId !== undefined) {
    return edge.kind === 'explains' && edge.from.kind === 'note' &&
      edge.from.blockId !== undefined && edge.to.kind === 'concept' && edge.to.blockId === undefined;
  }
  return edge.from.kind === 'question' && knowledgeUseKey(edge.from.sourceUse) === knowledgeUseKey(question) &&
    ((edge.kind === 'targets_concept' && edge.to.kind === 'concept') ||
      (edge.kind === 'instance_of' && edge.to.kind === 'archetype'));
}

async function fixedEntity(access: PaperCapsuleAccess, endpoint: KnowledgeEndpoint) {
  const use = endpoint.sourceUse;
  const current = await access.read.fact(use.id, { mode: 'following' });
  if (current.type !== assetType || current.ref.learner !== access.learner ||
      current.ref.rev !== use.rev || current.accessEpoch !== use.accessEpoch) return undefined;
  const { entity } = await openKnowledgeEntity(access.read, use.id, use.rev);
  return entity.kind === endpoint.kind && entity.merged_into === null ? entity : undefined;
}

function externalBlock(value: unknown, blockId: string) {
  if (!isPlainObject(value) || !isPlainObject(value.unit) || !Array.isArray(value.unit.blocks)) return undefined;
  if (value.kind !== 'external' && typeof value.sourceSelectionId !== 'string' && typeof value.connectorId !== 'string') return undefined;
  const block = value.unit.blocks.find((entry: unknown) => isPlainObject(entry) && entry.id === blockId);
  const body = isPlainObject(block) && isPlainObject(block.body) ? block.body : undefined;
  return body?.kind === 'capture' && body.layer === 'source' && body.status === 'known' &&
    typeof body.text === 'string' && body.text.trim() ? body.text : undefined;
}

async function discover(access: PaperCapsuleAccess, sourceQuestionRef: FrozenQuestionRef, edgeIds: readonly FactId[], only?: CapsuleKind) {
  if (!access.purpose.trim() || !access.recipient.trim() || !edgeIds.length) return [];
  try {
    const { id, rev } = sourceQuestionRef;
    const root = await access.read.fact(id, { mode: 'pinned', rev });
    if (root.ref.id !== id || root.ref.rev !== rev || root.ref.learner !== access.learner ||
        knowledgeEndpointKind(root) !== 'question') return [];
    const question = { id, rev, accessEpoch: root.accessEpoch };
    if (root.type === assetType) await checkTextbookBasis(access.read, questionAsset(root.value).basis ?? []);
    else if (root.type === workspaceEntryType) {
      const witness = await access.reopenLegacyQuestion?.({ id, rev });
      if (!witness || knowledgeUseKey(witness) !== knowledgeUseKey(question)) return [];
    } else return [];
    const graph = await walkKnowledgeEdges(access, {
      root: { kind: 'question', sourceUse: question }, edgeIds, mode: 'pinned', hops: 2, uniquePaths: true,
      acceptEdge: edge => acceptedPaperEdge(question, edge) && (only === undefined || (edge.kind === 'instance_of') === (only === 'archetype')),
      unavailable: error => isKnowledgeUnavailable(access, error),
    });
    const context = { version: 1 as const, learner: access.learner, purpose: access.purpose, recipient: access.recipient, question };
    const matches: { binding: PaperCapsuleBinding; content: { kind: 'external-block'; text: string } | { kind: 'archetype'; title: string } }[] = [];
    for (const { hop, endpoint, trail } of graph.paths) {
      try {
        if (hop === 1 && endpoint.kind === 'archetype') {
          const entity = await fixedEntity(access, endpoint);
          if (entity) matches.push({ binding: { ...context, kind: 'archetype', trail }, content: { kind: 'archetype', title: entity.canonicalName } });
        }
        const bridge = trail[0]?.endpoint;
        const blockId = endpoint.blockId;
        if (hop !== 2 || !bridge || bridge.kind !== 'concept' || endpoint.kind !== 'note' || !blockId || !await fixedEntity(access, bridge)) continue;
        const fact = await readKnowledgeUse(access, endpoint.sourceUse);
        if (fact.type !== 'capture.source') continue;
        await openAssetReference(access.read, { fact: fact.ref, type: fact.type, anchor: { kind: 'block', blockId } });
        const text = externalBlock(fact.value, blockId);
        if (text) matches.push({ binding: { ...context, kind: 'external-block', trail }, content: { kind: 'external-block', text } });
      } catch (error) {
        if (!isKnowledgeUnavailable(access, error)) throw error;
      }
    }
    return matches.filter(({ binding }) => matches.filter(m => m.binding.kind === binding.kind).length === 1);
  } catch (error) {
    if (isKnowledgeUnavailable(access, error)) return [];
    throw error;
  }
}

/** Candidate IDs come from the host's authorized graph query. */
export const discoverPaperCapsules = (
  access: PaperCapsuleAccess, sourceQuestionRef: FrozenQuestionRef, edgeIds: readonly FactId[], only?: CapsuleKind,
): Promise<readonly PaperCapsuleDiscovery[]> => discover(access, sourceQuestionRef, edgeIds, only);

const sameTrail = (left: Trail, right: Trail) =>
  left.length === right.length && left.every((step, i) => {
    const other = right[i];
    return other && knowledgeUseKey(step.edge) === knowledgeUseKey(other.edge) &&
      step.endpoint.kind === other.endpoint.kind && step.endpoint.blockId === other.endpoint.blockId &&
      knowledgeUseKey(step.endpoint.sourceUse) === knowledgeUseKey(other.endpoint.sourceUse);
  });

/** The host supplies the unsealed binding, frozen item ref, and freshly authorized edge IDs. */
export async function verifyPaperCapsule(
  access: PaperCapsuleAccess, binding: PaperCapsuleBinding, edgeIds: readonly FactId[], expectedQuestionRef: FrozenQuestionRef,
): Promise<PaperCapsuleContent | undefined> {
  if (!expectedQuestionRef || binding.version !== 1 || binding.learner !== access.learner ||
      binding.purpose !== access.purpose || binding.recipient !== access.recipient ||
      binding.question.id !== expectedQuestionRef.id || binding.question.rev !== expectedQuestionRef.rev) return;
  return (await discover(access, binding.question, edgeIds)).find(m => m.binding.kind === binding.kind &&
    knowledgeUseKey(m.binding.question) === knowledgeUseKey(binding.question) && sameTrail(m.binding.trail, binding.trail))?.content;
}
