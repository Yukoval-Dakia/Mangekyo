import { readFactsWithRevs, type ReadTransaction, type Revision } from '@mangekyo/kernel';

export const listGardeningContent = async (tx: ReadTransaction) => ({
  rows: (
    await readFactsWithRevs(tx, {
      types: ['content.asset', 'content.textbookPage', 'content.knowledgeEdge', 'activity.organizerNote'],
      includeRetracted: true,
      includeTombstoned: true,
      includeAnyLearnerRev: true,
    })
  ).map(r => ({
    id: r.id,
    type: r.type,
    rev: r.currentRev as Revision,
    accessEpoch: r.accessEpoch,
    purpose: [...r.purpose],
    sticky: r.sticky,
    retracted: r.retractedRev !== null || r.tombstoned,
    anyLearnerRev: r.anyLearnerRev,
    data: r.data as Record<string, unknown>,
    changedTick: r.changedTick,
  })),
});

export const listGardeningDependencies = async (tx: ReadTransaction) => ({
  rows: (
    await readFactsWithRevs(tx, {
      types: [
        'activity.workbookAttempt',
        'activity.workbookPaper',
        'content.questionState',
        'capture.source',
        'activity.workspaceEntry',
        'companion.memoryAssertion',
        'companion.mistakeCrystal',
      ],
      includeRetracted: true,
      includeTombstoned: true,
    })
  ).map(r => ({
    id: r.id,
    type: r.type,
    rev: r.currentRev as Revision,
    accessEpoch: r.accessEpoch,
    purpose: [...r.purpose],
    retracted: r.retractedRev !== null || r.tombstoned,
    data: r.data as Record<string, unknown>,
  })),
});
