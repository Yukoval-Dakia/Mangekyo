import type { LearnerId, Tick } from '../declarations/ids.ts';

export { learnerId } from '../declarations/ids.ts';
export type { LearnerId, Tick } from '../declarations/ids.ts';

export type SqlValue = string | number | bigint | boolean | null | Uint8Array | Date | readonly SqlValue[];
export type InsertRow = Readonly<Record<string, SqlValue>>;
export type InsertOptions = Readonly<{ ignoreConflict?: true | readonly string[] }>;
export type QueryResult<Row> = Readonly<{ rows: readonly Row[]; rowCount: number }>;
export type LearnerScope = Readonly<{ learner: LearnerId }>;
export type DbQuery = { query<Row>(sql: string, params?: readonly SqlValue[]): Promise<QueryResult<Row>> };
export const snapshotClock = Symbol('snapshotClock');
export const liveReadCheck = Symbol.for('@mangekyo.kernel.db.liveReadCheck');
export type ReadHead = { readonly id: string; readonly rev: number };
export type ReadTransaction = DbQuery & LearnerScope & {
  readonly [snapshotClock]?: () => Promise<Tick | undefined>;
  readonly [liveReadCheck]?: (epoch: Tick, head?: ReadHead) => Promise<boolean>;
};
export type DbTransaction = ReadTransaction & {
  insert<Row>(table: string, values: InsertRow | readonly InsertRow[], options?: InsertOptions): Promise<QueryResult<Row>>;
  /** Bind this adapter's db.query calls to the transaction for the duration of run. */
  withBoundQueries<Result>(run: () => Promise<Result>): Promise<Result>;
  withLearnerWrite<Result>(write: (tick: Tick) => Promise<Result>): Promise<Result>;
};
export type SnapshotOptions = Readonly<{ lockLearner?: boolean }>;
export type Db = DbQuery & {
  schemaTransaction<Result>(run: (tx: DbQuery) => Promise<Result>): Promise<Result>;
  snapshot<Result>(scope: LearnerScope, read: (tx: ReadTransaction) => Promise<Result>, options?: SnapshotOptions): Promise<Result>;
  tx<Result>(scope: LearnerScope, run: (tx: DbTransaction) => Promise<Result>): Promise<Result>;
  close(): Promise<void>;
};
