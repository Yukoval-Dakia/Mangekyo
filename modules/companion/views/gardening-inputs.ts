import { readFactsWithRevs, type ReadTransaction, type Revision } from '@mangekyo/kernel';

async function gardeningRows(tx: ReadTransaction, types: string[], includeAnyLearnerRev = false) {
  return readFactsWithRevs(tx, { types, includeRetracted: true, includeTombstoned: true, includeAnyLearnerRev });
}

const reference = (row: Awaited<ReturnType<typeof gardeningRows>>[number]) => ({
  id: row.id,
  type: row.type,
  rev: row.currentRev as Revision,
  accessEpoch: row.accessEpoch,
  purpose: [...row.purpose],
  retracted: row.retractedRev !== null || row.tombstoned,
  data: row.data as Record<string, unknown>,
});

export async function listGardeningContent(tx: ReadTransaction) {
  const sources = ['content.asset', 'content.textbookPage', 'content.knowledgeEdge', 'activity.organizerNote'];
  const rows = await gardeningRows(tx, sources, true);
  return { rows: rows.map(r => ({ ...reference(r), sticky: r.sticky, anyLearnerRev: r.anyLearnerRev, changedTick: r.changedTick })) };
}

export async function listGardeningDependencies(tx: ReadTransaction) {
  const rows = await gardeningRows(tx, [
    'activity.workbookAttempt', 'activity.workbookPaper', 'content.questionState', 'capture.source',
    'activity.workspaceEntry', 'companion.memoryAssertion', 'companion.mistakeCrystal',
  ]);
  return { rows: rows.map(reference) };
}
