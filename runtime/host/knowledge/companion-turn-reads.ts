import {
  listTombstonedIds, manifestFactInputs, parseManifest, readSlotDerivations, revalidateManifest,
  type FactId, type ReadTransaction, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { confirmedTeachingMethod, learningToolsMethod, methodName, purpose, slotType } from '../core/identity.ts';

function companionFeedbackObject(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (obj.kind === 'value' && obj.value && typeof obj.value === 'object' && !Array.isArray(obj.value)) {
    return obj.value as Record<string, unknown>;
  }
  return obj;
}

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
    const val = companionFeedbackObject(d.value);
    return d.effectiveTick !== null && BigInt(d.effectiveTick) >= BigInt(d.gatherTick)
      && val?.action === 'companion_reply' && !Object.hasOwn(val, 'carePause')
      ? [{ id: d.slotKey, derivationId: d.id, effectiveTick: d.effectiveTick }] : [];
  });
}

export async function verifiedCompanionTurnInputs(
  tx: ReadTransaction, turnId: string, derivationId: string, held: ReadonlySet<string>,
): Promise<readonly { id: FactId; rev: Revision; accessEpoch: Tick }[] | undefined> {
  const [row] = await readSlotDerivations(tx, {
    slotTypes: [slotType], slotKey: turnId, id: derivationId,
    lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
  });
  if (!row || row.value == null || row.selectionEndedTick !== null || row.effectiveTick === null) return;
  if (BigInt(row.effectiveTick) < BigInt(row.gatherTick)) return;
  let manifest: ReturnType<typeof parseManifest>;
  try { manifest = parseManifest(row.manifest); } catch { return; }
  if (manifest.learner !== tx.learner || manifest.purpose !== purpose || manifest.gatherTick !== row.gatherTick) return;
  if ((await revalidateManifest(tx, manifest, purpose)).kind !== 'valid') return;
  const inputs = await manifestFactInputs(tx, manifest.inputs);
  if (!inputs.length || inputs.some(input => held.has(input.id))) return;
  const erased = await listTombstonedIds(tx, 'fact', [...new Set(inputs.map(i => i.id))]);
  if (erased.size > 0) return;
  return inputs.map(input => ({ id: input.id, rev: input.rev as Revision, accessEpoch: input.accessEpoch }));
}
