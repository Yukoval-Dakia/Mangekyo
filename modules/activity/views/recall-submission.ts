import { listLiveFactRows, readFactCommandBirth, type ReadTransaction } from '@mangekyo/kernel';
import { sameJsonValue } from './validation.ts';

export async function findLatestRecallSubmission(
  tx: ReadTransaction,
  factType: string,
  issuanceJson: string,
  itemId: string,
  responseId: string,
  commandType: string,
) {
  const expectedIssuance = JSON.parse(issuanceJson) as unknown;
  const rows = await listLiveFactRows(tx, { types: [factType], order: 'created_desc' });
  for (const row of rows) {
    const d = row.data as { issuance?: unknown; itemId?: unknown; responseId?: unknown } | null;
    if (!d || d.itemId !== itemId || d.responseId !== responseId || !sameJsonValue(d.issuance, expectedIssuance)) continue;
    const birth = await readFactCommandBirth(tx, row.id, { rev: 1, commandTypes: [commandType], author: 'learner' });
    if (birth) return { rows: [{ id: row.id as string }] };
  }
  return { rows: [] as { id: string }[] };
}
