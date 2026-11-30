import type { LearnerId } from '../declarations/ids.ts';
import type { DbQuery, DbTransaction, InsertOptions, InsertRow, QueryResult, ReadTransaction } from './types.ts';

const identifier = /^[a-z][a-z0-9_]*$/;
export type LearnerInsertScope = ReadTransaction & Pick<DbTransaction, 'insert'>;

export async function scopedInsert<Row>(
  tx: ReadTransaction,
  table: string,
  values: InsertRow | readonly InsertRow[],
  { ignoreConflict }: InsertOptions = {},
): Promise<QueryResult<Row>> {
  if (!identifier.test(table)) throw new Error('Invalid table name');
  const records: readonly InsertRow[] = Array.isArray(values) ? values : [values as InsertRow];
  if (records.length === 0) return { rows: [], rowCount: 0 };
  const columns = Object.keys(records[0]!);
  if (columns.length === 0 || columns.some(column => !identifier.test(column))) {
    throw new Error('Insert requires valid columns');
  }
  for (const record of records) {
    if (record.learner_id !== tx.learner) throw new Error('Insert learner does not match transaction scope');
    if (Object.keys(record).length !== columns.length || columns.some(column => !Object.hasOwn(record, column))) {
      throw new Error('Insert rows must have the same columns');
    }
  }
  if (ignoreConflict !== undefined && ignoreConflict !== true &&
      (ignoreConflict.length === 0 || ignoreConflict.some(column => !columns.includes(column)))) {
    throw new Error('Invalid insert conflict columns');
  }
  const conflict = ignoreConflict === true ? ' ON CONFLICT DO NOTHING'
    : ignoreConflict ? ` ON CONFLICT (${ignoreConflict.join(', ')}) DO NOTHING` : '';
  const batchSize = Math.min(500, Math.floor(65_000 / columns.length));
  if (batchSize < 1) throw new Error('Insert exceeds the parameter limit');
  const rows: Row[] = [];
  let rowCount = 0;
  for (let offset = 0; offset < records.length; offset += batchSize) {
    const batch = records.slice(offset, offset + batchSize);
    const parameters = batch
      .map((_, row) => `(${columns.map((_, column) => `$${row * columns.length + column + 1}`).join(', ')})`)
      .join(', ');
    const inserted = await tx.query<Row>(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${parameters}${conflict}`,
      batch.flatMap(record => columns.map(column => record[column]!)),
    );
    rowCount += inserted.rowCount;
    rows.push(...inserted.rows);
  }
  return { rows, rowCount };
}

/** Ignore only the specified unique conflict so a retry can use the same transaction. */
export async function updateOrInsert(
  tx: LearnerInsertScope, update: () => Promise<QueryResult<unknown>>,
  table: string, values: InsertRow, conflictColumns: readonly string[],
) {
  const updated = await update();
  if (updated.rowCount) return updated;
  const inserted = await tx.insert(table, values, { ignoreConflict: conflictColumns });
  return inserted.rowCount ? inserted : update();
}

/** Bind a learner to an existing migration transaction without changing its historical tick. */
export function migrationInsertScope(tx: DbQuery, owner: string): LearnerInsertScope {
  const queryScope = { learner: owner as LearnerId, query: tx.query.bind(tx) };
  return { ...queryScope, insert: (table, values, options) => scopedInsert(queryScope, table, values, options) };
}

export async function insertMigratedRows(
  tx: DbQuery, table: string, rows: readonly (InsertRow & { readonly learner_id: string })[], options?: InsertOptions,
) {
  const byLearner = new Map<string, InsertRow[]>();
  for (const row of rows) {
    const group = byLearner.get(row.learner_id);
    if (group) group.push(row);
    else byLearner.set(row.learner_id, [row]);
  }
  for (const [learner, group] of byLearner) await migrationInsertScope(tx, learner).insert(table, group, options);
}
