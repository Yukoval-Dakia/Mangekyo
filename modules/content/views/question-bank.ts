import { listLiveFactRows, type ReadTransaction } from '@mangekyo/kernel';

export const listStoredQuestionIds = async (tx: ReadTransaction, assetType: string, teachingPurpose: string) => ({
  rows: (await listLiveFactRows(tx, {
    types: [assetType], purposes: ['storage', teachingPurpose], jsonField: ['kind', 'question'], order: 'id',
  })).map(({ id, purpose }) => ({ id, purpose })),
});
