import {
  bindFactMemoryHolds, isFactMemoryHeld, listLiveFactRows, type FactId, type ReadTransaction,
} from '@mangekyo/kernel';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';

const asObject = (value: unknown) =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export type MemoryHoldChecker = (id: FactId) => Promise<boolean> | boolean;

export function createMemoryHoldChecker(
  tx: ReadTransaction,
  held?: ReadonlySet<string>,
): (id: FactId) => Promise<boolean> {
  if (held) return async id => held.has(id);
  const reader = bindFactMemoryHolds({}, tx);
  const cache = new Map<string, Promise<boolean>>();
  return id => {
    let hit = cache.get(id);
    if (!hit) {
      hit = isFactMemoryHeld(reader, id);
      cache.set(id, hit);
    }
    return hit;
  };
}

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
