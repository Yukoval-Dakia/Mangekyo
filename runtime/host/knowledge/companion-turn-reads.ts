import { readSlotDerivations, type ReadTransaction } from '@mangekyo/kernel';
import { confirmedTeachingMethod, learningToolsMethod, methodName, slotType } from '../core/identity.ts';

export async function completedCompanionTurn(tx: ReadTransaction, id: string) {
  const methods = [methodName, confirmedTeachingMethod, learningToolsMethod];
  return (await listCompletedCompanionTurns(tx, slotType, methods, id))[0];
}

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
      ? [{ id: d.slotKey, derivationId: d.id, effectiveTick: d.effectiveTick }] : [];
  });
}
