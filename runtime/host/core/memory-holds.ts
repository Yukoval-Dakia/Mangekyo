import { listLiveFactRows, type ReadTransaction } from '@mangekyo/kernel';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';

const asObject = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export async function listMemoryHolds(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  return new Set(
    (await listLiveFactRows(tx, { types: [memoryHoldType] }))
      .flatMap(row =>
        asObject(row.data)?.held === true && typeof asObject(row.data)?.target === 'string'
          ? [asObject(row.data)!.target as string]
          : [],
      ),
  );
}
