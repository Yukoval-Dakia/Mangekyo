import type { LearnerId } from '../declarations/ids.ts';
import type { DbQuery, DbTransaction, InsertOptions, InsertRow, QueryResult, ReadTransaction, SqlValue } from './types.ts';

const identifier = /^[a-z][a-z0-9_]*$/;
export type LearnerInsertScope = ReadTransaction & Pick<DbTransaction, 'insert'>;
export type MaybeLearnerQuery = DbQuery & Readonly<{ learner?: string }>;
export const queryOne = async <Row>(tx: DbQuery, sql: string, params: readonly SqlValue[] = []) =>
  (await tx.query<Row>(sql, params)).rows[0];
export const queryRows = async <Row>(tx: DbQuery, sql: string, params: readonly SqlValue[] = []) =>
  (await tx.query<Row>(sql, params)).rows;
export const requireLearner = (tx: MaybeLearnerQuery, id?: string): string => {
  const learner = id ?? tx.learner;
  if (!learner) throw new Error('Learner ID is required');
  return learner;
};
export function buildWhere(
  learnerCol: string, learner: string,
  spec: Readonly<{
    eq?: readonly (readonly [string, SqlValue | undefined])[];
    any?: readonly (readonly [string, readonly SqlValue[] | undefined, string?])[];
    cmp?: readonly (readonly [string, string, SqlValue | undefined, string?])[];
    raw?: readonly (string | false | null | undefined)[];
  }> = {},
) {
  if (spec.any?.some(([, vals]) => vals && !vals.length)) return null;
  const where = [`${learnerCol}=$1`], params: SqlValue[] = [learner];
  for (const r of spec.raw ?? []) if (r) where.push(r);
  for (const [col, val] of spec.eq ?? []) if (val !== undefined) where.push(`${col}=$${params.push(val)}`);
  for (const [col, vals, cast = 'text'] of spec.any ?? []) if (vals?.length) where.push(`${col}=ANY($${params.push(vals)}::${cast}[])`);
  for (const [col, op, val, cast] of spec.cmp ?? []) {
    if (val !== undefined) where.push(`${col}${op}$${params.push(val)}${cast ? `::${cast}` : ''}`);
  }
  return {
    where, params,
    tail: (order: string, limit?: number) =>
      `WHERE ${where.join(' AND ')} ORDER BY ${order}${limit === undefined ? '' : ` LIMIT $${params.push(limit)}`}`,
  };
}
export async function scopedInsert<Row>(
  tx: ReadTransaction, table: string, values: InsertRow | readonly InsertRow[], { ignoreConflict }: InsertOptions = {},
): Promise<QueryResult<Row>> {
  if (!identifier.test(table)) throw new Error('Invalid table name');
  const records: readonly InsertRow[] = Array.isArray(values) ? values : [values as InsertRow];
  if (!records.length) return { rows: [], rowCount: 0 };
  const columns = Object.keys(records[0]!);
  if (!columns.length || columns.some(col => !identifier.test(col))) throw new Error('Insert requires valid columns');
  for (const record of records) {
    if (record.learner_id !== tx.learner) throw new Error('Insert learner does not match transaction scope');
    if (Object.keys(record).length !== columns.length || columns.some(col => !Object.hasOwn(record, col))) {
      throw new Error('Insert rows must have the same columns');
    }
  }
  if (ignoreConflict !== undefined && ignoreConflict !== true &&
      (!ignoreConflict.length || ignoreConflict.some(col => !columns.includes(col)))) {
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
    const params = batch.map((_, r) => `(${columns.map((_, c) => `$${r * columns.length + c + 1}`).join(', ')})`).join(', ');
    const inserted = await tx.query<Row>(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${params}${conflict}`,
      batch.flatMap(record => columns.map(col => record[col]!)),
    );
    rowCount += inserted.rowCount;
    rows.push(...inserted.rows);
  }
  return { rows, rowCount };
}
export async function updateOrInsert(
  tx: LearnerInsertScope, update: () => Promise<QueryResult<unknown>>,
  table: string, values: InsertRow, conflictColumns: readonly string[],
) {
  const updated = await update();
  if (updated.rowCount) return updated;
  const inserted = await tx.insert(table, values, { ignoreConflict: conflictColumns });
  return inserted.rowCount ? inserted : update();
}
export function migrationInsertScope(tx: DbQuery, owner: string): LearnerInsertScope {
  const queryScope = { learner: owner as LearnerId, query: tx.query.bind(tx) };
  return { ...queryScope, insert: (table, values, options) => scopedInsert(queryScope, table, values, options) };
}
export async function insertMigratedRows(
  tx: DbQuery, table: string, rows: readonly (InsertRow & Readonly<{ learner_id: string }>)[], options?: InsertOptions,
) {
  const byLearner = new Map<string, InsertRow[]>();
  for (const row of rows) {
    let group = byLearner.get(row.learner_id);
    if (!group) byLearner.set(row.learner_id, group = []);
    group.push(row);
  }
  for (const [learner, group] of byLearner) await migrationInsertScope(tx, learner).insert(table, group, options);
}
