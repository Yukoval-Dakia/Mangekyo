import { readSlotDerivations, type ReadTransaction } from '@mangekyo/kernel';

export async function listCompletedCompanionTurns(
  tx: ReadTransaction, slotType: string, teachingMethods: readonly string[], slotKey?: string,
) {
  const rows = await readSlotDerivations(tx, {
    slotTypes: [slotType], derivers: teachingMethods, ...(slotKey !== undefined ? { slotKey } : {}), isShadow: false, lastOnly: true,
  });
  return rows.flatMap(d => {
    const val = d.value && typeof d.value === 'object' && !Array.isArray(d.value) ? (d.value as Record<string, unknown>) : undefined;
    return d.effectiveTick !== null && BigInt(d.effectiveTick) >= BigInt(d.gatherTick)
      && val?.action === 'companion_reply' && !Object.hasOwn(val, 'carePause')
      ? [{ id: d.slotKey, effectiveTick: d.effectiveTick }] : [];
  });
}
