import { listLiveFactRows, type ReadTransaction } from '@mangekyo/kernel';

export const listStoredQuestionIds = async (tx: ReadTransaction, assetType: string, teachingPurpose: string) => ({
  rows: (await listLiveFactRows(tx, { types: [assetType], purposes: ['storage', teachingPurpose], order: 'id' }))
    .filter(r => (r.data as { kind?: unknown } | null)?.kind === 'question')
    .map(r => ({ id: r.id, purpose: r.purpose })),
});
