import type { FactId, Revision } from '@mangekyo/kernel';
import { parseGraphEvolution, parseMergeKnowledgeEntity } from '../facts/knowledge-entity/proposal.ts';
import type { AssetReadContext } from './asset-contract.ts';
import { contentStableId, openKnowledgeEntity } from './knowledge-entity.ts';
import { hasPurpose } from './parse.ts';
import {
  isIsolatedGraphFact, KnowledgeEdgeCycleError, knowledgeEdgeLabels, knowledgeEdgeType, parseKnowledgeEdge,
  readKnowledgeUse, verifyKnowledgeEdgeProposal, verifyPrerequisiteDagBounded, type KnowledgeEdge,
  type KnowledgeMotifBridge, type KnowledgeSourceUse,
} from './knowledge-edge.ts';

export class KnowledgeMergeConflict extends Error {}

export function checkMergePurposes(left: readonly string[], right: readonly string[]) {
  if (!left.every(p => hasPurpose(right, p)) || !right.every(p => hasPurpose(left, p))) {
    throw new KnowledgeMergeConflict('请先核对两个概念的允许用途。');
  }
}

export const mergeEntityCommand = 'content.mergeKnowledgeEntity';
export const evolveGraphCommand = 'content.evolveGraph';
export const conceptLivingSlotType = 'overlay.concept_living';
export const conceptLivingDeriver = 'content/concept-living';
export const textbookLivingSlotType = 'overlay.textbook_living';
export const textbookLivingDeriver = 'content/textbook-living';
export const livingSlotTargetKinds = ['concept', 'textbook_page', 'question'] as const;
export type LivingSlotTargetKind = (typeof livingSlotTargetKinds)[number];

export const conceptLivingKey = ({ id }: { readonly id: string }) => id;
export const textbookLivingKey = ({ id, rev }: { readonly id: string; readonly rev: number }) => `${id}:${rev}`;

export type ConceptLivingSlotValue = Readonly<{
  conceptId: FactId;
  conceptRev: Revision;
  entityKind: 'concept' | 'method' | 'archetype';
  sticky: boolean;
  explainsBlocks: readonly {
    readonly edgeId: FactId;
    readonly pageId: FactId;
    readonly pageRev: Revision;
    readonly blockId?: string;
    readonly scope: string;
  }[];
  motifBridges: readonly {
    readonly edgeId: FactId;
    readonly peerId: FactId;
    readonly peerKind: 'concept' | 'archetype';
    readonly motifBridge: KnowledgeMotifBridge;
  }[];
  prerequisiteIds: readonly FactId[];
  neighborCount: number;
  excludedCount: number;
  truncated: boolean;
}>;

export type TextbookLivingSlotValue = Readonly<{
  pageId: FactId;
  pageRev: Revision;
  sticky: boolean;
  learnerAuthored: boolean;
  blockCount: number;
  blockLinks: readonly {
    readonly edgeId: FactId;
    readonly kind: 'explains' | 'maps_to_chapter';
    readonly blockId: string | null;
    readonly conceptId: FactId;
  }[];
  excludedCount: number;
  truncated: boolean;
}>;

export function projectConceptLivingSlot(input: {
  readonly conceptId: FactId;
  readonly conceptRev: Revision;
  readonly entityKind: 'concept' | 'method' | 'archetype';
  readonly sticky: boolean;
  readonly edges: readonly { readonly id: FactId; readonly edge: KnowledgeEdge }[];
  readonly excludedCount: number;
  readonly truncated: boolean;
}): ConceptLivingSlotValue {
  const explainsBlocks: ConceptLivingSlotValue['explainsBlocks'][number][] = [];
  const motifBridges: ConceptLivingSlotValue['motifBridges'][number][] = [];
  const prereqs = new Set<FactId>();
  const neighbors = new Set<string>();
  for (const { id: edgeId, edge } of input.edges) {
    const isFrom = edge.from.sourceUse.id === input.conceptId;
    const peer = isFrom ? edge.to : edge.from;
    neighbors.add(`${peer.kind}:${peer.sourceUse.id}:${peer.blockId ?? ''}`);
    if (edge.kind === 'explains' && edge.to.sourceUse.id === input.conceptId) {
      explainsBlocks.push({
        edgeId,
        pageId: edge.from.sourceUse.id,
        pageRev: edge.from.sourceUse.rev,
        ...(edge.from.blockId !== undefined ? { blockId: edge.from.blockId } : {}),
        scope: edge.scope,
      });
    } else if (edge.kind === 'shares_motif' && edge.motifBridge) {
      if (peer.kind === 'concept' || peer.kind === 'archetype') {
        motifBridges.push({
          edgeId,
          peerId: peer.sourceUse.id,
          peerKind: peer.kind,
          motifBridge: edge.motifBridge,
        });
      }
    } else if ((edge.kind === 'prereq_of' || edge.kind === 'prerequisite') &&
      edge.to.sourceUse.id === input.conceptId) {
      prereqs.add(edge.from.sourceUse.id);
    }
  }
  return {
    conceptId: input.conceptId,
    conceptRev: input.conceptRev,
    entityKind: input.entityKind,
    sticky: input.sticky,
    explainsBlocks,
    motifBridges,
    prerequisiteIds: [...prereqs].sort(),
    neighborCount: neighbors.size,
    excludedCount: input.excludedCount,
    truncated: input.truncated,
  };
}

export function projectTextbookLivingSlot(input: {
  readonly pageId: FactId;
  readonly pageRev: Revision;
  readonly sticky: boolean;
  readonly learnerAuthored: boolean;
  readonly blockIds: ReadonlySet<string>;
  readonly edges: readonly { readonly id: FactId; readonly edge: KnowledgeEdge }[];
  readonly excludedCount: number;
  readonly truncated: boolean;
}): TextbookLivingSlotValue {
  const blockLinks: TextbookLivingSlotValue['blockLinks'][number][] = [];
  for (const { id: edgeId, edge } of input.edges) {
    if (edge.kind !== 'explains' && edge.kind !== 'maps_to_chapter') continue;
    const chapter = edge.from.kind === 'chapter' && edge.from.sourceUse.id === input.pageId
      ? edge.from
      : edge.to.kind === 'chapter' && edge.to.sourceUse.id === input.pageId
        ? edge.to
        : undefined;
    const peer = chapter === edge.from ? edge.to : edge.from;
    if (!chapter || (peer.kind !== 'concept' && peer.kind !== 'method' && peer.kind !== 'archetype')) continue;
    if (chapter.blockId !== undefined && !input.blockIds.has(chapter.blockId)) continue;
    blockLinks.push({
      edgeId,
      kind: edge.kind,
      blockId: chapter.blockId ?? null,
      conceptId: peer.sourceUse.id,
    });
  }
  return {
    pageId: input.pageId,
    pageRev: input.pageRev,
    sticky: input.sticky,
    learnerAuthored: input.learnerAuthored,
    blockCount: input.blockIds.size,
    blockLinks,
    excludedCount: input.excludedCount,
    truncated: input.truncated,
  };
}

export const splitConceptHierarchyEdgeId = (child: string, parent: string) =>
  contentStableId(knowledgeEdgeType, 'part_of', child, parent);

export type GraphRefusalState = Readonly<{
  readonly all: boolean;
  readonly ids: ReadonlySet<string>;
}>;

export type GraphEvolutionPreviewAccess = AssetReadContext & {
  readonly readHolds?: () => Promise<ReadonlySet<string>>;
  readonly refused?: GraphRefusalState;
};

export const isGraphRefusalBlocked = (refused: GraphRefusalState | undefined, ids: readonly string[]): boolean =>
  Boolean(refused && (refused.all || ids.some(id => refused.ids.has(id))));

async function previewIdsAllowed(
  access: GraphEvolutionPreviewAccess, ids: readonly string[],
): Promise<boolean> {
  if (!ids.length) return !access.refused?.all;
  if (access.readHolds) {
    const held = await access.readHolds();
    if (ids.some(id => held.has(id))) return false;
  }
  if (isGraphRefusalBlocked(access.refused, ids)) return false;
  return true;
}

async function previewUseCurrent(
  access: AssetReadContext, use: KnowledgeSourceUse, requiredPurpose?: 'teaching',
): Promise<boolean> {
  const live = await access.read.fact(use.id, {
    mode: 'following', ...(requiredPurpose ? { requirePurpose: requiredPurpose } : {}),
  });
  if (live.ref.rev !== use.rev || live.accessEpoch !== use.accessEpoch || isIsolatedGraphFact(live)) {
    return false;
  }
  if (requiredPurpose && !hasPurpose(live.purpose, requiredPurpose)) return false;
  return true;
}

export async function projectGraphEvolution(
  access: GraphEvolutionPreviewAccess, commandType: string, input: unknown,
) {
  let change;
  try {
    change = commandType === mergeEntityCommand ? parseMergeKnowledgeEntity(input) : parseGraphEvolution(input);
  } catch {
    // 旧提议无法解析时仅跳过这一项，后续读取失败仍交由调用方处理。
    return;
  }
  if ('action' in change && (change.action === 'update_edge' || change.action === 'withdraw_edge')) {
    if (!await previewIdsAllowed(access, [change.id])) return;
    const current = await access.read.fact(change.id, { mode: 'following' });
    if (
      current.type !== knowledgeEdgeType ||
      current.ref.rev !== change.expectedRev ||
      (change.expectedAccessEpoch !== undefined && current.accessEpoch !== change.expectedAccessEpoch) ||
      isIsolatedGraphFact(current)
    ) return;
    const existing = parseKnowledgeEdge(current.value);
    const existingUses = [...existing.sourceUses, ...(existing.verification ? [existing.verification] : [])];
    const extraIds = change.action === 'update_edge'
      ? [...change.edge.sourceUses.map(u => u.id), ...(change.existingPrerequisiteEdgeIds ?? [])]
      : [];
    const ids = [...new Set([change.id, ...existingUses.map(u => u.id), ...extraIds])];
    if (!await previewIdsAllowed(access, ids)) return;
    const reqPurpose = change.action === 'update_edge'
      ? (change.purpose === 'teaching' ? 'teaching' as const : undefined)
      : (hasPurpose(current.purpose, 'teaching') ? 'teaching' as const : undefined);
    for (const use of existingUses) {
      if (!await previewUseCurrent(access, use, reqPurpose)) return;
    }
    if (change.action === 'update_edge') {
      let opened;
      try {
        opened = await verifyKnowledgeEdgeProposal(access, change.edge, change.purpose);
        await verifyPrerequisiteDagBounded(access, change.edge, change.existingPrerequisiteEdgeIds, {
          excludeEdgeId: change.id,
          useCommandStorageScope: false,
        });
      } catch (error) {
        if (error instanceof KnowledgeEdgeCycleError) return;
        throw error;
      }
      if (opened.some(isIsolatedGraphFact)) return;
      const label = knowledgeEdgeLabels[change.edge.kind];
      return {
        targetId: change.id,
        edgeKind: change.edge.kind,
        summary: `修改图谱关系（${label}）：${change.reason}`,
      };
    }
    const label = knowledgeEdgeLabels[existing.kind];
    return {
      targetId: change.id,
      edgeKind: existing.kind,
      summary: `撤回图谱关系（${label}）：${change.reason}`,
    };
  }
  const current = async (id: FactId, rev: Revision) => {
    const { snapshot, entity, redirects } = await openKnowledgeEntity(access.read, id);
    return !redirects.length && snapshot.ref.rev === rev && !isIsolatedGraphFact(snapshot)
      ? { id: snapshot.ref.id, title: entity.canonicalName, aliases: entity.aliases } : undefined;
  };
  if ('into' in change) {
    if (!await previewIdsAllowed(access, [change.id, change.into])) return;
    const [from, to] = await Promise.all([
      current(change.id, change.expectedRev), current(change.into, change.targetRev),
    ]);
    if (!from || !to) return;
    const label = (node: typeof from) => from.title === to.title && node.aliases.length
      ? `${node.title}（${node.aliases.slice(0, 2).join('、')}）` : node.title;
    const fromTitle = label(from), toTitle = label(to);
    return { fromId: from.id, fromTitle, toId: to.id, toTitle, summary: `合并概念：${fromTitle} → ${toTitle}` };
  }
  const splitIds = [
    change.id,
    ...change.children.flatMap(c => [c.id, ...c.sources.map(u => u.id), ...c.candidates.map(u => u.id)]),
    ...change.reattachments.flatMap(r => [r.edge.id, ...r.evidence.map(u => u.id)]),
  ];
  if (!await previewIdsAllowed(access, [...new Set(splitIds)])) return;
  const node = await current(change.id, change.expectedRev);
  if (!node) return;
  const reqPurpose = change.purpose === 'teaching' ? 'teaching' as const : undefined;
  for (const child of change.children) {
    for (const use of [...child.sources, ...child.candidates]) {
      const opened = await readKnowledgeUse(access, use);
      if (isIsolatedGraphFact(opened) || !await previewUseCurrent(access, use, reqPurpose)) return;
    }
  }
  for (const item of change.reattachments) {
    const edgeFact = await access.read.fact(item.edge.id, { mode: 'following' });
    if (
      edgeFact.type !== knowledgeEdgeType ||
      edgeFact.ref.rev !== item.edge.rev ||
      edgeFact.accessEpoch !== item.edge.accessEpoch ||
      isIsolatedGraphFact(edgeFact)
    ) return;
    const prevEdge = parseKnowledgeEdge(edgeFact.value);
    const prevUses = [...prevEdge.sourceUses, ...(prevEdge.verification ? [prevEdge.verification] : [])];
    if (!await previewIdsAllowed(access, [...new Set(prevUses.map(u => u.id))])) return;
    for (const use of prevUses) {
      if (!await previewUseCurrent(access, use)) return;
    }
    for (const ev of item.evidence) {
      const evFact = await readKnowledgeUse(access, ev);
      if (isIsolatedGraphFact(evFact) || !await previewUseCurrent(access, ev)) return;
    }
  }
  const summary = `拆分概念：${node.title} → ${change.children.map(c => c.entity.canonicalName).join('、')}`;
  return { targetId: node.id, summary };
}
