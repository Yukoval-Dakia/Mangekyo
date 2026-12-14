import type { ReadTransaction } from '@mangekyo/kernel/host-api';
import { optionalRecord } from '@mangekyo/module-activity/views/validation';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { allowsPersonalTakeaway } from '@mangekyo/module-content/views/textbook-elastic';

type RankedTakeaway = {
  text: string; savedAt?: string; savedMs: number; createdTick: bigint;
  purposes: readonly string[]; anchor: { id: string; rev: number };
};

function isNewerTakeaway(cand: RankedTakeaway, prev: RankedTakeaway): boolean {
  if (Number.isFinite(cand.savedMs) && Number.isFinite(prev.savedMs) && cand.savedMs !== prev.savedMs) {
    return cand.savedMs > prev.savedMs;
  }
  return cand.createdTick > prev.createdTick;
}

/** 仅供本人只读展示。currentTakeaways 已剔除撤回、失效及被替代项；按保存时间/创建顺序择新，避免授权变更倒退到旧口诀。 */
export async function personalTakeaways(
  tx: ReadTransaction, allowed: ReadonlySet<string>, held: ReadonlySet<string>,
) {
  const latest = new Map<string, RankedTakeaway>();
  if (!allowed.size) return latest;
  for (const row of await currentTakeaways(tx, 'storage')) {
    const data = optionalRecord(row.data);
    const conceptId = optionalRecord(data?.scope)?.object;
    if (typeof conceptId !== 'string' || !allowed.has(conceptId) ||
        held.has(conceptId) || held.has(row.id) || !allowsPersonalTakeaway(row.purpose) || typeof data?.text !== 'string') continue;
    const savedAt = typeof data.savedAt === 'string' ? data.savedAt : undefined;
    const candidate: RankedTakeaway = {
      text: data.text, savedMs: savedAt ? Date.parse(savedAt) : Number.NaN, createdTick: BigInt(row.createdTick),
      purposes: row.purpose, anchor: { id: row.id, rev: row.currentRev },
      ...(savedAt && { savedAt }),
    };
    const prev = latest.get(conceptId);
    if (!prev || isNewerTakeaway(candidate, prev)) latest.set(conceptId, candidate);
  }
  return latest;
}
