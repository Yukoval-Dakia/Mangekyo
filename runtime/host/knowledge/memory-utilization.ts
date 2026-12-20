import { recordMemoryUtilization, teachingMemoryUse } from '@mangekyo/executor-memory-engine/utilization';
import {
  bindExposureSources, listLiveFactRows, readExposureBindings, type DbTransaction,
} from '@mangekyo/kernel/host-api';
import { studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import { permitsRecallFact } from './companion-recall.ts';
import { listMemoryHolds } from './memory-holds.ts';

// Reopen the current authorization chain inside the publication transaction. Neither
// a citation supplied by the model nor an exemption for explicitly opened work suffices.
export async function publishRecallUsage(
  tx: DbTransaction, scene: 'companion_turn' | 'classroom_prep', turn: string,
  exposures: Parameters<typeof teachingMemoryUse>[0], message: string,
) {
  const items = teachingMemoryUse(exposures, message);
  if (!items.length) return;
  const bindings = await readExposureBindings(tx, items.map(item => item.fact.id));
  const held = await listMemoryHolds(tx);
  const exposedIds = new Set(bindings.map(b => b.id));
  const ids = [...new Set([turn, ...bindings.flatMap(b => [b.id, ...b.basis])])];
  const allowed = new Map<string, string>();
  for (const row of await listLiveFactRows(tx, { ids, purpose: 'teaching' })) {
    const source = { type: row.type, purpose: row.purpose, value: row.data };
    const allowCitedTurnSource = !exposedIds.has(row.id);
    if (
      held.has(row.id) || isCuriosityIsolated(source) ||
      !permitsRecallFact(source, { allowCitedTurnSource })
    ) continue;
    if (row.id === turn && row.type !== studyTurnType) continue;
    allowed.set(row.id, row.accessEpoch);
  }
  if (!allowed.has(turn)) return;
  const admitted = bindings.filter(b => b.basis.every(id => allowed.has(id)) &&
    allowed.get(b.id) === b.epoch && exposures.some(e => e.id === b.id && e.rev === b.rev && e.epoch === b.epoch));
  if (!admitted.length) return;
  const targets = new Set(admitted.map(b => b.id));
  await recordMemoryUtilization(tx, scene, turn, items.filter(item => targets.has(item.fact.id)));
  await bindExposureSources(tx, turn, admitted);
}
