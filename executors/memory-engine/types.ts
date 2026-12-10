import {
  detectPgVectorSupport,
  enableHnswIterativeScan as enableKernelHnswIterativeScan,
  type ReadTransaction,
  vectorLiteral,
} from '@mangekyo/kernel';

export type { ConclusionTier, ContextWitness as Witness, StalenessWatermark } from '@mangekyo/contracts/learner-context';
export type { RecallCandidatePoint as Point } from '@mangekyo/contracts/recall';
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
export type CognitiveState = 'active' | 'disputed' | 'resolved' | 'relapse_watch';
