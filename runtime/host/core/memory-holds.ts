import {
  bindFactMemoryHolds, isFactMemoryHeld, readActiveMemoryHoldTargets, type FactId, type ReadTransaction,
} from '@mangekyo/kernel/host-api';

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

export const listMemoryHolds = (tx: ReadTransaction): Promise<ReadonlySet<string>> =>
  readActiveMemoryHoldTargets(tx);
