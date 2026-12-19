import { queryOne, queryRows } from '../db/insert.ts';
import type { ReadTransaction } from '../db/types.ts';
import { factId, type FactId, type Revision } from '../declarations/ids.ts';
import type { FactSnapshot, ReadContext } from '../declarations/types.ts';
import { readAvailable } from './errors.ts';
import { grantChainSql } from './purpose-witness.ts';

export { readAvailable as readable };
export const readFactType = async (tx: ReadTransaction, id: FactId): Promise<string | null> =>
  (await queryOne<{ type: string }>(tx, 'SELECT type FROM facts WHERE learner_id=$1 AND id=$2', [tx.learner, id]))?.type ?? null;
export async function* readFactCollection(
  tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, types: readonly string[],
  options: { newestFirst?: boolean; idAscending?: boolean; pinTypes?: readonly string[] } = {},
) {
  const order = options.newestFirst ? (options.idAscending ? 'created_tick DESC, id' : 'created_tick DESC, id DESC') : 'created_tick, id';
  const rows = await queryRows<{ id: string; type: string; current_rev: Revision }>(
    tx, `SELECT id,type,current_rev FROM facts WHERE learner_id=$1 AND type=ANY($2::text[]) AND retracted_rev IS NULL ORDER BY ${order}`,
    [tx.learner, types],
  );
  for (const row of rows) {
    const mode = options.pinTypes?.includes(row.type)
      ? ({ mode: 'pinned', rev: row.current_rev } as const) : ({ mode: 'following' } as const);
    const value = await readAvailable(() => read.fact(factId(row.id), mode));
    if (value) yield value;
  }
}
export async function readValueRevisions(tx: ReadTransaction, read: Pick<ReadContext, 'fact'>, id: FactId) {
  const rows = await queryRows<{ rev: Revision }>(
    tx, "SELECT rev FROM fact_revs WHERE learner_id=$1 AND fact_id=$2 AND kind='value' ORDER BY rev", [tx.learner, id],
  );
  const versions: FactSnapshot[] = [];
  for (const { rev } of rows) {
    const value = await readAvailable(() => read.fact(id, { mode: 'pinned', rev }));
    if (value) versions.push(value);
  }
  return versions;
}
export const revisionsOnlyChangeGrants = async (tx: ReadTransaction, id: FactId, before: Revision, after: Revision) =>
  (await queryOne<{ unchanged: boolean }>(
    tx,
    grantChainSql('$1', '$2', '$3::int', '$4::int'),
    [tx.learner, id, before, after],
  ))?.unchanged === true;
