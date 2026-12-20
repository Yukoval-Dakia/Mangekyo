import type { Actor } from './commands/contracts.ts';
import { lockLearner } from './db/learner.ts';
import type { Db, DbQuery, LearnerScope, ReadTransaction } from './db/types.ts';
import type { CommandId, FactId } from './declarations/ids.ts';
import { erasePayloads } from './work/payload-erasure.ts';
import type { SessionErasure } from './work/session-erasure.ts';

export async function migrateLifecycle(tx: DbQuery) {
  for (const sql of [
    `CREATE TABLE tombstones (learner_id text NOT NULL REFERENCES learners(id), id text NOT NULL,
      kind text NOT NULL CHECK (kind IN ('fact','command')), generation bigint NOT NULL, PRIMARY KEY (learner_id,kind,id))`,
    `CREATE TABLE erasure_requests (learner_id text NOT NULL REFERENCES learners(id), request_id text NOT NULL, root_id text NOT NULL,
      expected_rev integer NOT NULL, generation bigint NOT NULL, object_removed boolean NOT NULL DEFAULT false,
      PRIMARY KEY (learner_id,request_id), UNIQUE (learner_id,root_id))`,
    `CREATE TABLE erased_effect_receipts (learner_id text NOT NULL REFERENCES learners(id), provider_effect_id text NOT NULL,
      owner_id text NOT NULL, started_tick bigint NOT NULL, erased_tick bigint NOT NULL,
      settlement text NOT NULL CHECK (settlement IN ('done','unknown')), PRIMARY KEY (learner_id,provider_effect_id))`,
    'ALTER TABLE effects ADD COLUMN input_basis jsonb',
    `CREATE FUNCTION effect_may_settle(who text, owner text, started bigint, basis jsonb) RETURNS boolean LANGUAGE sql STABLE AS $$
      WITH fence AS (SELECT EXISTS (SELECT FROM erasure_requests WHERE learner_id=who AND generation>started) AS crossed)
      SELECT CASE WHEN basis IS NULL THEN NOT crossed ELSE
        basis->'manifest'->>'learner'=who AND jsonb_array_length(basis->'manifest'->'inputs')>0
        AND NOT EXISTS (SELECT FROM jsonb_array_elements(basis->'manifest'->'inputs') i
          WHERE NOT EXISTS (SELECT FROM facts f JOIN fact_revs r ON (r.learner_id,r.fact_id)=(f.learner_id,f.id)
            WHERE f.learner_id=who AND f.id=i->>'id' AND i->>'kind'='fact' AND r.rev=(i->>'rev')::integer
              AND r.kind='value' AND f.retracted_rev IS NULL AND (NOT crossed OR (r.author='learner' AND r.source_derivation_id IS NULL))
              AND r.tick<=(basis->'manifest'->>'gatherTick')::bigint AND f.access_epoch=(i->>'accessEpoch')::bigint
              AND (i->>'mode'='pinned' OR (i->>'mode'='following' AND f.current_rev=r.rev))
              AND f.purpose && ARRAY[basis->'manifest'->>'purpose','all'] AND r.purpose && ARRAY[basis->'manifest'->>'purpose','all']))
        AND (NOT (basis ? 'work') OR EXISTS (SELECT FROM work w WHERE w.learner_id=who AND w.state='ready'
          AND w.id=basis->'work'->>'workId' AND w.generation=(basis->'work'->>'generation')::bigint
          AND CASE WHEN basis->'work' ? 'ownerSlot' THEN
            w.family='derivation' AND w.slot_key=owner AND w.slot_key=basis#>>'{work,ownerSlot,slotKey}'
            AND w.slot_type=basis#>>'{work,ownerSlot,slotType}' AND w.deriver=basis#>>'{work,ownerSlot,deriver}'
            AND (basis->'manifest'->'inputs') @> jsonb_build_array(jsonb_build_object('kind','fact','id',owner,'mode','following'))
          ELSE w.gather->>'id'=owner AND w.gather_manifest=basis->'manifest' END)) END FROM fence $$`,
  ]) await tx.query(sql);
  await installErasureFence(tx, false);
  for (const [table, kind] of [['facts', 'fact'], ['commands', 'command'], ['effects', 'fact']]) {
    await tx.query(`CREATE TRIGGER fence_erased_identity BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION reject_erased_identity('${kind}')`);
  }
  await tx.query('UPDATE kernel_runtime_identity SET minimum_worker_schema=8');
}

export async function installErasureFence(tx: DbQuery, priced: boolean, comparisonKeys = false) {
  await tx.query(`CREATE OR REPLACE FUNCTION reject_erased_identity() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE target text;
    BEGIN
      IF TG_TABLE_NAME='effects' THEN
        target := NEW.owner_id;
        ${comparisonKeys ? `IF TG_OP='INSERT' AND EXISTS (SELECT FROM erased_effect_receipts
          WHERE (learner_id,owner_kind,owner_id,step_key,label)=(NEW.learner_id,NEW.owner_kind,target,NEW.step_key,NEW.label)) THEN
          RAISE EXCEPTION 'Erased effect identity' USING ERRCODE='55000'; END IF;` : ''}
        ${priced ? `IF TG_OP='UPDATE' AND OLD.reserved_usd_micros IS NOT NULL AND OLD.actual_usd_micros IS NULL AND NEW.actual_usd_micros IS NOT NULL
            AND (to_jsonb(NEW)-'actual_usd_micros')=(to_jsonb(OLD)-'actual_usd_micros') THEN RETURN NEW; END IF;
        IF TG_OP='UPDATE' AND (NEW.actual_usd_micros,NEW.reserved_usd_micros,NEW.budget_route) IS DISTINCT FROM (OLD.actual_usd_micros,OLD.reserved_usd_micros,OLD.budget_route) THEN
          RAISE EXCEPTION 'Effect pricing is immutable' USING ERRCODE='55000'; END IF;` : ''}
        IF TG_OP='UPDATE' AND OLD.state='done' AND OLD.result IS NOT NULL AND (to_jsonb(NEW)-'result')=(to_jsonb(OLD)-'result')
            AND (NEW.result IS NULL OR (jsonb_typeof(OLD.result)='object' AND jsonb_typeof(NEW.result)='object' AND OLD.result @> NEW.result)) THEN RETURN NEW; END IF;
        IF TG_OP='UPDATE' AND OLD.input ? 'status' AND (to_jsonb(NEW)-'input')=(to_jsonb(OLD)-'input') AND NEW.input=OLD.input-'status' THEN RETURN NEW; END IF;
        IF TG_OP='UPDATE' AND (NEW.input_basis,NEW.started_tick,NEW.provider_effect_id,NEW.learner_id,NEW.owner_id)
            IS DISTINCT FROM (OLD.input_basis,OLD.started_tick,OLD.provider_effect_id,OLD.learner_id,OLD.owner_id) THEN
          RAISE EXCEPTION 'Effect input basis is immutable' USING ERRCODE='55000'; END IF;
        IF TG_OP='UPDATE' AND OLD.state='started' AND OLD.result IS NULL AND OLD.ended_tick IS NULL
            AND OLD.provider_effect_id IS NOT NULL
            AND NEW.state='unknown' AND NEW.ended_tick IS NOT NULL AND NEW.ended_tick>=OLD.started_tick
            AND (to_jsonb(NEW)-ARRAY['state','result','ended_tick','input'])
              =(to_jsonb(OLD)-ARRAY['state','result','ended_tick','input'])
            AND (to_jsonb(NEW)->'input' IS NOT DISTINCT FROM to_jsonb(OLD)->'input'
              OR (jsonb_typeof(to_jsonb(OLD)->'input')='object' AND (to_jsonb(OLD)->'input') ? 'status'
                AND to_jsonb(NEW)->'input'=(to_jsonb(OLD)->'input')-'status'))
            AND (CASE WHEN jsonb_typeof(NEW.result)='object' THEN
              (NEW.result->'rejected')='true'::jsonb
              AND (NEW.result-ARRAY['rejected','status','code','returned'])='{}'::jsonb
              AND jsonb_typeof(NEW.result->'code')='string'
              AND NEW.result->>'code' ~ '^[A-Za-z0-9_.:-]{1,64}$'
              AND (NOT (NEW.result ? 'status') OR (CASE WHEN jsonb_typeof(NEW.result->'status')='number'
                THEN (NEW.result->>'status')::numeric BETWEEN 100 AND 599
                  AND mod((NEW.result->>'status')::numeric, 1)=0 ELSE false END))
              AND (NOT (NEW.result ? 'returned') OR NEW.result->'returned' IN ('true'::jsonb,'false'::jsonb))
            ELSE false END)
            AND NOT EXISTS (
              SELECT FROM erasure_requests WHERE learner_id=NEW.learner_id AND generation>OLD.started_tick)
            AND NOT EXISTS (SELECT FROM tombstones WHERE learner_id=NEW.learner_id AND kind='fact'
              AND (id=target OR (OLD.input_basis ? 'manifest' AND EXISTS (
                SELECT FROM jsonb_array_elements(OLD.input_basis->'manifest'->'inputs') i
                WHERE i->>'kind'='fact' AND i->>'id'=tombstones.id)))) THEN
          RETURN NEW;
        END IF;
        IF effect_may_settle(NEW.learner_id,target,NEW.started_tick,NEW.input_basis) IS NOT TRUE THEN
          IF NEW.input_basis IS NULL THEN RAISE EXCEPTION 'Effect reservation predates erasure' USING ERRCODE='55000'; END IF;
          RAISE EXCEPTION 'Effect inputs no longer authorized' USING ERRCODE='55000';
        END IF;
      ELSE target := NEW.id;
      END IF;
      IF EXISTS (SELECT FROM tombstones WHERE learner_id=NEW.learner_id AND kind=TG_ARGV[0] AND id=target) THEN
        RAISE EXCEPTION 'Erased identity' USING ERRCODE='55000';
      END IF;
      RETURN NEW;
    END $$`);
}

/**
 * Idempotently upgrades reject_erased_identity() on fresh and existing PG databases
 * without touching frozen schema.ts.
 */
export async function ensureErasureFence(db: Db): Promise<void> {
  await db.schemaTransaction(async tx => {
    await tx.query('SELECT pg_advisory_xact_lock(7264040, hashtext(current_schema()::text))');
    await installErasureFence(tx, true, true);
  });
}

const lifecycleError = Symbol.for('@mangekyo/kernel.error.lifecycle.v1');
export class LifecycleError extends Error {
  readonly [lifecycleError] = true;
  static override [Symbol.hasInstance](value: unknown): boolean {
    return super[Symbol.hasInstance](value) || (this === LifecycleError && value instanceof Error && Reflect.get(value, lifecycleError) === true);
  }
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}

export async function deletionState(tx: ReadTransaction) {
  const { rows } = await tx.query<{ id: string; generation: string }>(
    `SELECT id,generation::text FROM tombstones WHERE learner_id=$1 AND kind='fact' ORDER BY tombstones.generation DESC,id`, [tx.learner],
  );
  return { watermark: rows[0]?.generation ?? '0', tombstones: rows };
}

export async function deletionWatermark(tx: ReadTransaction) {
  const { rows: [row] } = await tx.query<{ watermark: string }>(
    'SELECT COALESCE(max(generation),0)::text AS watermark FROM erasure_requests WHERE learner_id=$1', [tx.learner],
  );
  return row!.watermark;
}

export async function assertDeletionWatermark(tx: ReadTransaction, expected: string) {
  if (await deletionWatermark(tx) !== expected) throw new LifecycleError(409, '删除状态已变化。请丢弃旧请求并同步设备。', 'deletion_watermark_stale');
}

export async function assertUnburned(tx: ReadTransaction, kind: 'command' | 'fact', ids: readonly string[]) {
  if (!ids.length) return;
  const { rows } = await tx.query('SELECT 1 FROM tombstones WHERE learner_id=$1 AND kind=$2 AND id=ANY($3::text[]) LIMIT 1', [tx.learner, kind, ids]);
  if (rows.length) throw new LifecycleError(410, '这项内容已永久删除。');
}

export type ErasureRequest = { actor: Actor; confirmed: boolean; requestId: CommandId; root: FactId; expectedRev: number };

export async function eraseOriginal(
  db: Db, scope: LearnerScope, request: ErasureRequest,
  resolve: (tx: ReadTransaction) => Promise<{ ids: readonly FactId[]; commandTypes: readonly string[]; hasObject?: boolean }>,
  unlinkOriginal: () => Promise<void>, sessionErasure?: SessionErasure,
) {
  if (request.actor !== 'learner' || request.confirmed !== true) throw new LifecycleError(403, '须由学习者明确确认永久删除。');
  const keys = [scope.learner, request.requestId, request.root] as const;
  const saved = await db.tx(scope, async tx => {
    await lockLearner(tx, tx.learner);
    const { rows: [prior] } = await tx.query<{
      root_id: string; request_id: string; expected_rev: number; generation: string; object_removed: boolean;
    }>(
      `SELECT root_id, request_id, expected_rev, generation::text, object_removed
       FROM erasure_requests WHERE learner_id=$1 AND (request_id=$2 OR root_id=$3)`, keys,
    );
    if (prior) {
      if (prior.request_id !== request.requestId || prior.root_id !== request.root || prior.expected_rev !== request.expectedRev) {
        throw new LifecycleError(409, '删除标识或材料版本与已有请求不符。');
      }
      return prior;
    }
    await assertUnburned(tx, 'fact', [request.root]);
    const { ids, commandTypes, hasObject = true } = await resolve(tx);
    if (!ids.includes(request.root)) throw new Error('Missing erasure root');
    const { rows: [root] } = await tx.query<{ current_rev: number }>(
      'SELECT current_rev FROM facts WHERE learner_id=$1 AND id=$2 AND retracted_rev IS NULL', [tx.learner, request.root],
    );
    // A compound erasure may confirm a related fact's revision, which the resolver checks.
    if (!root || (ids.every(id => id === request.root) && root.current_rev !== request.expectedRev)) {
      throw new LifecycleError(409, '记录已更新，请刷新后重新确认删除。');
    }
    return tx.withLearnerWrite(async tick => {
      await tx.insert('erasure_requests', { learner_id: tx.learner, request_id: request.requestId, root_id: request.root, expected_rev: request.expectedRev, generation: tick, object_removed: !hasObject });
      // Checkpoints contain full model context, including derived references with no per-message source index.
      const table = await tx.query("SELECT 1 WHERE to_regclass(format('%I.agent_checkpoints', current_schema())) IS NOT NULL");
      if (table.rowCount) await tx.query('DELETE FROM agent_checkpoints WHERE learner_id=$1', [tx.learner]);
      await erasePayloads(tx, ids, tick, commandTypes, sessionErasure);
      return { generation: tick, object_removed: !hasObject };
    });
  });
  let removed = saved.object_removed;
  if (!removed) {
    try {
      await unlinkOriginal();
      removed = true;
    } catch { /* retry the same request after storage recovery */ }
    if (removed) await db.tx(scope, tx => tx.withLearnerWrite(() => tx.query(
      'UPDATE erasure_requests SET object_removed=true WHERE learner_id=$1 AND request_id=$2', keys.slice(0, 2),
    )));
  }
  return {
    id: request.root, generation: saved.generation, blocked: true, original: removed ? 'removed' : 'pending',
    copies: 'unverified', backups: 'unverified', devices: 'unverified', stage: removed ? 'offline_backup_notice' : 'blocked',
    stages: { accessBlocked: true, onlinePurged: removed, offlineBackupsUnverified: true },
  } as const;
}
