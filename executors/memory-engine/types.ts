import {
  detectPgVectorSupport,
  enableHnswIterativeScan as enableKernelHnswIterativeScan,
  vectorLiteral,
  type ReadTransaction,
} from '@mangekyo/kernel';

export { vectorLiteral };
export type SqlValue = string | number | bigint | boolean | null | Uint8Array | Date | readonly SqlValue[];
export type RetrievalTransaction = {
  readonly learner: string;
  query<Row>(sql: string, params?: readonly SqlValue[]): Promise<{ readonly rows: readonly Row[] }>;
};
export const asReadTx = (tx: RetrievalTransaction): ReadTransaction => tx as unknown as ReadTransaction;

export async function detectPgVector(
  tx: RetrievalTransaction,
): Promise<{ schema: string | null; hasIterativeScan: boolean; dbNow: Date | null }> {
  const { schema, hasIterativeScan, dbNow } = await detectPgVectorSupport(asReadTx(tx));
  return { schema, hasIterativeScan, dbNow };
}

export const enableHnswIterativeScan = (tx: RetrievalTransaction, ignoreError = false): Promise<void> =>
  enableKernelHnswIterativeScan(asReadTx(tx), ignoreError);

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
