import type { ReadTransaction } from '../db/types.ts';
import type { FactId } from '../declarations/ids.ts';

export async function isUneditedCompanionDraft(tx: ReadTransaction, id: FactId, sticky?: boolean) {
  const { rows: [row] } = await tx.query<{ sticky: boolean }>(
    'SELECT sticky FROM facts WHERE learner_id=$1 AND id=$2', [tx.learner, id],
  );
  if (sticky ?? row?.sticky ?? true) return false;
  const { rows: [birth] } = await tx.query<{ author: string; learnerEdited: boolean }>(
    `SELECT author, EXISTS (SELECT 1 FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND author='learner') AS "learnerEdited"
     FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=1`,
    [tx.learner, id],
  );
  return birth?.author === 'companion' && !birth.learnerEdited;
}
