import {
  readCurrentFactValues,
  readFactCommandBirth,
  revisionsOnlyChangeGrants,
  type FactId,
  type ReadTransaction,
  type Revision,
} from '@mangekyo/kernel';

export const birthOf = (tx: ReadTransaction, id: FactId, factType: string, commandTypes: readonly string[], author?: string) =>
  readFactCommandBirth(tx, id, { rev: 1, factType, commandTypes, ...(author ? { author } : {}) });

export async function readRevisionData(
  tx: ReadTransaction,
  id: FactId,
  rev: Revision,
  currentRev: number,
  retractedRev: number | null,
  currentData?: unknown,
): Promise<unknown> {
  const current = async () => (currentData !== undefined ? currentData : (await readCurrentFactValues(tx, [id]))[0]?.value);
  if (rev === currentRev) return current();
  const fromCmd = (await readFactCommandBirth(tx, id, { rev }))?.data;
  if (fromCmd !== undefined) return fromCmd;
  return retractedRev === null && (await revisionsOnlyChangeGrants(tx, id, rev, currentRev as Revision)) ? current() : undefined;
}
