import { FactNotFoundError, type FactId } from '@mangekyo/kernel';
import { assessmentRelease, type AssessmentRelease, type AssessmentRevisionRef } from './assessment-values.ts';
import { AssetBasisError, assetType, checkQuestionTeachingSources, checkTextbookBasis, questionAsset, type AssetReadContext } from './asset.ts';
import {
  KnowledgeEdgeBasisError, knowledgeEndpointKind, knowledgeUseKey, openKnowledgeEdgeRevision, readKnowledgeUse,
  walkKnowledgeEdges, workspaceEntryType, type KnowledgeEdge, type KnowledgeEndpoint, type KnowledgeSourceUse,
} from './knowledge-edge.ts';
import { record } from './parse.ts';
import { projectQuestionPrompt } from './question-verification.ts';

/** The host binds read to one snapshot, the actual recipient, and the requested purpose.
 * It reopens transitive provenance and selection permissions before returning a fact.
 */
export type KnowledgeReadAccess = AssetReadContext & {
  readonly purpose: string;
  readonly recipient: string;
  /** Classify expected denied, missing or stale source reads. Operational errors propagate. */
  readonly isUnavailable: (error: unknown) => boolean;
  /** Open all of a legacy question's provenance under the same authorization. */
  readonly reopenLegacyQuestion?: (use: KnowledgeSourceUse) => Promise<boolean>;
};

type CandidateSet = { readonly edgeIds: readonly FactId[]; readonly complete: boolean };
type Mode = 'following' | 'pinned';

function bound(access: KnowledgeReadAccess) {
  return Boolean(access.purpose.trim() && access.recipient.trim());
}

function unavailable(access: KnowledgeReadAccess, error: unknown) {
  return error instanceof FactNotFoundError || error instanceof KnowledgeEdgeBasisError ||
    error instanceof AssetBasisError || access.isUnavailable(error);
}

export async function openKnowledgeQuestion(access: KnowledgeReadAccess, use: KnowledgeSourceUse) {
  const fact = await readKnowledgeUse(access, use);
  if (knowledgeEndpointKind(fact) !== 'question') return undefined;
  if (fact.type === assetType) {
    await checkTextbookBasis(access.read, questionAsset(fact.value).basis ?? []);
    return fact;
  }
  if (fact.type === workspaceEntryType && await access.reopenLegacyQuestion?.(use)) return fact;
  return undefined;
}

const whole = (edge: KnowledgeEdge) => edge.from.blockId === undefined && edge.to.blockId === undefined;

/** Pass authorized, witness-tracking reads for the actual recipient in one snapshot.
 * Both candidate sets must be complete for this scope. The origin reader reopens the
 * original paper/item and its provenance, and returns a stable item identity across copies
 * and revisions. Use undefined for an unverifiable origin and non-paper only when proven.
 */
export async function readArchetypeCoverage(
  access: KnowledgeReadAccess,
  input: {
    readonly archetype: KnowledgeSourceUse;
    readonly scope: string;
    readonly memberships: CandidateSet;
    readonly variants: CandidateSet;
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
    return { archetype: graph.root.sourceUse, coveredQuestionCount: new Set(originals.values()).size,
      variationDimensions: [...dimensions].map(([dimension, evidence]) => ({ dimension, evidence })),
    };
  } catch (error) {
    if (!unavailable(access, error)) throw error;
    return undefined;
  }
}

export type ExternalGraphBlock = KnowledgeSourceUse & { readonly blockId: string };
type ExternalQuestionRoot =
  | { readonly kind: 'question'; readonly sourceUse: KnowledgeSourceUse }
  | { readonly kind: 'note'; readonly sourceUse: KnowledgeSourceUse; readonly blockId: string };

/** The graph stores question → concept and external note block → concept. Read either way
 * by following one edge into the concept and reversing the other edge.
 * The scoped fact reader authorizes every edge basis, including any external sources.
 * Reopen blocks with Capture's selected-source reader for this purpose and recipient.
 */
export async function readQuestionExternalLinks(
  access: KnowledgeReadAccess,
  input: { readonly root: ExternalQuestionRoot; readonly mode: Mode; readonly edgeIds: readonly FactId[] },
  reopenExternalBlock: (ref: ExternalGraphBlock, mode: Mode) => Promise<{ readonly text: string } | undefined>,
) {
  const { root, mode, edgeIds } = input;
  if (!bound(access) || edgeIds.length > 128) return [];
  async function reopenFollowingRootAlias(endpoint: KnowledgeEndpoint) {
    const use = endpoint.sourceUse;
    if (use.id !== root.sourceUse.id || use.accessEpoch !== root.sourceUse.accessEpoch || use.rev >= root.sourceUse.rev) return false;
    if (endpoint.kind !== root.kind) return false;
    if (root.kind === 'note') {
      if (endpoint.blockId !== root.blockId) return false;
      // Reopen the edge's original pin against current selection and block history.
      const block = await reopenExternalBlock({ ...use, blockId: root.blockId }, 'following');
      return Boolean(block?.text.trim());
    }
    if (root.kind === 'question' && endpoint.blockId === undefined) {
      // A question revision (rev 1 -> 2) leaves edges pinned on the old rev; reverify
      // that revision under the same authorization snapshot instead of dropping the link.
      return await openKnowledgeQuestion(access, use) !== undefined;
    }
    return false;
  }
  try {
    if (root.kind === 'question') {
      if (!await openKnowledgeQuestion(access, root.sourceUse)) return [];
    } else if ((await readKnowledgeUse(access, root.sourceUse)).type !== 'capture.source' ||
        !(await reopenExternalBlock({ ...root.sourceUse, blockId: root.blockId }, mode))?.text.trim()) return [];

    const { paths } = await walkKnowledgeEdges(access, {
      root, edgeIds, mode, hops: 2, reopenFollowingRootAlias, unavailable: error => unavailable(access, error),
      acceptEdge: ({ kind, from, to }) => to.kind === 'concept' && to.blockId === undefined &&
        ((kind === 'targets_concept' && from.kind === 'question' && from.blockId === undefined) ||
          (kind === 'explains' && from.kind === 'note' && from.blockId !== undefined)),
    });
    const links = [];
    for (const { endpoint, trail, hop } of paths) {
      const concept = trail[0]?.endpoint.sourceUse;
      if (hop !== 2 || !concept || endpoint.kind === root.kind) continue;
      try {
        if (endpoint.kind === 'question' && await openKnowledgeQuestion(access, endpoint.sourceUse)) {
          links.push({ kind: 'question' as const, question: endpoint.sourceUse, concept, trail });
        } else if (endpoint.kind === 'note' && endpoint.blockId &&
            (await readKnowledgeUse(access, endpoint.sourceUse)).type === 'capture.source') {
          const block = { ...endpoint.sourceUse, blockId: endpoint.blockId };
          const opened = await reopenExternalBlock(block, mode);
          if (opened?.text.trim()) links.push({ kind: 'external-block' as const, block, text: opened.text, concept, trail });
        }
      } catch (error) {
        if (!unavailable(access, error)) throw error;
      }
    }
    return links;
  } catch (error) {
    if (!unavailable(access, error)) throw error;
    return [];
  }
}

/** Only pass the reader authorized to supply frozen rubric data to the actual grader.
 * The host opens the published release by its exact revision and reauthorizes its full
 * rubric provenance. Submission authorization and original answers belong to Activity.
 */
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
    if (!unavailable(access, error)) throw error;
    return undefined;
  }
}
