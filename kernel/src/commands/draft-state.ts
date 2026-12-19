import type { ReadTransaction } from '../db/types.ts';
import type { FactId, Revision, Tick } from '../declarations/ids.ts';
import type { FactSnapshot, Json } from '../declarations/types.ts';

type DraftStateOptions = {
  readonly purpose?: string;
  readonly sticky?: boolean;
  readonly maySend?: (fact: FactSnapshot) => boolean;
};
type DraftRow = {
  readonly sticky: boolean; readonly type: string; readonly access_epoch: string | bigint | number;
  readonly purpose: unknown; readonly revision_purpose: unknown; readonly rev: number; readonly data: unknown;
};
const tickPattern = /^(?:0|[1-9][0-9]*)$/;

function toTick(value: string | bigint | number): Tick {
  if (typeof value === 'bigint' && value >= 0n) return value.toString() as Tick;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value) as Tick;
  if (typeof value === 'string' && tickPattern.test(value)) return value as Tick;
  throw new Error('Stored access epoch is invalid');
}
function toPurposeList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.length > 0)) return;
  return value as readonly string[];
}
function draftSnapshot(tx: ReadTransaction, id: FactId, row: DraftRow): FactSnapshot | undefined {
  const purpose = toPurposeList(row.revision_purpose);
  if (!purpose || !Number.isSafeInteger(row.rev) || row.rev < 1) return;
  try {
    return {
      ref: { learner: tx.learner, id, rev: row.rev as Revision },
      type: row.type, accessEpoch: toTick(row.access_epoch), value: row.data as Json, purpose,
    };
  } catch {
    return;
  }
}

export async function isUneditedCompanionDraft(
  tx: ReadTransaction, id: FactId, stickyOrOptions: boolean | DraftStateOptions = {},
) {
  const options: DraftStateOptions = typeof stickyOrOptions === 'boolean'
    ? { sticky: stickyOrOptions } : stickyOrOptions;
  const purpose = options.purpose ?? 'storage';
  if (!purpose) return false;
  const { rows: [row] } = await tx.query<DraftRow>(
    `SELECT f.sticky, f.type, f.access_epoch, f.purpose, r.purpose AS revision_purpose, r.rev, r.data
     FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
     WHERE f.learner_id=$1 AND f.id=$2 AND f.retracted_rev IS NULL AND r.kind='value'
       AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=f.learner_id AND t.kind='fact' AND t.id=f.id)
       AND ($3::text = ANY(f.purpose) OR 'all'=ANY(f.purpose))
       AND ($3::text = ANY(r.purpose) OR 'all'=ANY(r.purpose))`,
    [tx.learner, id, purpose],
  );
  if (!row || row.sticky || options.sticky === true) return false;
  const { rows: [birth] } = await tx.query<{ author: string; learnerEdited: boolean }>(
    `SELECT author, EXISTS (SELECT 1 FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND author='learner')
       AS "learnerEdited"
     FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND rev=1`,
    [tx.learner, id],
  );
  if (birth?.author !== 'companion' || birth.learnerEdited) return false;
  if (options.maySend) {
    const snapshot = draftSnapshot(tx, id, row);
    if (!snapshot) return false;
    try {
      if (options.maySend(snapshot) !== true) return false;
    } catch {
      return false;
    }
  }
  return true;
}
