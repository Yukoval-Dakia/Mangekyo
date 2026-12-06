import type { ReadTransaction } from '@mangekyo/kernel';

export type SqlValue = string | number | bigint | boolean | null | Uint8Array | Date | readonly SqlValue[];
export type RetrievalTransaction = {
  readonly learner: string;
  query<Row>(sql: string, params?: readonly SqlValue[]): Promise<{ readonly rows: readonly Row[] }>;
};
export const asReadTx = (tx: RetrievalTransaction): ReadTransaction => tx as unknown as ReadTransaction;

const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export function vectorLiteral(vec: readonly number[]): string {
  return `[${vec.map(v => (Number.isFinite(v) ? v : 0)).join(',')}]`;
}

export async function detectPgVector(tx: RetrievalTransaction): Promise<{ schema: string | null; hasIterativeScan: boolean; dbNow: Date | null }> {
  const { rows: [row] } = await tx.query<{ schema: string | null; has_iter: boolean; db_now: Date | string | null }>(
    `SELECT
       (SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace WHERE e.extname='vector' LIMIT 1) AS schema,
       EXISTS (SELECT 1 FROM pg_settings WHERE name='hnsw.iterative_scan') AS has_iter,
       clock_timestamp() AS db_now`,
  ).catch(() => ({ rows: [] as { schema: string | null; has_iter: boolean; db_now: Date | string | null }[] }));
  const schema = row?.schema ?? null;
  const parsedNow = row?.db_now instanceof Date ? row.db_now : typeof row?.db_now === 'string' ? new Date(row.db_now) : null;
  return {
    schema: schema && IDENT_RE.test(schema) ? schema : null,
    hasIterativeScan: Boolean(row?.has_iter),
    dbNow: parsedNow && !Number.isNaN(parsedNow.getTime()) ? parsedNow : null,
  };
}

export async function enableHnswIterativeScan(tx: RetrievalTransaction, ignoreError = false): Promise<void> {
  const pending = tx.query('SET LOCAL hnsw.iterative_scan = relaxed_order');
  if (ignoreError) await pending.catch(() => {});
  else await pending;
}

export type RetrievalChannel = 'R1' | 'R2' | 'R3' | 'R4';
export type Witness = {
  readonly id: string;
  readonly rev: number;
  readonly epoch: string;
  readonly type: string;
  readonly mode?: 'following' | 'pinned';
};
export type ConclusionTier = 'explicit' | 'deductive' | 'inductive' | 'contradiction';
export type CognitiveState = 'active' | 'disputed' | 'resolved' | 'relapse_watch';
export type StalenessWatermark = {
  readonly scopeKey: string;
  readonly consolidatedTick: string;
  readonly latestRawTick: string;
  readonly stale: boolean;
};
export type Point = {
  readonly lane: 'soft';
  readonly topic: 'misconception' | 'mastery' | 'confusion' | 'attempt' | 'context';
  readonly text: string;
  readonly state: string;
  readonly why: string;
  readonly sourceRefs: readonly { id: string; rev: number }[];
  readonly factRef?: { id: string; rev: number };
  readonly conclusionTier?: ConclusionTier;
  readonly stale?: boolean;
  readonly priority: number;
  readonly truncated: boolean;
};
