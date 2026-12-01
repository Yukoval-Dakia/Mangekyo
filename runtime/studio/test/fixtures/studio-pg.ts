import type { DbTransaction, Tick } from '../../../../kernel/src/host-api.ts';
import { slotType } from '../../identity.ts';

export async function seedStudioFact(tx: DbTransaction, tick: Tick, id: string, type: string, data: unknown, purpose = ['teaching']) {
  const scope = { learner_id: tx.learner, purpose };
  await tx.insert('facts', { ...scope, id, type, current_rev: 1, created_tick: tick, changed_tick: tick });
  await tx.insert('fact_revs', {
    ...scope, sticky: false, fact_id: id, rev: 1, kind: 'value', author: 'learner', command_id: id, tick, data: JSON.stringify(data),
  });
}

export async function seedStudioReply(tx: DbTransaction, tick: Tick, {
  id, turnId, deriver = 'd', reply, manifest, rememberHead = false,
}: { id: string; turnId: string; deriver?: string; reply: object; manifest: object; rememberHead?: boolean }) {
  const scope = { learner_id: tx.learner, slot_type: slotType, slot_key: turnId, scope_keys: '{}' };
  await tx.insert('derivations', {
    ...scope, id, deriver, value: JSON.stringify({ action: 'companion_reply', model: 'm', ...reply }),
    lifecycle: 'effective', freshness: 'current', gather_tick: tick, effective_tick: tick, manifest: JSON.stringify(manifest),
  });
  await tx.insert('slot_state', { ...scope, current_id: id, ...(rememberHead ? { last_id: id, changed_tick: tick } : {}) });
}

export async function seedStudioTurn(
  tx: DbTransaction, tick: Tick, id: string, feedbackId: string, turn: object, reply: object, gatherTick: string = tick,
) {
  await seedStudioFact(tx, tick, id, 'activity.studyTurn', { caseId: 'companion', model: 'm', baseUrl: 'http://x', ...turn });
  await seedStudioReply(tx, tick, {
    id: feedbackId, turnId: id, reply,
    manifest: { version: 1, learner: tx.learner, purpose: 'teaching', gatherTick, inputs: [] },
  });
}
