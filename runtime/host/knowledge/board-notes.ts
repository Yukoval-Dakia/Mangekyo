import {
  factId, isFactUnavailable, listPendingProposals, readObjectCatalog, stableId,
  type FactId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import {
  createKnowledgeEdgeCommand, knowledgeEdgeType, KnowledgeEdgeBasisError, parseEdgeWrite, parseKnowledgeEdge,
  type KnowledgeEdge,
} from '@mangekyo/module-content/views/knowledge-edge';
import { boardProposalId, boardScope } from '../core/capture-receipt.ts';
import { teachingRead } from '../core/identity.ts';
import { trySync } from '../core/read-support.ts';
import { boardSourceReader, type WorkspaceSourceRecipient } from './source-read.ts';

async function resolveBoardLink(
  tx: ReadTransaction, edge: KnowledgeEdge, proposalId: string, edgeId: FactId,
  confirmed: boolean, readSources: Awaited<ReturnType<typeof boardSourceReader>>, maySend?: WorkspaceSourceRecipient,
) {
  const read = teachingRead(tx);
  const witnesses: FactSnapshot[] = [];
  if (confirmed) {
    const saved = await read.fact(edgeId, { mode: 'following' });
    if (saved.type !== knowledgeEdgeType || (maySend && !maySend(saved))) return undefined;
    witnesses.push(saved);
  }
  const { opened, to, sources, boardLink: doc } = await readSources(edge, !confirmed);
  if (!doc) return undefined;
  const facts = opened.map(([fact]) => fact);
  const sourceRef = sources.find(ref => ref.fact.id === doc.materialId && ref.textFact?.id === edge.from.sourceUse.id);
  if (!sourceRef) return undefined;
  return {
    sourceRef,
    view: {
      proposalId, materialId: doc.materialId, title: doc.title, targetTitle: to.title,
      targetId: edge.to.sourceUse.id, targetKind: edge.to.kind, anchors: doc.extraction.spatialAnchors ?? [],
      ...(confirmed && { edgeId, undoToken: stableId('accept-knowledge-edge', proposalId) }),
    },
    witnesses: [...witnesses, ...facts],
  };
}

export async function readBoardLinks(tx: ReadTransaction, id: string, maySend?: WorkspaceSourceRecipient) {
  const links = [];
  const seenEdges = new Set<string>();
  const candidates: Array<{ edge: KnowledgeEdge; proposalId: string; edgeId: FactId; confirmed: boolean }> = [];
  const liveEdges = await readObjectCatalog(tx, {
    types: [knowledgeEdgeType], purpose: 'teaching', jsonField: ['scope', boardScope], order: 'changed_desc',
  });
  for (const row of liveEdges) {
    const edge = trySync(() => parseKnowledgeEdge(row.data));
    if (!edge || edge.scope !== boardScope || !edge.sourceUses.some(use => use.id === id)) continue;
    const proposalId = boardProposalId(edge.from.sourceUse);
    if (row.id !== stableId('board-edge', proposalId)) continue;
    seenEdges.add(row.id);
    candidates.push({ edge, proposalId, edgeId: row.id, confirmed: true });
  }
  if (!maySend) {
    const { rows } = await listPendingProposals(tx, 500);
    for (const proposal of rows) {
      if (proposal.type !== createKnowledgeEdgeCommand) continue;
      const parsed = trySync(() => parseEdgeWrite(proposal.input));
      if (!parsed || parsed.edge.scope !== boardScope || !parsed.edge.sourceUses.some(use => use.id === id)) continue;
      if (proposal.id !== boardProposalId(parsed.edge.from.sourceUse)) continue;
      if (parsed.id !== stableId('board-edge', proposal.id) || seenEdges.has(parsed.id)) continue;
      candidates.push({ edge: parsed.edge, proposalId: proposal.id, edgeId: parsed.id, confirmed: false });
    }
  }
  const readSources = await boardSourceReader(tx, candidates.map(c => c.edge), maySend);
  for (const { edge, proposalId, edgeId, confirmed } of candidates) {
    try {
      const link = await resolveBoardLink(tx, edge, proposalId, edgeId, confirmed, readSources, maySend);
      if (link) links.push(link);
    } catch (error) {
      if (!isFactUnavailable(error) && !(error instanceof KnowledgeEdgeBasisError)) throw error;
    }
  }
  return links;
}

export async function boardNotes(tx: ReadTransaction, id: string) {
  const links = await readBoardLinks(tx, factId(id));
  return links.map(({ view }) => view);
}
