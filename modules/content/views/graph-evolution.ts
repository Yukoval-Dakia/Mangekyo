import type { FactId, Revision } from '@mangekyo/kernel';
import { parseGraphEvolution, parseMergeKnowledgeEntity } from '../facts/knowledge-entity/proposal.ts';
import type { AssetReadContext } from './asset-contract.ts';
import { contentStableId, openKnowledgeEntity } from './knowledge-entity.ts';
import { hasPurpose } from './parse.ts';
import {
  knowledgeEdgeLabels, knowledgeEdgeType, parseKnowledgeEdge, readKnowledgeUse, verifyKnowledgeEdgeProposal,
  type KnowledgeEdge, type KnowledgeMotifBridge,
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

export async function projectGraphEvolution(access: AssetReadContext, commandType: string, input: unknown) {
  let change;
  try {
    change = commandType === mergeEntityCommand ? parseMergeKnowledgeEntity(input) : parseGraphEvolution(input);
  } catch {
    // 旧提议无法解析时仅跳过这一项，后续读取失败仍交由调用方处理。
    return;
  }
  if ('action' in change && (change.action === 'update_edge' || change.action === 'withdraw_edge')) {
    const current = await access.read.fact(change.id, { mode: 'following' });
    if (
      current.type !== knowledgeEdgeType ||
      current.ref.rev !== change.expectedRev ||
      (change.expectedAccessEpoch !== undefined && current.accessEpoch !== change.expectedAccessEpoch)
    ) return;
    const existing = parseKnowledgeEdge(current.value);
    if (change.action === 'update_edge') {
      await verifyKnowledgeEdgeProposal(access, change.edge, change.purpose);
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
    return !redirects.length && snapshot.ref.rev === rev
      ? { id: snapshot.ref.id, title: entity.canonicalName } : undefined;
  };
  const target = current(change.id, change.expectedRev);
  if ('into' in change) {
    const [from, to] = await Promise.all([target, current(change.into, change.targetRev)]);
    if (!from || !to) return;
    const summary = `合并概念：${from.title} → ${to.title}`;
    return { fromId: from.id, fromTitle: from.title, toId: to.id, toTitle: to.title, summary };
  }
  const node = await target;
  if (!node) return;
  for (const child of change.children) for (const use of child.sources) await readKnowledgeUse(access, use);
  const summary = `拆分概念：${node.title} → ${change.children.map(c => c.entity.canonicalName).join('、')}`;
  return { targetId: node.id, summary };
}
