import { listLiveFactRows, listPendingProposals, listWorkByFamily, type FactId, type ReadTransaction, type Tick } from '../../../kernel/src/host-api.ts';
import { memoryHoldType } from '../../../modules/companion/memory-keypoints.ts';

type ActivityReadScope = ReadTransaction;

const FACT_REV = 'FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)';
const notErased = (a = 'f') => `NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=${a}.learner_id AND t.kind='fact' AND t.id=${a}.id)`;
const liveForPurpose = (p: string, f = 'f', r = 'r') =>
  `${f}.retracted_rev IS NULL AND ${r}.kind='value' AND ${f}.purpose && ARRAY[${p},'all']::text[] AND ${r}.purpose && ARRAY[${p},'all']::text[] AND ${notErased(f)}`;
const asObj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

export const listAiActivityWork = (tx: ActivityReadScope, feedbackSlot: string) =>
  tx.query<{
    id: string; family: string; slot_type: string; slot_key: string; deriver: string; state: string;
    requested_tick: Tick; generation: number; pending: string | null; scope_keys: unknown;
    spec: unknown; chain_id: string | null; hop_count: number | null;
  }>(
    `SELECT w.id, w.family, w.slot_type, w.slot_key, w.deriver, w.state, w.requested_tick::text, w.generation::int,
            s.pending, s.scope_keys, w.spec, w.chain_id, w.hop_count
     FROM work w LEFT JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(w.learner_id,w.slot_type,w.slot_key)
     WHERE w.learner_id=$1 AND w.state IN ('pending','ready','waiting','blocked') AND NOT (w.slot_type=$2 AND w.state='blocked')
     ORDER BY w.requested_tick DESC, w.id LIMIT 48`,
    [tx.learner, feedbackSlot],
  );

export const listAiActivityCompletedTodos = (tx: ActivityReadScope) =>
  listWorkByFamily(tx, { families: ['todo', 'routed_todo'], states: ['satisfied', 'unavailable'], limit: 24, order: 'coalesced' });

export const listAiActivityFeedback = (tx: ActivityReadScope, feedbackSlot: string) =>
  tx.query<{ slot_key: string; effective_tick: Tick; manifest: unknown; value: unknown }>(
    `SELECT d.slot_key, d.effective_tick::text, d.manifest, d.value
     FROM slot_state s
     JOIN derivations d ON (d.learner_id,d.id)=(s.learner_id,s.current_id)
     JOIN facts f ON (f.learner_id,f.id)=(s.learner_id,s.slot_key)
     WHERE s.learner_id=$1 AND s.slot_type=$2 AND d.lifecycle='effective' AND d.selection_ended_tick IS NULL
       AND d.invalidated_tick IS NULL AND NOT d.is_shadow AND f.retracted_rev IS NULL
       AND NOT COALESCE(d.value ? 'carePause', FALSE) AND ${notErased()}
     ORDER BY d.effective_tick DESC, d.id DESC LIMIT 24`,
    [tx.learner, feedbackSlot],
  );

export const listAiActivityEffects = (tx: ActivityReadScope) =>
  tx.query<{
    owner_kind: 'derivation' | 'session'; owner_id: string; step_key: string; label: string;
    state: 'started' | 'done' | 'unknown'; budget_route: string | null; reserved_usd_micros: string | null;
    actual_usd_micros: string | null; started_tick: Tick; ended_tick: Tick | null; result: unknown;
    input_model: string | null; fact_retracted: boolean | null; fact_erased: boolean;
  }>(
    `SELECT e.owner_kind, e.owner_id, e.step_key, e.label, e.state, e.budget_route,
            e.reserved_usd_micros::text, e.actual_usd_micros::text, e.started_tick::text, e.ended_tick::text,
            e.result, e.input->>'model' AS input_model, (f.retracted_rev IS NOT NULL) AS fact_retracted,
            EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=e.learner_id AND t.kind='fact' AND t.id=e.owner_id) AS fact_erased
     FROM effects e LEFT JOIN facts f ON e.owner_kind='session' AND f.learner_id=e.learner_id AND f.id=e.owner_id
     WHERE e.learner_id=$1 AND e.label NOT LIKE 'local:%'
       AND (e.reserved_usd_micros IS NOT NULL OR e.provider_effect_id IS NOT NULL OR e.label='teaching-model')
     ORDER BY e.started_tick DESC, e.owner_id, e.step_key LIMIT 24`,
    [tx.learner],
  );

export const listAiActivityProposals = (tx: ActivityReadScope) => listPendingProposals(tx, 128);

export const listAiActivityWorksheets = async (tx: ActivityReadScope, factType: string) => ({
  rows: (await listLiveFactRows(tx, { types: [factType], order: 'changed_desc', limit: 12 })).map(r => ({ id: r.id as string, tick: r.changedTick })),
});

export const listAiActivityExternalSelections = async (tx: ActivityReadScope, factType: string) => ({
  rows: (await listLiveFactRows(tx, { types: [factType], order: 'changed_desc', limit: 16 })).map(r => {
    const idField = asObj(r.data)?.id;
    return { id: r.id as string, selection_id: typeof idField === 'string' ? idField : null, tick: r.changedTick };
  }),
});

export const listScopedUnderstandingIds = async (tx: ReadTransaction, factType: string, context: string | null, linked: readonly string[] = []) => {
  const targets = new Set(context ? [context, ...linked] : linked);
  const rows = (await listLiveFactRows(tx, { types: [factType], purpose: 'teaching', order: 'changed_desc' }))
    .filter(r => {
      const d = asObj(r.data);
      const scope = asObj(d?.scope);
      return d?.version === '2' && !('belief' in d) && (scope?.kind === 'general' || (typeof scope?.object === 'string' && targets.has(scope.object)));
    })
    .slice(0, 24)
    .map(r => ({ id: r.id as string }));
  return { rows };
};

export const listScopedMemoryIds = (
  tx: ReadTransaction, preferenceType: string | null, memoryType: string | null,
  scopeJson: string, linksJson: string, includeUnavailable = false,
) => tx.query<{ id: string; type: string }>(
  `SELECT id,type FROM (SELECT f.id,f.type,f.changed_tick,
     row_number() OVER (PARTITION BY f.type ORDER BY f.changed_tick DESC,f.id) AS position
   ${FACT_REV} WHERE f.learner_id=$1 AND ($6::boolean OR (${liveForPurpose("'teaching'")}))
     AND ((f.type=$2 AND $4::jsonb @> (r.data->'scope')) OR (f.type=$3 AND r.data->'scope'->>'subject'=$4::jsonb->>'subject'
       AND (r.data->'scope'->>'activity' IS NULL OR r.data->'scope'->>'activity'=$4::jsonb->>'activity')
       AND EXISTS (SELECT 1 FROM jsonb_array_elements($5::jsonb) AS matched(link) WHERE r.data->'links' @> jsonb_build_array(matched.link))))
   ) eligible WHERE position<=24 ORDER BY changed_tick DESC,id`,
  [tx.learner, preferenceType, memoryType, scopeJson, linksJson, includeUnavailable],
);

export const listPausedMemoryTargets = async (tx: ReadTransaction, factType: string) => ({
  rows: (await listLiveFactRows(tx, { types: [factType] }))
    .filter(r => asObj(r.data)?.held === true && typeof asObj(r.data)?.target === 'string')
    .map(r => ({ target: asObj(r.data)!.target as string })),
});

export async function listMemoryHolds(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  const { rows } = await listPausedMemoryTargets(tx, memoryHoldType);
  return new Set(rows.map(row => row.target));
}

export const readMemoryChangeCounts = async (tx: ReadTransaction, factType: string, since: string) => {
  let corrections = 0;
  let forgotten = 0;
  for (const r of await listLiveFactRows(tx, { types: [factType] })) {
    const d = asObj(r.data);
    if (typeof d?.managed_at === 'string' && d.managed_at >= since) {
      if (d.action === 'correct') corrections++;
      else if (d.action === 'forget') forgotten++;
    }
  }
  return { rows: [{ corrections, forgotten }] };
};

const acceptedForeground = `FROM slot_state s
  JOIN derivations d ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.current_id)
  JOIN facts t ON (t.learner_id,t.id)=(s.learner_id,s.slot_key)
  JOIN fact_revs tr ON (tr.learner_id,tr.fact_id,tr.rev)=(t.learner_id,t.id,t.current_rev)
  WHERE s.learner_id=$1 AND s.slot_type=$2 AND d.deriver=$3 AND d.lifecycle='effective'
    AND NOT d.is_shadow AND d.invalidated_tick IS NULL AND d.selection_ended_tick IS NULL
    AND d.effective_tick >= d.gather_tick AND d.value ? 'foregroundDigest'
    AND t.type='activity.studyTurn' AND ${liveForPurpose('$4::text', 't', 'tr')} AND NOT (d.value ? 'carePause')`;

export const completedCompanionTurns = `SELECT s.slot_key AS id, d.effective_tick
  FROM slot_state s JOIN derivations d ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.last_id)
  WHERE s.learner_id=$1 AND s.slot_type=$2 AND d.deriver=ANY($3::text[]) AND NOT d.is_shadow
    AND d.effective_tick>=d.gather_tick AND d.value->>'action'='companion_reply' AND NOT (d.value ? 'carePause')`;

export const readResearchWatermark = (tx: ReadTransaction, slotType: string, teachingMethods: readonly string[], purpose: string) =>
  tx.query<{ observed: Tick; reviewed: Tick }>(
    `SELECT GREATEST(
       COALESCE((SELECT max(changed_tick) FROM facts WHERE learner_id=$1),0),
       COALESCE((SELECT max(done.effective_tick) FROM (${completedCompanionTurns}) done
         JOIN facts f ON (f.learner_id,f.id)=($1,done.id)
         JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,f.current_rev)
         WHERE f.type='activity.studyTurn' AND f.retracted_rev IS NULL AND r.kind='value'
           AND f.purpose && ARRAY[$4::text,'all'] AND r.purpose && ARRAY[$4::text,'all']),0)
     )::text AS observed,
     COALESCE((SELECT fact_tick FROM working_todo_watermarks WHERE learner_id=$1),0)::text AS reviewed`,
    [tx.learner, slotType, teachingMethods, purpose],
  );

export const listResearchForeground = <Digest>(
  tx: ReadTransaction, slotType: string, methodName: string, purpose: string, reviewed: Tick, limit: number,
) => tx.query<{ id: string; turn_id: string; digest: Digest | null; manifest: unknown }>(
  `SELECT d.id, d.slot_key AS turn_id, d.value->'foregroundDigest' AS digest, d.manifest
   ${acceptedForeground} AND d.effective_tick>$5::bigint ORDER BY d.effective_tick DESC,d.id LIMIT $6`,
  [tx.learner, slotType, methodName, purpose, reviewed, limit],
);

export const listResearchDeltas = (
  tx: ReadTransaction, reviewed: Tick, settingsType: string, attemptType: string, worksheetType: string,
  goalType: string, taskType: string, purpose: string, limit: number, retentionPermissionType: string,
) => tx.query<{ id: string; type: string; rank: number }>(
  `SELECT id, type, rank::int FROM (
     SELECT f.id, f.type, f.changed_tick, row_number() OVER (PARTITION BY f.type ORDER BY f.changed_tick DESC, f.id) AS rank
     ${FACT_REV} WHERE f.learner_id=$1 AND f.type IN ($3,$4,$5,$6,$7,$10)
       AND (CASE WHEN f.type=$5 THEN f.created_tick ELSE f.changed_tick END) > $2::bigint AND ${liveForPurpose('$8::text')}
   ) changed WHERE rank <= $9 ORDER BY changed_tick, id`,
  [tx.learner, reviewed, settingsType, attemptType, worksheetType, goalType, taskType, purpose, limit, retentionPermissionType],
);

export const listResearchReviewAttempts = (
  tx: ReadTransaction, attemptType: string, purpose: string, recentLimit: number, discovery: boolean, retentionPermissionType: string,
) => tx.query<{ id: string; recent: boolean }>(
  `WITH attempts AS (
     SELECT f.id, f.type, f.created_tick, r.data, row_number() OVER (ORDER BY f.created_tick DESC, f.id) <= $4 AS recent
     ${FACT_REV} WHERE f.learner_id=$1 AND f.type IN ($2,$6) AND ${liveForPurpose('$3::text')}
   ) SELECT id, recent FROM attempts
   WHERE (type=$2 AND (recent OR ($5 AND data @> '{"feedback":[{"result":"incorrect"}]}')))
      OR (type=$6 AND $5 AND data @> '{"allowed":true}') ORDER BY created_tick DESC, id`,
  [tx.learner, attemptType, purpose, recentLimit, discovery, retentionPermissionType],
);

export const findResearchReviewWork = (
  tx: ReadTransaction, publishedId: string, dedupKey: string, sourceRevisionJson: string, settingsRevision: string,
) => tx.query(
  `SELECT 1 FROM facts WHERE learner_id=$1 AND id=$2 UNION ALL SELECT 1 FROM work
   WHERE family='todo' AND learner_id=$1 AND dedup_key=$3 AND spec->'sourceFactRev'=$4::jsonb AND spec->>'settingsRevision'=$5 LIMIT 1`,
  [tx.learner, publishedId, dedupKey, sourceRevisionJson, settingsRevision],
);

export const listPendingReviewTodos = async (tx: ReadTransaction, limit: number) => ({
  rows: (await listWorkByFamily(tx, { families: ['todo'], states: ['pending', 'ready', 'waiting'], limit, order: 'registered' })).rows.map(r => ({ todo_id: r.slot_key })),
});

export const readGrantedCorrectionBirth = (
  tx: ReadTransaction, correctionId: FactId, recordCommand: string, grantedId: FactId, grantedRev: number, grantCommand: string,
) => tx.query<{ tick: Tick }>(
  `SELECT r.tick::text FROM fact_revs r
   JOIN commands c ON (c.learner_id,c.id)=(r.learner_id,r.command_id)
   JOIN fact_revs g ON (g.learner_id,g.fact_id,g.rev)=(r.learner_id,$4,$5)
   JOIN commands a ON (a.learner_id,a.id)=(g.learner_id,g.command_id)
   WHERE r.learner_id=$1 AND r.fact_id=$2 AND r.rev=1 AND r.author='learner' AND r.kind='value'
     AND c.type=$3 AND c.state='done' AND g.author='learner' AND g.kind='value' AND g.tick<r.tick
     AND a.type=$6 AND a.state='done' AND a.input#>'{input,allowed}'='true'::jsonb`,
  [tx.learner, correctionId, recordCommand, grantedId, grantedRev, grantCommand],
);
