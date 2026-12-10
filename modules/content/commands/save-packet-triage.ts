import { defineCommand, factId, type FactWrite, type Json } from '@mangekyo/kernel';
import { findFact } from '../views/parse.ts';
import {
  allTriagedItems, packetTriageType, parsePacketTriageRecord, savePacketTriageCommand, type PacketTriageRecord,
} from '../views/packet-triage.ts';

type SaveTriage = { readonly id: string } & (
  | Pick<PacketTriageRecord, 'base' | 'freshness'>
  | { readonly itemId: string; readonly decision: 'keep' | 'skip' }
);
export default defineCommand({
  type: savePacketTriageCommand, requiredPurpose: 'storage', destructive: true,
  schema: { parse(input: unknown): SaveTriage {
    const change = input as SaveTriage;
    factId(change.id);
    if ('base' in change) parsePacketTriageRecord({ ...change, overrides: {} });
    else if (!change.itemId || (change.decision !== 'keep' && change.decision !== 'skip')) throw new Error('划题选择无效。');
    return change;
  } },
  async write(ctx, change): Promise<readonly FactWrite[]> {
    const id = factId(change.id);
    const fact = await findFact(ctx.read, id);
    if (fact && fact.type !== packetTriageType) throw new Error('划题记录类型无效。');
    const prev = fact ? parsePacketTriageRecord(fact.value) : null;
    const next: PacketTriageRecord | null = 'base' in change
      ? { base: change.base, freshness: change.freshness, overrides: prev?.overrides ?? {} }
      : prev && allTriagedItems(prev.base).some(i => i.id === change.itemId)
        ? { ...prev, overrides: { ...prev.overrides, [change.itemId]: change.decision } }
        : null;
    if (!next) return [];
    const data = next as unknown as Json;
    return fact
      ? [{ kind: 'correct', id, expectedRev: fact.ref.rev, data }]
      : [{ kind: 'create', id, factType: packetTriageType, purpose: ['storage'], data }];
  },
});
