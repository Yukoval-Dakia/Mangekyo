import type { ReadTransaction } from '@mangekyo/kernel/host-api';
import { optionalRecord } from '@mangekyo/module-activity/views/validation';
import { currentTakeaways } from '@mangekyo/module-companion/views/memory-claims';
import { allowsPersonalTakeaway } from '@mangekyo/module-content/views/textbook-elastic';

/** 仅供本人只读展示。currentTakeaways 已剔除撤回、失效及被替代项，按 changed_desc 返回。 */
export async function personalTakeaways(
  tx: ReadTransaction, allowed: ReadonlySet<string>, held: ReadonlySet<string>,
) {
  const latest = new Map<string, {
    text: string; savedAt?: string; purposes: readonly string[]; anchor: { id: string; rev: number };
  }>();
  if (!allowed.size) return latest;
  for (const row of await currentTakeaways(tx, 'storage')) {
    const data = optionalRecord(row.data);
    const conceptId = optionalRecord(data?.scope)?.object;
    if (typeof conceptId !== 'string' || !allowed.has(conceptId) || latest.has(conceptId) ||
        held.has(conceptId) || held.has(row.id) || !allowsPersonalTakeaway(row.purpose) || typeof data?.text !== 'string') continue;
    latest.set(conceptId, {
      text: data.text, purposes: row.purpose, anchor: { id: row.id, rev: row.currentRev },
      ...(typeof data.savedAt === 'string' && { savedAt: data.savedAt }),
    });
  }
  return latest;
}
