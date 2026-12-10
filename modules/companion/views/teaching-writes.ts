import { readSlotDerivations, type ReadTransaction } from '@mangekyo/kernel';

const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null);

export async function listPriorTeachingWrites<Receipt>(tx: ReadTransaction, slotType: string, turnIds: readonly string[]) {
  if (!turnIds.length) return { rows: [] as { id: string; writes: Receipt[] }[] };
  const derivs = await readSlotDerivations(tx, { slotTypes: [slotType], slotKeys: turnIds, lastOnly: true });
  return {
    rows: derivs.flatMap(d => (Array.isArray(rec(d.value)?.writes) ? [{ id: d.slotKey, writes: rec(d.value)!.writes as Receipt[] }] : [])),
  };
}
