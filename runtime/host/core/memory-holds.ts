import { readActiveMemoryHoldTargets, type ReadTransaction } from '@mangekyo/kernel/host-api';

export const listMemoryHolds = (tx: ReadTransaction): Promise<ReadonlySet<string>> =>
  readActiveMemoryHoldTargets(tx);
