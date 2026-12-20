import { buildWhere, type MaybeLearnerQuery, queryOne, queryRows, requireLearner, updateOrInsert } from '../db/insert.ts';
import type { DbQuery, DbTransaction, ReadTransaction } from '../db/types.ts';
import type { DurableJobStatus } from '../durable-jobs.ts';
import type { Tick } from '../declarations/ids.ts';

const CHANNEL_RE = /^[a-z][a-z0-9_]{0,62}$/;
export type WorkRowsQuery = Readonly<{
  learnerId?: string; family?: string; families?: readonly string[]; slotTypes?: readonly string[];
  slotKey?: string; slotKeys?: readonly string[]; deriver?: string; derivers?: readonly string[]; deriverPrefix?: string;
  states?: readonly string[]; dedupKeys?: readonly string[]; outboxState?: string;
  order?: 'requested_desc' | 'generation_desc' | 'slot_changed_desc'; limit?: number;
}>;
export type EffectRowCursor = Readonly<{
  startedTick: Tick; ownerKind: 'derivation' | 'session'; ownerId: string; stepKey: string; label: string;
}>;
export type EffectRowsQuery = Readonly<{
  learnerId?: string; ownerKind?: 'derivation' | 'session'; ownerId?: string; ownerIds?: readonly string[];
  stepKey?: string; label?: string; labels?: readonly string[]; labelPrefix?: string; excludeLabelPrefix?: string;
  providerEffectId?: string; state?: 'started' | 'done' | 'unknown';
  order?: 'started_asc' | 'started_desc' | 'ended_desc';
  after?: EffectRowCursor;
  limit?: number;
}>;
export type TurnStreamRow = Readonly<{ turnId: string; phase: string; revision: number; message: string; manifest: unknown }>;

export function listWorkRows(tx: MaybeLearnerQuery, q: WorkRowsQuery = {}) {
  type Row = Readonly<{
    id: string; family: string; slotType: string; slotKey: string; deriver: string; state: string; generation: string;
    requestedTick: Tick; registeredTick: Tick | null; executionRef: string | null; spec: unknown; chainId: string | null;
    hopCount: number | null; dedupKey: string | null; gatherManifest: unknown; slotPending: string | null;
    slotScopeKeys: unknown; slotChangedTick: Tick | null;
  }>;
  const b = buildWhere('w.learner_id', requireLearner(tx, q.learnerId), {
    eq: [['w.family', q.family], ['w.slot_key', q.slotKey], ['w.deriver', q.deriver], ['o.state', q.outboxState]],
    any: [
      ['w.family', q.families], ['w.slot_type', q.slotTypes], ['w.slot_key', q.slotKeys],
      ['w.deriver', q.derivers], ['w.state', q.states], ['w.dedup_key', q.dedupKeys],
    ],
  });
  if (!b) return Promise.resolve([] as readonly Row[]);
  if (q.deriverPrefix) b.where.push(`starts_with(w.deriver,$${b.params.push(q.deriverPrefix)})`);
  const outboxJoin = q.outboxState
    ? 'JOIN work_outbox o ON (o.learner_id,o.work_id,o.generation,o.intent_id)=(w.learner_id,w.id,w.generation,w.execution_ref)' : '';
  const order = q.order === 'generation_desc' ? 'w.generation DESC'
    : q.order === 'slot_changed_desc' ? 's.changed_tick DESC, w.id' : 'w.requested_tick DESC, w.id';
  return queryRows<Row>(tx, `SELECT w.id, w.family, w.slot_type AS "slotType", w.slot_key AS "slotKey", w.deriver, w.state,
    w.generation::text, w.requested_tick::text AS "requestedTick", w.registered_tick::text AS "registeredTick",
    w.execution_ref AS "executionRef", w.spec, w.chain_id AS "chainId", w.hop_count AS "hopCount", w.dedup_key AS "dedupKey",
    w.gather_manifest AS "gatherManifest", s.pending AS "slotPending", s.scope_keys AS "slotScopeKeys",
    s.changed_tick::text AS "slotChangedTick" FROM work w
    LEFT JOIN slot_state s ON (s.learner_id,s.slot_type,s.slot_key)=(w.learner_id,w.slot_type,w.slot_key)
    ${outboxJoin} ${b.tail(order, q.limit)}`, b.params);
}
export function readDurableJobRequest(tx: ReadTransaction, kind: string, requestId: string) {
  return queryOne<{ id: string; status: DurableJobStatus }>(
    tx, 'SELECT id, status FROM durable_jobs WHERE learner_id=$1 AND kind=$2 AND request_id=$3',
    [tx.learner, kind, requestId],
  );
}

export function listEffectRows(tx: MaybeLearnerQuery, q: EffectRowsQuery = {}) {
  type Row = Readonly<{
    ownerKind: 'derivation' | 'session'; ownerId: string; stepKey: string; label: string; state: 'started' | 'done' | 'unknown';
    providerEffectId: string | null; budgetRoute: string | null; reservedUsdMicros: string | null;
    actualUsdMicros: string | null; startedTick: Tick; endedTick: Tick | null; input: unknown; result: unknown;
  }>;
  const b = buildWhere('learner_id', requireLearner(tx, q.learnerId), {
    eq: [
      ['owner_kind', q.ownerKind], ['owner_id', q.ownerId], ['step_key', q.stepKey],
      ['label', q.label], ['provider_effect_id', q.providerEffectId], ['state', q.state],
    ],
    any: [['owner_id', q.ownerIds], ['label', q.labels]],
  });
  if (!b) return Promise.resolve([] as readonly Row[]);
  if (q.labelPrefix) b.where.push(`starts_with(label,$${b.params.push(q.labelPrefix)})`);
  if (q.excludeLabelPrefix) b.where.push(`NOT starts_with(label,$${b.params.push(q.excludeLabelPrefix)})`);
  if (q.after) {
    if (q.order !== undefined && q.order !== 'started_desc') {
      throw new Error('Effect cursor requires started_desc order');
    }
    const t = `$${b.params.push(q.after.startedTick)}::bigint`;
    const ok = `$${b.params.push(q.after.ownerKind)}`;
    const oi = `$${b.params.push(q.after.ownerId)}`;
    const sk = `$${b.params.push(q.after.stepKey)}`;
    const lb = `$${b.params.push(q.after.label)}`;
    b.where.push(
      `(started_tick<${t} OR (started_tick=${t} AND ` +
      `(owner_kind,owner_id,step_key,label)>(${ok},${oi},${sk},${lb})))`,
    );
  }
  const order = q.order === 'started_asc' ? 'started_tick ASC, step_key ASC'
    : q.order === 'ended_desc' ? 'ended_tick DESC, step_key DESC'
      : 'started_tick DESC, owner_kind, owner_id, step_key, label';
  return queryRows<Row>(tx, `SELECT owner_kind AS "ownerKind", owner_id AS "ownerId", step_key AS "stepKey", label, state,
    provider_effect_id AS "providerEffectId", budget_route AS "budgetRoute", reserved_usd_micros::text AS "reservedUsdMicros",
    actual_usd_micros::text AS "actualUsdMicros", started_tick::text AS "startedTick", ended_tick::text AS "endedTick", input, result
    FROM effects ${b.tail(order, q.limit)}`, b.params);
}

export async function* iterateEffectRows(
  tx: MaybeLearnerQuery,
  q: Omit<EffectRowsQuery, 'limit' | 'after' | 'order'> & Readonly<{ pageSize?: number }> = {},
) {
  const size = Math.max(1, Math.min(256, Math.floor(q.pageSize ?? 64)));
  let after: EffectRowCursor | undefined;
  for (;;) {
    const rows = await listEffectRows(tx, {
      ...q, order: 'started_desc', limit: size, ...(after ? { after } : {}),
    });
    yield* rows;
    if (rows.length < size) return;
    const last = rows.at(-1)!;
    after = {
      startedTick: last.startedTick, ownerKind: last.ownerKind,
      ownerId: last.ownerId, stepKey: last.stepKey, label: last.label,
    };
  }
}
export async function deleteWorkOutboxForWork(
  tx: MaybeLearnerQuery, entries: readonly Readonly<{ workId: string; generation?: string }>[], learnerId?: string,
) {
  let removed = 0;
  if (!entries.length) return 0;
  const learner = requireLearner(tx, learnerId);
  for (const e of entries) {
    const hasGen = e.generation !== undefined;
    removed += (await tx.query(`DELETE FROM work_outbox WHERE learner_id=$1 AND work_id=$2${hasGen ? ' AND generation=$3' : ''}`,
      hasGen ? [learner, e.workId, e.generation!] : [learner, e.workId])).rowCount;
  }
  return removed;
}
export const readFactWatermarkState = async (tx: ReadTransaction) =>
  (await queryOne<Readonly<{ observed: Tick; reviewed: Tick }>>(tx, `SELECT
    COALESCE((SELECT max(changed_tick) FROM facts WHERE learner_id=$1), 0)::text AS observed,
    COALESCE((SELECT fact_tick FROM working_todo_watermarks WHERE learner_id=$1), 0)::text AS reviewed`, [tx.learner]))
  ?? { observed: '0' as Tick, reviewed: '0' as Tick };
export async function acquireAdvisoryXactLock(tx: DbQuery, namespaceKey: number) {
  if (!Number.isSafeInteger(namespaceKey)) throw new Error('Advisory lock key must be a safe integer');
  await tx.query('SELECT pg_advisory_xact_lock($1::int, hashtext(current_schema()::text))', [namespaceKey]);
}
export async function sendPgNotify(
  tx: DbQuery, channel: string, payload: string, opts: Readonly<{ scopedToStore?: boolean }> = {},
) {
  if (!CHANNEL_RE.test(channel)) throw new Error(`Invalid pg_notify channel: ${channel}`);
  await tx.query(opts.scopedToStore
    ? 'SELECT pg_notify($1 || lower(store_id), $2) FROM kernel_runtime_identity WHERE singleton' : 'SELECT pg_notify($1, $2)',
  [channel, payload]);
}
export async function ensureTurnStreamTable(tx: DbQuery) {
  await acquireAdvisoryXactLock(tx, 7264041);
  await tx.query(`CREATE UNLOGGED TABLE IF NOT EXISTS studio_turn_stream (
    learner_id text NOT NULL, turn_id text NOT NULL,
    phase text NOT NULL CHECK (phase IN ('thinking', 'reading', 'checking', 'replying')),
    message text NOT NULL CHECK (length(message) <= 12000), manifest jsonb NOT NULL, revision integer NOT NULL DEFAULT 1,
    PRIMARY KEY (learner_id, turn_id), FOREIGN KEY (learner_id, turn_id) REFERENCES facts(learner_id, id) ON DELETE CASCADE)`);
}
export const hasTurnStreamTable = async (tx: DbQuery) =>
  Boolean((await queryOne<{ present: boolean }>(tx, "SELECT to_regclass('studio_turn_stream') IS NOT NULL AS present"))?.present);
export async function readTurnStreamEvents(
  tx: MaybeLearnerQuery, opts: Readonly<{ learnerId?: string; turnId?: string; ifTableMissing?: 'empty' }> = {},
): Promise<readonly TurnStreamRow[]> {
  if (opts.ifTableMissing === 'empty' && !(await hasTurnStreamTable(tx))) return [];
  const learner = requireLearner(tx, opts.learnerId), byTurn = opts.turnId !== undefined;
  return queryRows<TurnStreamRow>(tx, `SELECT turn_id AS "turnId", phase, revision, message, manifest FROM studio_turn_stream
    WHERE learner_id=$1${byTurn ? ' AND turn_id=$2' : ''}`, byTurn ? [learner, opts.turnId!] : [learner]);
}
export const upsertTurnStreamState = async (
  tx: DbTransaction,
  input: Readonly<{ turnId: string; phase: string; message: string; manifestJson: string; force?: boolean }>,
) => (await updateOrInsert(
  tx, () => tx.query(`UPDATE studio_turn_stream SET phase=$3, message=$4, manifest=$5, revision=revision+1
    WHERE learner_id=$1 AND turn_id=$2 AND ($6::boolean OR (phase, message) IS DISTINCT FROM ($3, $4))`,
  [tx.learner, input.turnId, input.phase, input.message, input.manifestJson, input.force === true]),
  'studio_turn_stream',
  { learner_id: tx.learner, turn_id: input.turnId, phase: input.phase, message: input.message, manifest: input.manifestJson },
  ['learner_id', 'turn_id'],
)).rowCount > 0;
export const deleteTurnStreamByTurns = async (tx: MaybeLearnerQuery, turnIds: readonly string[], learnerId?: string) =>
  turnIds.length ? (await tx.query('DELETE FROM studio_turn_stream WHERE learner_id=$1 AND turn_id=ANY($2::text[])', [
    requireLearner(tx, learnerId), turnIds,
  ])).rowCount : 0;
export const pruneTurnStream = async (
  tx: MaybeLearnerQuery, opts: Readonly<{ learnerId?: string; keepTurnIds?: readonly string[] }> = {},
) => {
  const learner = requireLearner(tx, opts.learnerId), hasKeep = Boolean(opts.keepTurnIds?.length);
  return (await tx.query(`DELETE FROM studio_turn_stream WHERE learner_id=$1${hasKeep ? ' AND NOT (turn_id=ANY($2::text[]))' : ''}`,
    hasKeep ? [learner, opts.keepTurnIds!] : [learner])).rowCount;
};

export type ClosedSessionEffectStep = Readonly<{
  manifest: unknown;
  provider: string | null;
  digest: string | null;
  rejection?: Readonly<{ code: string; status?: number }>;
}>;

// A missing live row is not proof that a session step was never dispatched.
export function listSessionEffectSteps(tx: ReadTransaction, ownerId: string, label: string, prefix: string) {
  // Stale or rejected results stay sealed; confirmed returns still prove their input without exposing body text.
  return queryRows<{
    stepKey: string; endedTick: Tick | null; result: unknown; recipientKey: string | null;
    closed: ClosedSessionEffectStep | null;
  }>(tx, `
    SELECT step_key AS "stepKey", ended_tick::text AS "endedTick", input_basis->>'recipientKey' AS "recipientKey",
      CASE WHEN state='done' AND current_basis THEN result END AS result,
      CASE
        WHEN state='done' AND NOT current_basis AND ended_tick >= started_tick AND provider_effect_id IS NOT NULL
          AND jsonb_typeof(result)='string' AND length(result #>> '{}') > 0
          AND NOT CASE WHEN jsonb_typeof(parsed.body)='object'
            THEN CASE WHEN jsonb_typeof(parsed.body->'rejectedHttpStatus')='number'
              THEN (parsed.body->>'rejectedHttpStatus')::numeric >= 500
              ELSE false END
            ELSE false END
          AND input_basis ? 'manifest' AND NOT (input_basis ? 'work')
          AND NOT EXISTS (SELECT FROM erasure_requests WHERE learner_id=$1 AND generation>started_tick)
        THEN jsonb_build_object('manifest', input_basis->'manifest', 'provider', input->>'provider',
          'digest', encode(sha256(convert_to(result #>> '{}', 'UTF8')), 'hex'))
        WHEN state='unknown' AND ended_tick >= started_tick AND provider_effect_id IS NOT NULL
          AND jsonb_typeof(result)='object' AND (result->'rejected')='true'::jsonb
          AND (result->'returned')='true'::jsonb AND jsonb_typeof(result->'code')='string'
          AND input_basis ? 'manifest' AND NOT (input_basis ? 'work')
          AND NOT EXISTS (SELECT FROM erasure_requests WHERE learner_id=$1 AND generation>started_tick)
        THEN jsonb_build_object('manifest', input_basis->'manifest', 'provider', input->>'provider',
          'digest', NULL, 'rejection', jsonb_strip_nulls(jsonb_build_object(
            'code', result->>'code',
            'status', CASE WHEN jsonb_typeof(result->'status')='number' THEN result->'status' END)))
      END AS closed
    FROM (SELECT *, effect_may_settle(learner_id, owner_id, started_tick, input_basis) AS current_basis
      FROM effects WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND label=$3 AND starts_with(step_key,$4)) steps
    CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(steps.result)='string'
      AND pg_input_is_valid(steps.result #>> '{}', 'jsonb')
      THEN (steps.result #>> '{}')::jsonb END AS body) parsed
    UNION ALL SELECT step_key, NULL, NULL, NULL, NULL FROM erased_effect_receipts
    WHERE learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND label=$3 AND starts_with(step_key,$4)`,
  [tx.learner, ownerId, label, prefix]);
}
