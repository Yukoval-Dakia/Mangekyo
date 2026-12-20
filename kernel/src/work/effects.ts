import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalizeJson, canonicalJsonString } from '../commands/canonical.ts';
import { readLearnerClock } from '../commands/fact-queries.ts';
import { buildWhere, queryOne, queryRows } from '../db/insert.ts';
import { lockLearner } from '../db/learner.ts';
import type { Db, DbQuery, DbTransaction, ReadTransaction } from '../db/types.ts';
import { learnerId, type Tick } from '../declarations/ids.ts';
import type { Json, JsonObject } from '../declarations/types.ts';
import type { Manifest } from '../derivations/manifest.ts';
import { assertDeletionWatermark, assertUnburned, deletionWatermark, LifecycleError } from '../lifecycle.ts';
import { isFactNotFound, isFactReadDenied } from '../commands/errors.ts';
import type { WorkRef, WorkRequest } from './demand.ts';
import { newUlid, ulidTimePrefix } from './identity.ts';
import { assertPayloadWork } from './payload.ts';
import { assertManifestAuth, verifyManifestAuth } from '../projections/barrier.ts';

type LocalAttempt = Readonly<{ scope: string; number: number }>;

export type EffectRequest = Readonly<{
  learner: string; ownerKind: 'derivation' | 'session'; ownerId: string; stepKey: string; label: string;
  // Reclaim by attempt number is only for session endpoints.
  localAttempt?: LocalAttempt;
  // Atomically stop future sends and certify that this invocation never entered the transport.
  cancelUnsent?: () => boolean;
  cancellation?: Readonly<{ signal: AbortSignal; safeToRelease: () => boolean }>;
  input: Json; payloadWork?: WorkRef; status?: Readonly<{ expiresAtMs: number; data: JsonObject }>;
}>;
export type EffectResult =
  | Readonly<{ kind: 'done'; result: Json }>
  | Readonly<{ kind: 'unknown'; providerEffectId: string | null; inFlight?: true; superseded?: true }>;
export type CompletedEffectRecord = Readonly<{
  ownerKind: 'derivation' | 'session'; ownerId: string; stepKey: string; label: string; input: Json; result: Json;
  providerEffectId?: string; budgetRoute?: string; reservedUsdMicros?: number; actualUsdMicros?: number | null;
}>;
export type CompletedEffectSpec = Omit<CompletedEffectRecord, 'input'> & Readonly<{ input?: Json; inputDigest?: string }>;
export type SessionEffectFilter = Readonly<{
  learner?: string; ownerId?: string; stepKey?: string; label?: string; sourceIds?: readonly string[];
}>;
export type EffectResultFilter = Readonly<{
  ownerKind?: 'derivation' | 'session'; ownerId: string; stepKey: string; label?: string;
  state?: EffectRow['state']; startedTick?: Tick | string; providerEffectId?: string;
}>;
export type EffectBudget = Readonly<{
  route: string; limitUsdMicros: number; reserveUsdMicros: number;
  actualUsdMicros: (result: Json) => number | null; workStages?: Readonly<{ followups: readonly string[] }> | 'claim';
}>;
export class EffectBudgetExceeded extends Error {}
export class EffectIdentityMismatch extends Error {}

type EffectIdentity = readonly [string, EffectRequest['ownerKind'], string, string, string];
type EffectRow = {
  local_attempt: LocalAttempt | null;
  input_digest: string; basis_current: boolean; has_result: boolean; legacy: boolean;
  provider_effect_id: string | null; budget_route: string | null; reserved_usd_micros: string | null;
  prepaid_generation: string | null; payload_work_id: string | null; state: 'started' | 'done' | 'unknown'; result: unknown;
};
const json = z.json();
const BY_OWNER_LABEL = 'learner_id=$1 AND owner_kind=$2 AND owner_id=$3 AND label=$4';
const BY_IDENTITY = 'learner_id=$1 AND owner_kind=$2 AND owner_id=$3 AND step_key=$4 AND label=$5';
const MAY_SETTLE = 'effect_may_settle(learner_id, owner_id, started_tick, input_basis)';
const IDENTITY_COLS = ['learner_id', 'owner_kind', 'owner_id', 'step_key', 'label'] as const;
const rejectionAudit = (error: unknown, returned: boolean) => {
  const value = error as { status?: unknown; responseCode?: unknown; code?: unknown; name?: unknown } | null;
  const raw = typeof value?.responseCode === 'string' ? value.responseCode
    : typeof value?.code === 'string' ? value.code
      : typeof value?.name === 'string' ? value.name : 'rejected';
  const code = raw.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64) || 'rejected';
  const status = value?.status;
  const validStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599;
  return JSON.stringify({ rejected: true, ...(validStatus ? { status } : {}), code, returned });
};
const isSettlementRejection = (error: unknown) => {
  if (error instanceof LifecycleError || isFactNotFound(error) || isFactReadDenied(error)) return true;
  if (!error || typeof error !== 'object') return false;
  const status = (error as { status?: unknown }).status;
  return (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500)
    || (error as { code?: unknown }).code === '55000';
};
const hashJson = (value: unknown) => createHash('sha256').update(canonicalJsonString(value)).digest('hex');
const samePrice = (row: Pick<EffectRow, 'budget_route' | 'reserved_usd_micros'>, budget?: EffectBudget) =>
  row.budget_route === (budget?.route ?? null) && row.reserved_usd_micros === (budget ? String(budget.reserveUsdMicros) : null);

function completedEffectRow(learner: string, tick: Tick, spec: CompletedEffectSpec) {
  const input = spec.input === undefined ? null : canonicalizeJson(spec.input), result = canonicalizeJson(spec.result);
  return {
    learner_id: learner, owner_kind: spec.ownerKind, owner_id: spec.ownerId, step_key: spec.stepKey, label: spec.label,
    input_digest: spec.inputDigest ?? hashJson(input === null ? result : input),
    input: input === null ? null : JSON.stringify(input), provider_effect_id: spec.providerEffectId ?? null,
    state: 'done' as const, result: JSON.stringify(result), started_tick: tick, ended_tick: tick,
    budget_route: spec.budgetRoute ?? null, reserved_usd_micros: spec.reservedUsdMicros ?? null,
    actual_usd_micros: spec.actualUsdMicros ?? null,
  };
}
export async function recordCompletedEffect(tx: DbTransaction, tick: Tick, record: CompletedEffectRecord) {
  await tx.insert('effects', completedEffectRow(tx.learner, tick, record), { ignoreConflict: IDENTITY_COLS });
}
export async function upsertCompletedEffect(tx: DbTransaction, tick: Tick, spec: CompletedEffectSpec) {
  const row = completedEffectRow(tx.learner, tick, spec), cols = Object.keys(row);
  const { rowCount } = await tx.query(`INSERT INTO effects (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')})
    ON CONFLICT (learner_id, owner_kind, owner_id, step_key, label) DO UPDATE SET result=EXCLUDED.result, state='done',
      ended_tick=EXCLUDED.ended_tick, input=COALESCE(effects.input, EXCLUDED.input) WHERE effects.input_digest=EXCLUDED.input_digest`,
  Object.values(row));
  if (rowCount === 0) throw new EffectIdentityMismatch('Effect identity already used with different input');
}
export async function deleteSessionEffects(tx: DbQuery & Readonly<{ learner?: string }>, filter: SessionEffectFilter): Promise<number> {
  const learner = filter.learner ?? tx.learner;
  if (!learner) throw new Error('Session effect deletion requires a learner');
  const b = buildWhere('learner_id', learner, {
    eq: [['owner_id', filter.ownerId], ['step_key', filter.stepKey], ['label', filter.label]],
    any: [["COALESCE(result->>'sourceId',input->>'sourceId')", filter.sourceIds]],
    raw: ["owner_kind='session'"],
  });
  if (!b) return 0;
  if (b.where.length === 2) throw new Error('Session effect deletion requires at least one filter');
  return (await tx.query(`DELETE FROM effects WHERE ${b.where.join(' AND ')}`, b.params)).rowCount;
}
export const patchEffectResult = async (tx: DbTransaction, filter: EffectResultFilter, patch: JsonObject): Promise<number> =>
  (await tx.query(`UPDATE effects SET result=COALESCE(result,'{}'::jsonb) || $5::jsonb
    WHERE learner_id=$1 AND owner_kind=$2 AND owner_id=$3 AND step_key=$4
      AND ($6::text IS NULL OR label=$6) AND ($7::text IS NULL OR state=$7)
      AND ($8::bigint IS NULL OR started_tick=$8) AND ($9::text IS NULL OR provider_effect_id=$9)`,
  [tx.learner, filter.ownerKind ?? 'session', filter.ownerId, filter.stepKey, canonicalJsonString(patch),
    filter.label ?? null, filter.state ?? null, filter.startedTick ?? null, filter.providerEffectId ?? null])).rowCount;
function effectInputMetadata(input: Json): JsonObject | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const source = input as Record<string, Json>, metadata: Record<string, string> = {};
  for (const key of ['provider', 'model'] as const) if (typeof source[key] === 'string' && source[key]) metadata[key] = source[key];
  return Object.keys(metadata).length ? metadata : null;
}
// Check the entire operation before changing step identities, including any erased payloads.
export async function hasUnsettledSessionEffect(tx: ReadTransaction, ownerId: string, label: string) {
  const match = "learner_id=$1 AND owner_kind='session' AND owner_id=$2 AND label=$3";
  return !!await queryOne(tx, `SELECT 1 FROM effects WHERE ${match} AND state<>'done'
    UNION ALL SELECT 1 FROM erased_effect_receipts WHERE ${match} AND settlement='unknown' LIMIT 1`,
  [tx.learner, ownerId, label]);
}

export async function effectBudgetUsage(tx: ReadTransaction) {
  const row = await queryOne<{ settled: string; held: string }>(tx, `SELECT COALESCE(sum(actual_usd_micros),0)::text AS settled,
    COALESCE(sum(reserved_usd_micros) FILTER (WHERE actual_usd_micros IS NULL),0)::text AS held
    FROM (SELECT reserved_usd_micros,actual_usd_micros FROM effects WHERE learner_id=$1 AND reserved_usd_micros IS NOT NULL
      AND (prepaid_generation IS NULL OR EXISTS (SELECT 1 FROM work w WHERE w.learner_id=effects.learner_id
        AND w.id=effects.payload_work_id AND w.generation=effects.prepaid_generation AND w.state='ready'))
      UNION ALL SELECT reserved_usd_micros,actual_usd_micros FROM erased_effect_receipts
      WHERE learner_id=$1 AND reserved_usd_micros IS NOT NULL) charges`, [tx.learner]);
  return { settled: BigInt(row!.settled), held: BigInt(row!.held) };
}
// started_tick is a logical clock. runEffect issues a timestamped provider ULID at reservation.
// Age alone cannot prove that a provider has stopped. Require a closed publication fence too.
export async function retireExpiredEffects(tx: DbTransaction, nowMs = Date.now()) {
  await lockLearner(tx, tx.learner);
  const cutoff = ulidTimePrefix(Math.max(0, nowMs - 86_400_000));
  const eligible = `e.learner_id=$1 AND e.state='started' AND e.ended_tick IS NULL AND e.result IS NULL
    AND e.prepaid_generation IS NULL AND e.provider_effect_id ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'
    AND e.provider_effect_id COLLATE "C" < $2
    AND (e.input->'status' IS NULL OR (e.input#>>'{status,expiresAtMs}')::bigint <= $3)
    AND NOT EXISTS (SELECT FROM work w WHERE w.learner_id=e.learner_id
      AND (w.id=e.payload_work_id OR w.id=e.input_basis#>>'{work,workId}'
        OR w.id=e.owner_id OR w.slot_key=e.owner_id OR w.gather->>'id'=e.owner_id)
      AND w.state IN ('ready','waiting','pending','blocked'))
    AND NOT ${MAY_SETTLE}`;
  const args = [tx.learner, cutoff, nowMs];
  if (!await queryOne(tx, `SELECT 1 FROM effects e WHERE ${eligible} LIMIT 1`, args)) return 0;
  // The erasure fence forbids updating a revoked reservation. Preserve the same unknown
  // identity and all charges, including the ability to reconcile a late provider bill.
  return tx.withLearnerWrite(async tick => {
    const result = await tx.query(`WITH retired AS (
        DELETE FROM effects e WHERE ${eligible} RETURNING *
      )
      INSERT INTO erased_effect_receipts (learner_id, provider_effect_id, owner_id, started_tick, erased_tick,
        settlement, owner_kind, step_key, label, reserved_usd_micros, actual_usd_micros, budget_route)
      SELECT learner_id, provider_effect_id, owner_id, started_tick, $4, 'unknown', owner_kind, step_key, label,
        reserved_usd_micros, actual_usd_micros, budget_route FROM retired`, [...args, tick]);
    return result.rowCount;
  });
}

export async function expireResearchAnalysis(tx: DbTransaction, nowMs: number, retentionDays: number) {
  await lockLearner(tx, tx.learner);
  await retireExpiredEffects(tx, nowMs);
  await tx.query(`UPDATE effects SET result=CASE WHEN label='knowledge-maintenance-v1' THEN result - 'rationale' ELSE NULL END
    WHERE learner_id=$1 AND state='done' AND result IS NOT NULL AND ((label='knowledge-maintenance-v1' AND result ? 'rationale') OR
      (label='knowledge-maintenance-call-v1' AND (result ? 'value' OR result ? 'failure' OR result ? 'refund' OR $2=0::bigint
        OR COALESCE((result->>'recordedAtMs')::bigint,0) <= $3::bigint-$2*86400000::bigint)))`,
  [tx.learner, retentionDays, nowMs]);
  await tx.query(`UPDATE effects SET input=input-'status' WHERE learner_id=$1 AND label='knowledge-maintenance-call-v1'
    AND (input->'status'->>'expiresAtMs')::bigint<=$2`, [tx.learner, nowMs]);
}
export const readActiveEffectStatus = async (tx: ReadTransaction, label: string, nowMs: number) =>
  (await queryOne<{ data: JsonObject }>(tx, `SELECT input->'status'->'data' AS data FROM effects WHERE learner_id=$1 AND label=$2
    AND state='started' AND (input->'status'->>'expiresAtMs')::bigint>$3 ORDER BY started_tick DESC LIMIT 1`,
  [tx.learner, label, nowMs]))?.data;
async function requireBudget(tx: ReadTransaction, budget: EffectBudget, calls: number) {
  if (!calls) return;
  const { settled, held } = await effectBudgetUsage(tx);
  if (settled + held + BigInt(calls) * BigInt(budget.reserveUsdMicros) > BigInt(budget.limitUsdMicros)) {
    throw new EffectBudgetExceeded('Effect budget exhausted');
  }
}
async function checkEffectAccess(tx: ReadTransaction, request: EffectRequest, authorize?: (tx: DbTransaction) => Promise<void> | void) {
  await assertUnburned(tx, 'fact', [request.ownerId]);
  if (request.payloadWork) await assertPayloadWork(tx, request.payloadWork);
  await authorize?.(tx as DbTransaction);
}
async function reserveFollowups(
  tx: DbTransaction, identity: EffectIdentity, work: WorkRef, budget: EffectBudget, followups: readonly string[], firstCall: boolean,
) {
  const [learner, ownerKind, ownerId, , label] = identity, scope = [learner, ownerKind, ownerId, label] as const;
  const rows = await queryRows<
    Pick<EffectRow, 'budget_route' | 'reserved_usd_micros' | 'prepaid_generation' | 'payload_work_id'> & { step_key: string }
  >(tx, `SELECT step_key, budget_route, reserved_usd_micros::text, prepaid_generation::text, payload_work_id
    FROM effects WHERE ${BY_OWNER_LABEL} AND step_key=ANY($5)`, [...scope, followups]);
  const stale = rows.filter(r =>
    r.payload_work_id === work.workId && r.prepaid_generation !== null && r.prepaid_generation !== work.generation);
  const retained = rows.filter(r => !stale.includes(r));
  if (retained.some(r => !samePrice(r, budget) || (r.prepaid_generation !== null && r.payload_work_id !== work.workId))) {
    throw new EffectIdentityMismatch('Effect stage already held or used with different terms');
  }
  const missing = followups.filter(step => !retained.some(r => r.step_key === step));
  await requireBudget(tx, budget, missing.length + Number(firstCall));
  if (!missing.length) return;
  await tx.withLearnerWrite(async tick => {
    if (stale.length) {
      await tx.query(`DELETE FROM effects WHERE ${BY_OWNER_LABEL} AND step_key=ANY($5) AND prepaid_generation IS NOT NULL`, [
        ...scope, stale.map(r => r.step_key),
      ]);
    }
    for (const step of missing) {
      await tx.insert('effects', {
        learner_id: learner, owner_kind: ownerKind, owner_id: ownerId, step_key: step, label, input_digest: '', state: 'started',
        started_tick: tick, payload_work_id: work.workId, prepaid_generation: work.generation,
        reserved_usd_micros: budget.reserveUsdMicros, budget_route: budget.route,
      });
    }
  });
}
async function publishPricedReceipt(tx: DbTransaction, identity: EffectIdentity, providerEffectId: string | null): Promise<EffectResult> {
  await lockLearner(tx, tx.learner);
  const receipt = await queryOne<{ state: 'started' | 'done'; result: unknown }>(tx, `SELECT state,result FROM effects
    WHERE ${BY_IDENTITY} AND provider_effect_id=$6 AND state IN ('started','done') AND result IS NOT NULL
      AND reserved_usd_micros IS NOT NULL AND ${MAY_SETTLE}`, [...identity, providerEffectId]);
  if (!receipt) return { kind: 'unknown', providerEffectId };
  const result = json.parse(receipt.result);
  if (receipt.state === 'started') {
    await tx.withLearnerWrite(tick => tx.query(`UPDATE effects SET state='done', ended_tick=$6 WHERE ${BY_IDENTITY}`, [...identity, tick]));
  }
  return { kind: 'done', result };
}
export async function runEffect(
  db: Db, request: EffectRequest,
  invoke: (providerEffectId: string, checkDispatch: (tx: DbTransaction) => Promise<void>) => Promise<Json>,
  authorize?: (tx: DbTransaction) => Promise<void> | void,
  basis?: { manifest: Manifest; recipientKey?: string; work?: WorkRef & { ownerSlot?: WorkRequest } }, budget?: EffectBudget,
): Promise<EffectResult> {
  const { ownerKind, ownerId, stepKey, label, input, payloadWork: work } = request;
  const learner = learnerId(request.learner), identity: EffectIdentity = [learner, ownerKind, ownerId, stepKey, label];
  const digest = hashJson(input), stages = budget?.workStages;
  if (budget && (!Number.isSafeInteger(budget.reserveUsdMicros) || budget.reserveUsdMicros <= 0 ||
      !Number.isSafeInteger(budget.limitUsdMicros) || budget.limitUsdMicros <= 0 || !budget.route)) {
    throw new Error('Invalid effect budget');
  }
  if (stages && (!work || (stages !== 'claim' && (stages.followups.includes(stepKey) ||
      new Set(stages.followups).size !== stages.followups.length)))) {
    throw new Error('Invalid effect stage reservation');
  }
  const endpoint = ownerKind === 'session' && !budget && !work && !basis;
  const localAttempt = endpoint ? request.localAttempt : undefined;
  const recheckBasis = async (tx: DbTransaction) => {
    if (basis) await assertManifestAuth(tx, [{ manifest: basis.manifest }], basis.manifest.purpose);
  };
  const reservation = await db.tx({ learner }, async tx => {
    await lockLearner(tx, learner);
    await assertUnburned(tx, 'fact', [ownerId]);
    const erased = await queryOne<{ provider_effect_id: string }>(
      tx, `SELECT provider_effect_id FROM erased_effect_receipts WHERE ${BY_IDENTITY}`, identity,
    );
    if (erased) return { kind: 'unknown', providerEffectId: erased.provider_effect_id } as const;
    if (work) await assertPayloadWork(tx, work);
    await authorize?.(tx);
    await recheckBasis(tx);
    const prior = await queryOne<EffectRow>(tx, `SELECT input_digest, provider_effect_id, state, result, budget_route,
      input->'localAttempt' AS local_attempt,
      reserved_usd_micros::text, prepaid_generation::text, payload_work_id, input_basis IS NULL AS legacy,
      result IS NOT NULL AS has_result, ${MAY_SETTLE} AS basis_current FROM effects WHERE ${BY_IDENTITY}`, identity);
    let reclaim = false;
    if (prior && prior.prepaid_generation === null) {
      if (prior.input_digest !== digest || !samePrice(prior, budget)) {
        throw new EffectIdentityMismatch('Effect identity already used with different input');
      }
      if (budget && stages && stages !== 'claim' && prior.has_result && prior.basis_current) {
        await reserveFollowups(tx, identity, work!, budget, stages.followups, false);
      }
      if (budget && prior.state === 'started' && prior.has_result) return publishPricedReceipt(tx, identity, prior.provider_effect_id);
      if (prior.state === 'done') {
        if (!prior.basis_current && prior.legacy) {
          throw new LifecycleError(409, '旧发送凭据缺少跨删除水位的输入依据。', 'legacy_effect_basis_missing');
        }
        if (!prior.basis_current) throw new Error('Effect inputs no longer authorized');
        return { kind: 'done', result: json.parse(prior.result) } as const;
      }
      // A dead worker cannot clean up. Only a later attempt of the same activity may replace its local reservation.
      reclaim = !!localAttempt && prior.basis_current && !prior.has_result && prior.state === 'started'
        && !!prior.local_attempt && prior.local_attempt.scope === localAttempt.scope && prior.local_attempt.number < localAttempt.number;
      if (!reclaim) return {
        kind: 'unknown', providerEffectId: prior.provider_effect_id,
        ...(budget && prior.state === 'started' ? { inFlight: true as const } : {}),
      } as const;
    }
    if (stages === 'claim') {
      if (!prior || prior.prepaid_generation !== work!.generation || prior.payload_work_id !== work!.workId || !samePrice(prior, budget)) {
        throw new EffectIdentityMismatch('Effect stage has no matching work reservation');
      }
    } else if (prior && !reclaim) throw new EffectIdentityMismatch('Effect stage must claim its work reservation');
    else if (budget && stages) await reserveFollowups(tx, identity, work!, budget, stages.followups, true);
    else if (budget) await requireBudget(tx, budget, 1);
    const providerEffectId = newUlid();
    const metadata = effectInputMetadata(input);
    const inputMetadata = request.status || localAttempt
      ? { ...metadata, ...(request.status && { status: request.status }), ...(localAttempt && { localAttempt }) }
      : metadata;
    return tx.withLearnerWrite(async tick => {
      if (reclaim) {
        await tx.query(`DELETE FROM effects WHERE ${BY_IDENTITY} AND state='started' AND provider_effect_id=$6`,
          [...identity, prior!.provider_effect_id]);
      }
      if (stages === 'claim') await tx.query(`DELETE FROM effects WHERE ${BY_IDENTITY} AND prepaid_generation IS NOT NULL`, identity);
      await tx.insert('effects', {
        learner_id: learner, owner_kind: ownerKind, owner_id: ownerId, step_key: stepKey, label, input_digest: digest,
        input: inputMetadata === null ? null : JSON.stringify(inputMetadata),
        provider_effect_id: providerEffectId,
        state: 'started', started_tick: tick, input_basis: basis ? JSON.stringify(basis) : null,
        ...(work && { payload_work_id: work.workId }),
        ...(budget && { reserved_usd_micros: budget.reserveUsdMicros, budget_route: budget.route }),
      });
      return { kind: 'invoke', providerEffectId, tick, deletionWatermark: await deletionWatermark(tx) } as const;
    });
  });
  if (reservation.kind !== 'invoke') return reservation;
  let dispatchError: { value: unknown } | undefined;
  let supersededAtDispatch = false;
  const checkDispatch = async (tx: DbTransaction) => {
    try {
      if (tx.learner !== learner) throw new Error('Effect dispatch learner mismatch');
      await lockLearner(tx, learner);
      await checkEffectAccess(tx, request);
      await recheckBasis(tx);
      if (!basis) await assertDeletionWatermark(tx, reservation.deletionWatermark);
      const active = await queryOne(tx, `SELECT 1 FROM effects WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$6
        AND provider_effect_id=$7 AND ${MAY_SETTLE}`, [...identity, reservation.tick, reservation.providerEffectId]);
      if (!active) {
        if (localAttempt) {
          const current = await queryOne<{ provider_effect_id: string }>(
            tx, `SELECT provider_effect_id FROM effects WHERE ${BY_IDENTITY}`, identity,
          );
          if (!current || current.provider_effect_id !== reservation.providerEffectId) supersededAtDispatch = true;
        }
        throw new LifecycleError(409, '原发送凭据已失效。', 'effect_dispatch_stale');
      }
    } catch (error) {
      dispatchError = { value: error };
      throw error;
    }
  };
  const settleActualAmount = async (tx: DbTransaction, amount: number) => {
    const keys = [learner, reservation.providerEffectId, reservation.tick, amount] as const;
    for (const table of ['effects', 'erased_effect_receipts'] as const) {
      const sql = `UPDATE ${table} SET actual_usd_micros=$4 WHERE learner_id=$1 AND provider_effect_id=$2
        AND started_tick=$3 AND reserved_usd_micros IS NOT NULL AND actual_usd_micros IS NULL`;
      if ((await tx.query(sql, keys)).rowCount) return;
    }
  };
  let outcome: EffectResult, encoded: string | null = null, actual: number | null = null, invoked: { value: Json } | undefined;
  try {
    invoked = { value: canonicalizeJson(await invoke(reservation.providerEffectId, checkDispatch)) };
  } catch (error) {
    // Cancellation may also invalidate authorize(). Release only this attempt, without publishing any result.
    const unsent = (endpoint || (ownerKind === 'session' && !budget && !work))
      && request.cancelUnsent?.() === true;
    if (unsent || (endpoint && request.cancellation?.signal.aborted && request.cancellation.safeToRelease())) {
      await db.tx({ learner }, tx => tx.withLearnerWrite(() => tx.query(
        `DELETE FROM effects WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$6 AND provider_effect_id=$7
          AND result IS NULL AND ($8 OR ${MAY_SETTLE})`, [...identity, reservation.tick, reservation.providerEffectId, unsent],
      )));
      throw error;
    }
    if (dispatchError && error === dispatchError.value) {
      if (budget) await db.tx({ learner }, tx => tx.withLearnerWrite(() => settleActualAmount(tx, 0))).catch(() => {});
      if (supersededAtDispatch) return { kind: 'unknown', providerEffectId: reservation.providerEffectId, superseded: true } as const;
      throw error;
    }
    outcome = { kind: 'unknown', providerEffectId: reservation.providerEffectId };
  }
  if (invoked) {
    if (budget) {
      try {
        const reported = budget.actualUsdMicros(invoked.value);
        if (reported !== null && Number.isSafeInteger(reported) && reported >= 0) actual = reported;
      } catch { actual = null; }
    }
    encoded = JSON.stringify(invoked.value);
    outcome = { kind: 'done', result: invoked.value };
  }
  if (budget && encoded !== null) {
    const saved = await db.tx({ learner }, tx => tx.withLearnerWrite(async () => {
      if (actual !== null) await settleActualAmount(tx, actual);
      if (basis && !(await verifyManifestAuth(tx, [{ manifest: basis.manifest, purpose: basis.manifest.purpose }])).valid) {
        return false;
      }
      return (await tx.query(`UPDATE effects SET result=$6 WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$7
        AND result IS NULL AND ${MAY_SETTLE}`, [...identity, encoded, reservation.tick])).rowCount === 1;
    }));
    if (!saved) return { kind: 'unknown', providerEffectId: reservation.providerEffectId };
    return db.tx({ learner }, tx => publishPricedReceipt(tx, identity, reservation.providerEffectId));
  }
  if (!budget) {
    let rejection: { error: unknown } | undefined;
    try {
      return await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
        try {
          await assertUnburned(tx, 'fact', [ownerId]);
          if (!basis) await assertDeletionWatermark(tx, reservation.deletionWatermark);
          await authorize?.(tx);
          await recheckBasis(tx);
        } catch (error) {
          rejection = { error };
          throw error;
        }
        const updated = await tx.query(`UPDATE effects SET state=$6, result=$7, ended_tick=$8, input=input-'status'
          WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$9 AND provider_effect_id=$10`,
        [...identity, outcome.kind, encoded, tick, reservation.tick, reservation.providerEffectId])
          .catch(error => { rejection = { error }; throw error; });
        if (updated.rowCount !== 1) {
          if (localAttempt) return { kind: 'unknown', providerEffectId: reservation.providerEffectId, superseded: true } as const;
          throw new Error('Effect reservation no longer active');
        }
        return outcome;
      }));
    } catch (error) {
      // Close the abandoned reservation as an auditable rejection without publishing any result body.
      if (rejection?.error === error && isSettlementRejection(error)) {
        const audit = rejectionAudit(error, invoked !== undefined);
        await db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
          const updated = await tx.query(
            `UPDATE effects SET state='unknown', result=$6, ended_tick=$7, input=input-'status'
              WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$8 AND provider_effect_id=$9
                AND result IS NULL AND ended_tick IS NULL
                AND (${MAY_SETTLE} OR (
                  NOT EXISTS (SELECT FROM erasure_requests WHERE learner_id=$1 AND generation>started_tick)
                  AND NOT EXISTS (SELECT FROM tombstones WHERE learner_id=$1 AND kind='fact'
                    AND (id=$3 OR (input_basis ? 'manifest' AND EXISTS (
                      SELECT FROM jsonb_array_elements(input_basis->'manifest'->'inputs') i
                      WHERE i->>'kind'='fact' AND i->>'id'=tombstones.id))))))`,
            [...identity, audit, tick, reservation.tick, reservation.providerEffectId],
          );
          if (updated.rowCount === 1) return 1;
          // A frozen/erased reservation cannot be updated; move it to the unknown receipt ledger instead of resurrecting it.
          const deleted = await tx.query(
            `DELETE FROM effects WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$6
              AND provider_effect_id=$7 AND result IS NULL AND NOT ${MAY_SETTLE}`,
            [...identity, reservation.tick, reservation.providerEffectId],
          );
          if (deleted.rowCount !== 1) return 0;
          await tx.insert('erased_effect_receipts', {
            learner_id: learner, provider_effect_id: reservation.providerEffectId, owner_id: ownerId,
            started_tick: reservation.tick, erased_tick: tick, settlement: 'unknown',
            owner_kind: ownerKind, step_key: stepKey, label,
          });
          return 1;
        })).catch((cleanupError: unknown) => {
          const pgCode = cleanupError && typeof cleanupError === 'object'
            ? (cleanupError as { code?: unknown }).code : undefined;
          if (pgCode === '40001' || pgCode === '40P01' || pgCode === '23505') return;
          console.warn('[kernel/effects] failed to close rejected reservation', {
            ownerKind, label, stepKey, pgCode: typeof pgCode === 'string' ? pgCode : undefined,
            message: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
          });
        });
      }
      throw error;
    }
  }
  return db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    if (!(await queryOne(tx, `SELECT 1 FROM effects WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$6
      AND ${MAY_SETTLE}`, [...identity, reservation.tick]))) {
      return { kind: 'unknown', providerEffectId: reservation.providerEffectId };
    }
    const updated = await tx.query(`UPDATE effects SET state=$6, result=$7, ended_tick=$8, input=input-'status'
      WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$9`, [...identity, outcome.kind, encoded, tick, reservation.tick]);
    if (updated.rowCount !== 1) {
      if (localAttempt) return { kind: 'unknown', providerEffectId: reservation.providerEffectId, superseded: true } as const;
      throw new Error('Effect reservation no longer active');
    }
    return outcome;
  }));
}
const localReadQueue = new Map<string, Promise<unknown>>();
function serializeLocalRead<T>(key: string, run: () => Promise<T>): Promise<T> {
  const next = (localReadQueue.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
  const tail = next.then(() => {}, () => {});
  localReadQueue.set(key, tail);
  void tail.finally(() => { if (localReadQueue.get(key) === tail) localReadQueue.delete(key); });
  return next;
}
export async function recordLocalRead(
  db: Db, request: EffectRequest, read: (tx: ReadTransaction) => Promise<string>, authorize: (tx: DbTransaction) => Promise<void>,
): Promise<string> {
  const learner = learnerId(request.learner), digest = hashJson(request.input);
  const identity: EffectIdentity = [learner, request.ownerKind, request.ownerId, request.stepKey, request.label];
  const checkSaved = (saved: Pick<EffectRow, 'state' | 'result' | 'input_digest'>) => {
    if (saved.input_digest !== digest || saved.state !== 'done' || typeof saved.result !== 'string') {
      throw new Error('Workspace read receipt does not match the request');
    }
    return saved.result;
  };
  const findSaved = (tx: ReadTransaction) => queryOne<Pick<EffectRow, 'state' | 'result' | 'input_digest'>>(
    tx, `SELECT state, result, input_digest FROM effects WHERE ${BY_IDENTITY}`, identity,
  );
  const persist = (tx: DbTransaction, result: string) => tx.withLearnerWrite(async tick => {
    await tx.insert('effects', {
      learner_id: learner, owner_kind: request.ownerKind, owner_id: request.ownerId, step_key: request.stepKey,
      label: request.label, input_digest: digest, ...(request.payloadWork && { payload_work_id: request.payloadWork.workId }),
      state: 'done', result: JSON.stringify(result), started_tick: tick, ended_tick: tick,
    });
    return result;
  });
  const readClock = (tx: ReadTransaction) => readLearnerClock(tx).catch(() => '0' as Tick);
  const commitLocalRead = (compute: (tx: DbTransaction) => Promise<string>) => db.tx({ learner }, async tx => {
    await lockLearner(tx, learner);
    await checkEffectAccess(tx, request, authorize);
    const saved = await findSaved(tx);
    return saved ? checkSaved(saved) : persist(tx, await compute(tx));
  });
  if (!request.label.startsWith('local:')) return commitLocalRead(read);
  return serializeLocalRead(identity.join('\0'), async () => {
    const staged = await db.snapshot({ learner }, async tx => {
      await checkEffectAccess(tx, request, authorize);
      const saved = await findSaved(tx);
      return saved ? { cached: true as const, value: checkSaved(saved) }
        : { cached: false as const, clock: await readClock(tx), value: await read(tx) };
    });
    return staged.cached ? staged.value : commitLocalRead(async tx => ((await readClock(tx)) === staged.clock ? staged.value : read(tx)));
  });
}
