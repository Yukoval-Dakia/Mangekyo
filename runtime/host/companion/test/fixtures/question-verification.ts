import type { Db, FactId, LearnerId, Revision, Tick } from '../../../../../kernel/src/host-api.ts';
import { questionStateId, questionVerificationKey, questionVerificationMethodVersion, questionVerificationType } from '../../../../../modules/content/views/question-state.ts';
import { localVerificationExecution } from '../../../../../modules/content/samples/fixtures/question.ts';

export function readyVerification(ref: { id: FactId; rev: Revision; accessEpoch: string; recheck: number }, solution: string) {
  return {
    status: 'ready', basis: { ...ref, methodVersion: questionVerificationMethodVersion },
    invocations: ['i1', 'i2', 'i3', 'i4'], executions: ['1', '2', '3', '4'].map(localVerificationExecution), solutions: [solution],
  };
}

export async function readVerificationContext(db: Db, learner: LearnerId, id: FactId) {
  const stateId = await questionStateId(id);
  return db.snapshot({ learner }, async tx => {
    const { rows: [row] } = await tx.query<{ tick: Tick; recheck: number }>(
      `SELECT l.clock::text AS tick, (r.data->>'recheck')::int AS recheck FROM learners l JOIN facts f ON f.learner_id=l.id
       JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev) WHERE l.id=$1 AND f.id=$2`,
      [learner, stateId]);
    return row!;
  });
}

export async function seedVerification(db: Pick<Db, 'query'>, learner: LearnerId, ref: {
  id: FactId; rev: Revision; accessEpoch: Tick | string; recheck?: number;
}, tick: Tick | string, deriver: string, value: unknown, replacePending = false) {
  const key = questionVerificationKey(ref);
  const manifest = { version: 1, learner, purpose: 'teaching', gatherTick: tick, inputs: [
    { kind: 'fact', mode: 'following', id: ref.id, rev: ref.rev, accessEpoch: ref.accessEpoch },
  ] };
  const slot = [learner, questionVerificationType, key, ref.id];
  await db.query(`INSERT INTO derivations(learner_id,slot_type,slot_key,id,deriver,scope_keys,value,lifecycle,freshness,gather_tick,effective_tick,manifest)
    VALUES ($1,$2,$3,$4,$5,'{}',$6,'effective','current',$7,$7,$8)`,
    [...slot, deriver, JSON.stringify({ kind: 'value', value }), tick, JSON.stringify(manifest)]);
  await db.query(`INSERT INTO slot_state(learner_id,slot_type,slot_key,current_id,scope_keys) VALUES ($1,$2,$3,$4,'{}')` +
    (replacePending ? " ON CONFLICT (learner_id,slot_type,slot_key) DO UPDATE SET current_id=EXCLUDED.current_id,pending='none',last_error=NULL" : ''), slot);
}
