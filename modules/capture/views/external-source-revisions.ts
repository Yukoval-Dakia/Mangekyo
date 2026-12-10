import { readFactRevHistory, type FactId, type ReadTransaction } from '@mangekyo/kernel';

const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);

export async function listExternalSourceRevisions(tx: ReadTransaction, factType: string, ids: readonly FactId[]) {
  if (!ids.length) return { rows: [] as { id: string; rev: number }[] };
  const revs = await readFactRevHistory(tx, { factIds: ids, types: [factType] });
  return {
    rows: revs
      .filter(r => {
        const d = rec(r.data);
        return Boolean(d && ('sourceSelectionId' in d || 'connectorId' in d));
      })
      .map(r => ({ id: r.factId as string, rev: r.rev })),
  };
}
