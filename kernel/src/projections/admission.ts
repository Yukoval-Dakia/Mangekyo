import { queryOne } from '../db/insert.ts';
import { withLearnerLock } from '../db/learner.ts';
import type { Db, LearnerScope, ReadTransaction } from '../db/types.ts';
import { liveHoldTargets } from './holds.ts';
import { patchEffectResult, recordCompletedEffect } from '../work/effects.ts';

type Task =
  | {
      kind: 'session-title'; ownerId: string; digest: string;
      label: 'companion:session-title'; stepKey: 'session-title:v1';
    }
  | { kind: 'weekly-lift'; ownerId: string; version: number };

const markers = `learner_id=$1 AND owner_kind='session' AND label=$2 AND state='done'
  AND provider_effect_id IS NULL`;
const now = 'floor(extract(epoch from statement_timestamp()) * 1000)::bigint';
const current = async (tx: ReadTransaction, task: Task) =>
  queryOne<{ rev: number; epoch: string }>(tx, `SELECT f.current_rev AS rev,l.auth_changed_tick::text AS epoch
    FROM facts f JOIN learners l ON l.id=f.learner_id
    WHERE f.learner_id=$1 AND f.id=$2 AND f.retracted_rev IS NULL
      AND NOT (ARRAY[f.id] && ${liveHoldTargets})
      AND (NOT $3::boolean OR (f.type='activity.studyTurn' AND f.purpose && ARRAY['teaching','all']::text[]))
      AND NOT EXISTS (SELECT FROM tombstones WHERE learner_id=$1 AND kind='fact' AND id=$2)`,
  [tx.learner, task.ownerId, task.kind === 'session-title']);

// One local admission receipt per key. No provider call or user payload in the marker.
// The lease recovers a crashed worker; the tick fences late cleanup and title publication.
export async function admitBackgroundTask(db: Db, scope: LearnerScope, task: Task) {
  const title = task.kind === 'session-title';
  const label = 'kagami:admit:' + task.kind;
  const ownerId = task.ownerId;
  const stepKey = title ? task.stepKey : String(task.version);
  const key = [scope.learner, label, ownerId, stepKey];
  const identity = { ownerKind: 'session', ownerId, stepKey, label } as const;
  const lease = await withLearnerLock(db, scope, async tx => {
    const head = await current(tx, task);
    if (!head) return;
    if (title && await queryOne(tx, `SELECT FROM effects WHERE learner_id=$1 AND owner_kind='session'
      AND owner_id=$2 AND step_key=$3 AND label=$4`, [scope.learner, ownerId, stepKey, task.label])) return;
    const state = await queryOne<{ busy: boolean; start: string }>(tx, `
      SELECT ${now}::text AS start, coalesce(bool_or(owner_id=$3 AND step_key=$4),false)
        OR ($5::boolean AND count(*) FILTER (WHERE result->>'phase'='running')>=3) AS busy
      FROM effects WHERE ${markers} AND (result->>'until')::bigint>${now}`, [...key, title]);
    if (!state || state.busy) return;
    return tx.withLearnerWrite(async tick => {
      await tx.query(`DELETE FROM effects WHERE ${markers} AND (result->>'until')::bigint<=$3`,
        [scope.learner, label, state.start]);
      const until = Number(state.start) + (title ? 60_000 : 30 * 60_000);
      await recordCompletedEffect(tx, tick, { ...identity, input: {}, result: { phase: 'running', until } });
      return { tick, head };
    });
  });
  if (!lease) return;
  return (value?: string) => withLearnerLock(db, scope, async tx => {
    const match = `${markers} AND owner_id=$3 AND step_key=$4 AND started_tick=$5 AND result->>'phase'='running'`;
    const args = [...key, lease.tick];
    const active = await queryOne<{ time: string }>(tx, `SELECT ${now}::text AS time FROM effects
      WHERE ${match} AND (result->>'until')::bigint>${now}`, args);
    if (!active) return;
    const head = title ? await current(tx, task) : undefined;
    await tx.withLearnerWrite(async tick => {
      const valid = head?.rev === lease.head.rev && head.epoch === lease.head.epoch;
      if (title && valid && !value) {
        await patchEffectResult(tx, { ...identity, startedTick: lease.tick },
          { phase: 'cooldown', until: Number(active.time) + 300_000 });
        return;
      }
      await tx.query(`DELETE FROM effects WHERE ${match}`, args);
      if (title && valid && value) {
        await recordCompletedEffect(tx, tick, {
          ownerKind: 'session', ownerId, stepKey, label: task.label, input: { digest: task.digest },
          result: { title: value },
        });
      }
    });
  });
}
