import {
  factId, isFactUnavailable, listFactsStatus, readCommandProposals, stableId, type FactSnapshot, type ReadTransaction,
} from '@mangekyo/kernel/host-api';
import { intakeDocument, intakeFactType, materialType } from '@mangekyo/module-capture/views/intake-document';
import {
  createKnowledgeEdgeCommand, knowledgeEdgeType, KnowledgeEdgeBasisError, parseEdgeWrite,
} from '@mangekyo/module-content/views/knowledge-edge';
import { boardScope } from '../core/capture-receipt.ts';
import { intakeIdFor, teachingRead } from '../core/identity.ts';
import { readKnowledgeSources, type WorkspaceSourceRecipient } from './source-read.ts';

export async function readBoardLinks(tx: ReadTransaction, id: string, maySend?: WorkspaceSourceRecipient) {
  const read = teachingRead(tx);
  const links = [];
  const proposals = await readCommandProposals(tx, createKnowledgeEdgeCommand, {
    edge: { scope: boardScope, sourceUses: [{ id }] },
  });
  for (const proposal of proposals) {
    if (proposal.state !== 'confirmed' && (maySend || proposal.state !== 'pending')) continue;
    const { edge, id: edgeId } = parseEdgeWrite(proposal.input);
    if (edgeId !== stableId('board-edge', proposal.id)) continue;
    try {
      const witnesses: FactSnapshot[] = [];
      const confirmed = proposal.state === 'confirmed';
      const statuses = await listFactsStatus(tx, edge.sourceUses.map(use => use.id));
      const valid = edge.sourceUses.every(use => {
        const status = statuses.find(row => row.id === use.id);
        return status && status.retractedRev === null && status.accessEpoch === use.accessEpoch &&
          (status.currentRev === use.rev || confirmed && use.id === edge.to.sourceUse.id);
      });
      if (!valid) continue;
      if (confirmed) {
        const saved = await read.fact(edgeId, { mode: 'following' });
        if (saved.type !== knowledgeEdgeType || (maySend && !maySend(saved))) continue;
        witnesses.push(saved);
      }
      const { opened, to, sources } = await readKnowledgeSources(tx, edge, {
        recipient: 'workspace', maySend: maySend ?? (() => true),
      });
      const facts = opened.map(([fact]) => fact);
      const source = facts.find(f => f.type === intakeFactType && f.ref.id === edge.from.sourceUse.id);
      if (!source) continue;
      const doc = intakeDocument(source.value);
      if (doc.purposePreset !== 'learning' || doc.extraction.artifactKind !== 'board_or_notes' ||
          source.ref.id !== intakeIdFor(doc.materialId) ||
          !facts.some(f => f.type === materialType && f.ref.id === doc.materialId)) continue;
      const sourceRef = sources.find(ref => ref.fact.id === doc.materialId && ref.textFact?.id === source.ref.id);
      if (!sourceRef) continue;
      links.push({
        sourceRef,
        view: {
          proposalId: proposal.id, materialId: doc.materialId, title: doc.title, targetTitle: to.title,
          targetId: edge.to.sourceUse.id, targetKind: edge.to.kind, anchors: doc.extraction.spatialAnchors ?? [],
          ...(confirmed && { edgeId, undoToken: stableId('accept-knowledge-edge', proposal.id) }),
        },
        witnesses: [...witnesses, ...facts],
      });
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
