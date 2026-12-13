import { listLiveFactRows, readFactCommandBirth, type ReadTransaction } from '@mangekyo/kernel';
import type { HelpRef } from './help-exposure-values.ts';
import { recallResponseId, recallSubmissionType, submitRecallCommand } from './recall-values.ts';
import { sameJsonValue } from './validation.ts';

export async function findLatestRecallSubmission(tx: ReadTransaction, issuance: HelpRef, itemId: string) {
  const rows = await listLiveFactRows(tx, { types: [recallSubmissionType], jsonField: ['itemId', itemId], order: 'created_desc' });
  for (const row of rows) {
    const d = row.data as { issuance?: unknown; itemId?: unknown; responseId?: unknown } | null;
    if (!d || d.itemId !== itemId || d.responseId !== recallResponseId || !sameJsonValue(d.issuance, issuance)) continue;
    const birth = await readFactCommandBirth(tx, row.id, { rev: 1, commandTypes: [submitRecallCommand], author: 'learner' });
    if (birth) return row.id;
  }
  return undefined;
}
