import { isDeepStrictEqual } from 'node:util';
import { listFactsStatus, listLiveFactRows, listWorkByFamily, readFactCommandBirth, readFactOrigin, type FactId, type ReadTransaction, type Revision, type Tick } from '../../../kernel/src/host-api.ts';
import { memoryHoldType } from '../../../modules/companion/memory-keypoints.ts';

const notErased = (a = 'f') => `NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.learner_id=${a}.learner_id AND t.kind='fact' AND t.id=${a}.id)`;
const liveForPurpose = (p: string, f = 'f', r = 'r') =>
  `${f}.retracted_rev IS NULL AND ${r}.kind='value' AND ${f}.purpose && ARRAY[${p},'all']::text[] AND ${r}.purpose && ARRAY[${p},'all']::text[] AND ${notErased(f)}`;
const asObj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const compareIdAsc = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const ALL_WORK_STATES = ['pending', 'ready', 'waiting', 'satisfied', 'cancelled', 'blocked', 'unavailable', 'denied'] as const;

function jsonContains(superset: unknown, subset: unknown): boolean {
  if (subset === null || typeof subset !== 'object') return superset === subset;
  if (Array.isArray(subset)) return Array.isArray(superset) && subset.every(item => superset.some(cand => jsonContains(cand, item)));
  if (!superset || typeof superset !== 'object' || Array.isArray(superset)) return false;
  const sup = superset as Record<string, unknown>;
  return Object.entries(subset as Record<string, unknown>).every(([k, v]) => Object.hasOwn(sup, k) && jsonContains(sup[k], v));
}

export const listAiActivityWork = (tx: ReadTransaction, feedbackSlot: string) =>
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

export const listAiActivityFeedback = (tx: ReadTransaction, feedbackSlot: string) =>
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

export const listAiActivityEffects = (tx: ReadTransaction) =>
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

export async function listScopedMemoryIds(
  tx: ReadTransaction, preferenceType: string | null, memoryType: string | null,
  scopeJson: string, linksJson: string, includeUnavailable = false,
) {
  const types = [preferenceType, memoryType].filter((t): t is string => Boolean(t));
  if (!types.length) return { rows: [] as { id: string; type: string }[] };
  const scope = asObj(JSON.parse(scopeJson)) ?? {};
  const links: unknown[] = JSON.parse(linksJson);
  const live = await listLiveFactRows(tx, { types, ...(includeUnavailable ? {} : { purpose: 'teaching' }), order: 'changed_desc' });
  const counts = new Map<string, number>();
  const picked: { id: string; type: string; changedTick: string }[] = [];
  for (const row of live) {
    const d = asObj(row.data);
    if (!d) continue;
    let matches = false;
    if (preferenceType && row.type === preferenceType) {
      matches = d.scope !== undefined && jsonContains(scope, d.scope);
    } else if (memoryType && row.type === memoryType) {
      const rs = asObj(d.scope);
      const subjectOk = typeof rs?.subject === 'string' && typeof scope.subject === 'string' && rs.subject === scope.subject;
      const activityOk = rs?.activity == null || (typeof scope.activity === 'string' && String(rs.activity) === scope.activity);
      const linkOk = Array.isArray(d.links) && links.some(link => (d.links as unknown[]).some(entry => jsonContains(entry, link)));
      matches = subjectOk && activityOk && linkOk;
    }
    if (!matches) continue;
    const count = (counts.get(row.type) ?? 0) + 1;
    counts.set(row.type, count);
    if (count <= 24) picked.push({ id: row.id, type: row.type, changedTick: row.changedTick });
  }
  picked.sort((a, b) => {
    const diff = BigInt(b.changedTick) - BigInt(a.changedTick);
    return diff !== 0n ? (diff > 0n ? 1 : -1) : compareIdAsc(a.id, b.id);
  });
  return { rows: picked.map(({ id, type }) => ({ id, type })) };
}

export async function listMemoryHolds(tx: ReadTransaction): Promise<ReadonlySet<string>> {
  return new Set(
    (await listLiveFactRows(tx, { types: [memoryHoldType] }))
      .flatMap(r => (asObj(r.data)?.held === true && typeof asObj(r.data)?.target === 'string' ? [asObj(r.data)!.target as string] : [])),
  );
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

export async function listResearchDeltas(
  tx: ReadTransaction, reviewed: Tick, settingsType: string, attemptType: string, worksheetType: string,
  goalType: string, taskType: string, purpose: string, limit: number, retentionPermissionType: string,
) {
  const reviewedTick = BigInt(reviewed);
  const live = await listLiveFactRows(tx, {
    types: [settingsType, attemptType, worksheetType, goalType, taskType, retentionPermissionType],
    purpose, order: 'changed_desc',
  });
  const ranks = new Map<string, number>();
  const picked: { id: string; type: string; rank: number; changedTick: string }[] = [];
  for (const row of live) {
    const tick = BigInt(row.type === worksheetType ? row.createdTick : row.changedTick);
    if (tick <= reviewedTick) continue;
    const rank = (ranks.get(row.type) ?? 0) + 1;
    ranks.set(row.type, rank);
    if (rank <= limit) picked.push({ id: row.id, type: row.type, rank, changedTick: row.changedTick });
  }
  picked.sort((a, b) => {
    const diff = BigInt(a.changedTick) - BigInt(b.changedTick);
    return diff !== 0n ? (diff < 0n ? -1 : 1) : compareIdAsc(a.id, b.id);
  });
  return { rows: picked.map(({ id, type, rank }) => ({ id, type, rank })) };
}

export async function listResearchReviewAttempts(
  tx: ReadTransaction, attemptType: string, purpose: string, recentLimit: number, discovery: boolean, retentionPermissionType: string,
) {
  const live = await listLiveFactRows(tx, { types: [attemptType, retentionPermissionType], purpose, order: 'created_desc' });
  const rows: { id: string; recent: boolean }[] = [];
  for (let idx = 0; idx < live.length; idx++) {
    const row = live[idx]!;
    const recent = idx < recentLimit;
    const d = asObj(row.data);
    if (row.type === attemptType) {
      const hasIncorrect = Array.isArray(d?.feedback) && d.feedback.some(item => asObj(item)?.result === 'incorrect');
      if (recent || (discovery && hasIncorrect)) rows.push({ id: row.id, recent });
    } else if (row.type === retentionPermissionType && discovery && d?.allowed === true) {
      rows.push({ id: row.id, recent });
    }
  }
  return { rows };
}

export async function findResearchReviewWork(
  tx: ReadTransaction, publishedId: string, dedupKey: string, sourceRevisionJson: string, settingsRevision: string,
) {
  if ((await listFactsStatus(tx, [publishedId])).length) return { rowCount: 1, rows: [{ '?column?': 1 }] };
  const expectedSource = JSON.parse(sourceRevisionJson) as unknown;
  const todos = (await listWorkByFamily(tx, { families: ['todo'], states: ALL_WORK_STATES, limit: 1000 })).rows;
  const matched = todos.some(row => {
    const spec = asObj(row.spec);
    return spec?.dedupKey === dedupKey && String(spec.settingsRevision ?? '') === settingsRevision && isDeepStrictEqual(spec.sourceFactRev, expectedSource);
  });
  return { rowCount: matched ? 1 : 0, rows: matched ? [{ '?column?': 1 }] : [] };
}

export async function readGrantedCorrectionBirth(
  tx: ReadTransaction, correctionId: FactId, recordCommand: string, grantedId: FactId, grantedRev: number, grantCommand: string,
) {
  const [corr, grant, corrOrigin, grantOrigin] = await Promise.all([
    readFactCommandBirth(tx, correctionId, { rev: 1, commandTypes: [recordCommand], author: 'learner' }),
    readFactCommandBirth(tx, grantedId, { rev: grantedRev, commandTypes: [grantCommand], author: 'learner' }),
    readFactOrigin(tx, correctionId, 1 as Revision),
    readFactOrigin(tx, grantedId, grantedRev as Revision),
  ]);
  const allowed = (grant?.commandInput as { input?: { allowed?: unknown } } | undefined)?.input?.allowed === true;
  if (!corr || !grant || !corrOrigin || !grantOrigin || !allowed || BigInt(grantOrigin.tick) >= BigInt(corrOrigin.tick)) {
    return { rows: [] as { tick: Tick }[] };
  }
  return { rows: [{ tick: corrOrigin.tick }] };
}
