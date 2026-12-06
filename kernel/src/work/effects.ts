import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalizeJson, canonicalJsonString } from '../commands/canonical.ts';
import { readLearnerClock } from '../commands/fact-queries.ts';
import { lockLearner } from '../db/learner.ts';
import type { Db, DbQuery, DbTransaction, ReadTransaction, SqlValue } from '../db/types.ts';
import { learnerId, type Tick } from '../declarations/ids.ts';
import type { Json, JsonObject } from '../declarations/types.ts';
import type { Manifest } from '../derivations/manifest.ts';
import { assertDeletionWatermark, assertUnburned, deletionWatermark, LifecycleError } from '../lifecycle.ts';
import type { WorkRef, WorkRequest } from './demand.ts';
import { newUlid } from './identity.ts';
import { assertPayloadWork } from './payload.ts';

export type EffectRequest = {
  readonly learner: string; readonly ownerKind: 'derivation' | 'session'; readonly ownerId: string;
  readonly stepKey: string; readonly label: string; readonly input: Json;
  readonly payloadWork?: WorkRef; readonly status?: { readonly expiresAtMs: number; readonly data: JsonObject };
};
export type EffectResult =
  | { readonly kind: 'done'; readonly result: Json }
  | { readonly kind: 'unknown'; readonly providerEffectId: string | null; readonly inFlight?: true };
export type CompletedEffectRecord = {
  readonly ownerKind: 'derivation' | 'session'; readonly ownerId: string; readonly stepKey: string;
  readonly label: string; readonly input: Json; readonly result: Json; readonly providerEffectId?: string;
  readonly budgetRoute?: string; readonly reservedUsdMicros?: number; readonly actualUsdMicros?: number | null;
};
export type CompletedEffectSpec = Omit<CompletedEffectRecord, 'input'> & { readonly input?: Json; readonly inputDigest?: string };
export type SessionEffectFilter = { readonly learner?: string; readonly ownerId?: string; readonly stepKey?: string; readonly label?: string; readonly sourceIds?: readonly string[] };
export type EffectResultFilter = { readonly ownerKind?: 'derivation' | 'session'; readonly ownerId: string; readonly stepKey: string; readonly label?: string };
export type EffectBudget = {
  readonly route: string; readonly limitUsdMicros: number; readonly reserveUsdMicros: number;
  readonly actualUsdMicros: (result: Json) => number | null;
  readonly workStages?: { readonly followups: readonly string[] } | 'claim';
};
export class EffectBudgetExceeded extends Error {}
export class EffectIdentityMismatch extends Error {}

type EffectIdentity = readonly [string, EffectRequest['ownerKind'], string, string, string];
type EffectRow = {
  input_digest: string; basis_current: boolean; has_result: boolean; legacy: boolean;
  provider_effect_id: string | null; budget_route: string | null; reserved_usd_micros: string | null;
  prepaid_generation: string | null; payload_work_id: string | null; state: 'started' | 'done' | 'unknown'; result: unknown;
};

const json = z.json();
const BY_IDENTITY = 'learner_id=$1 AND owner_kind=$2 AND owner_id=$3 AND step_key=$4 AND label=$5';
const MAY_SETTLE = 'effect_may_settle(learner_id, owner_id, started_tick, input_basis)';
const IDENTITY_COLS = ['learner_id', 'owner_kind', 'owner_id', 'step_key', 'label'] as const;
const hashJson = (value: unknown) => createHash('sha256').update(canonicalJsonString(value)).digest('hex');

function completedEffectRow(learner: string, tick: Tick, spec: CompletedEffectSpec) {
  const input = spec.input === undefined ? null : canonicalizeJson(spec.input);
  const result = canonicalizeJson(spec.result);
  return {
    learner_id: learner, owner_kind: spec.ownerKind, owner_id: spec.ownerId, step_key: spec.stepKey, label: spec.label,
    input_digest: spec.inputDigest ?? hashJson(input === null ? result : input),
    input: input === null ? null : JSON.stringify(input),
    provider_effect_id: spec.providerEffectId ?? null, state: 'done' as const, result: JSON.stringify(result),
    started_tick: tick, ended_tick: tick, budget_route: spec.budgetRoute ?? null,
    reserved_usd_micros: spec.reservedUsdMicros ?? null, actual_usd_micros: spec.actualUsdMicros ?? null,
  };
}

/** Record an already-finished provider call inside the caller's transaction; replay-safe. */
export async function recordCompletedEffect(tx: DbTransaction, tick: Tick, record: CompletedEffectRecord) {
  await tx.insert('effects', completedEffectRow(tx.learner, tick, record), { ignoreConflict: IDENTITY_COLS });
}

/** Insert or overwrite a completed effect receipt (updating result/state/ended_tick on conflict). */
export async function upsertCompletedEffect(tx: DbTransaction, tick: Tick, spec: CompletedEffectSpec) {
  const row = completedEffectRow(tx.learner, tick, spec);
  await tx.query(
    `INSERT INTO effects (learner_id, owner_kind, owner_id, step_key, label, input_digest, input,
       provider_effect_id, state, result, started_tick, ended_tick, budget_route, reserved_usd_micros, actual_usd_micros)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (learner_id, owner_kind, owner_id, step_key, label)
     DO UPDATE SET result=EXCLUDED.result, state='done', ended_tick=EXCLUDED.ended_tick,
       input_digest=EXCLUDED.input_digest, input=COALESCE(EXCLUDED.input, effects.input)`,
    [row.learner_id, row.owner_kind, row.owner_id, row.step_key, row.label, row.input_digest, row.input,
      row.provider_effect_id, row.state, row.result, row.started_tick, row.ended_tick,
      row.budget_route, row.reserved_usd_micros, row.actual_usd_micros],
  );
}

/** Delete session-owned effects matching the given narrow filter. */
export async function deleteSessionEffects(tx: DbQuery & { readonly learner?: string }, filter: SessionEffectFilter): Promise<number> {
  const learner = filter.learner ?? tx.learner;
  if (!learner) throw new Error('Session effect deletion requires a learner');
  if (filter.sourceIds && !filter.sourceIds.length) return 0;
  const params: SqlValue[] = [learner];
  const where = ['learner_id=$1', "owner_kind='session'"];
  if (filter.ownerId !== undefined) where.push(`owner_id=$${params.push(filter.ownerId)}`);
  if (filter.stepKey !== undefined) where.push(`step_key=$${params.push(filter.stepKey)}`);
  if (filter.label !== undefined) where.push(`label=$${params.push(filter.label)}`);
  if (filter.sourceIds !== undefined) {
    where.push(`COALESCE(result->>'sourceId',input->>'sourceId')=ANY($${params.push(filter.sourceIds)}::text[])`);
  }
  if (where.length === 2) throw new Error('Session effect deletion requires at least one filter');
  return (await tx.query(`DELETE FROM effects WHERE ${where.join(' AND ')}`, params)).rowCount;
}

/** Shallow-merge JSON fields into an existing effect receipt's result object. */
export async function patchEffectResult(tx: DbTransaction, filter: EffectResultFilter, patch: JsonObject): Promise<number> {
  return (await tx.query(
    `UPDATE effects SET result=COALESCE(result,'{}'::jsonb) || $5::jsonb
     WHERE learner_id=$1 AND owner_kind=$2 AND owner_id=$3 AND step_key=$4 AND ($6::text IS NULL OR label=$6)`,
    [tx.learner, filter.ownerKind ?? 'session', filter.ownerId, filter.stepKey, canonicalJsonString(patch), filter.label ?? null],
  )).rowCount;
}

function effectInputMetadata(input: Json): JsonObject | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const source = input as Record<string, Json>;
  const metadata: Record<string, string> = {};
  for (const key of ['provider', 'model'] as const) {
    if (typeof source[key] === 'string' && source[key]) metadata[key] = source[key];
  }
  return Object.keys(metadata).length ? metadata : null;
}

export async function effectBudgetUsage(tx: ReadTransaction) {
  const { rows: [row] } = await tx.query<{ settled: string; held: string }>(
    `SELECT COALESCE(sum(actual_usd_micros),0)::text AS settled,
      COALESCE(sum(reserved_usd_micros) FILTER (WHERE actual_usd_micros IS NULL),0)::text AS held
      FROM (
        SELECT reserved_usd_micros,actual_usd_micros FROM effects
        WHERE learner_id=$1 AND reserved_usd_micros IS NOT NULL
          AND (prepaid_generation IS NULL OR EXISTS (
            SELECT 1 FROM work w WHERE w.learner_id=effects.learner_id AND w.id=effects.payload_work_id
              AND w.generation=effects.prepaid_generation AND w.state='ready'))
        UNION ALL
        SELECT reserved_usd_micros,actual_usd_micros FROM erased_effect_receipts
        WHERE learner_id=$1 AND reserved_usd_micros IS NOT NULL
      ) charges`, [tx.learner],
  );
  return { settled: BigInt(row!.settled), held: BigInt(row!.held) };
}

export async function expireResearchAnalysis(tx: DbTransaction, nowMs: number, retentionDays: number) {
  await lockLearner(tx, tx.learner);
  await tx.query(
    `UPDATE effects SET result=CASE WHEN label='knowledge-maintenance-v1' THEN result - 'rationale' ELSE NULL END
     WHERE learner_id=$1 AND state='done' AND result IS NOT NULL AND (
       (label='knowledge-maintenance-v1' AND result ? 'rationale') OR
       (label='knowledge-maintenance-call-v1' AND (
         result ? 'value' OR result ? 'failure' OR result ? 'refund' OR $2=0::bigint OR
         COALESCE((result->>'recordedAtMs')::bigint,0) <= $3::bigint-$2*86400000::bigint)))`,
    [tx.learner, retentionDays, nowMs],
  );
  await tx.query(
    `UPDATE effects SET input=input-'status' WHERE learner_id=$1 AND label='knowledge-maintenance-call-v1'
     AND (input->'status'->>'expiresAtMs')::bigint<=$2`, [tx.learner, nowMs],
  );
}

export async function readActiveEffectStatus(tx: ReadTransaction, label: string, nowMs: number) {
  const { rows: [row] } = await tx.query<{ data: JsonObject }>(
    `SELECT input->'status'->'data' AS data FROM effects
     WHERE learner_id=$1 AND label=$2 AND state='started' AND (input->'status'->>'expiresAtMs')::bigint>$3
     ORDER BY started_tick DESC LIMIT 1`, [tx.learner, label, nowMs],
  );
  return row?.data;
}

async function requireBudget(tx: ReadTransaction, budget: EffectBudget, calls: number) {
  if (!calls) return;
  const { settled, held } = await effectBudgetUsage(tx);
  if (settled + held + BigInt(calls) * BigInt(budget.reserveUsdMicros) > BigInt(budget.limitUsdMicros)) {
    throw new EffectBudgetExceeded('Effect budget exhausted');
  }
}

const samePrice = (row: Pick<EffectRow, 'budget_route' | 'reserved_usd_micros'>, budget?: EffectBudget) =>
  row.budget_route === (budget?.route ?? null) && row.reserved_usd_micros === (budget ? String(budget.reserveUsdMicros) : null);

async function checkEffectAccess(tx: ReadTransaction, request: EffectRequest, authorize?: (tx: DbTransaction) => Promise<void> | void) {
  await assertUnburned(tx, 'fact', [request.ownerId]);
  if (request.payloadWork) await assertPayloadWork(tx, request.payloadWork);
  await authorize?.(tx as DbTransaction);
}

async function reserveFollowups(
  tx: DbTransaction, identity: EffectIdentity, work: WorkRef, budget: EffectBudget, followups: readonly string[], firstCall: boolean,
) {
  const [learner, ownerKind, ownerId, , label] = identity;
  const { rows } = await tx.query<Pick<EffectRow, 'budget_route' | 'reserved_usd_micros' | 'prepaid_generation' | 'payload_work_id'> & { step_key: string }>(
    `SELECT step_key, budget_route, reserved_usd_micros::text, prepaid_generation::text, payload_work_id
     FROM effects WHERE learner_id=$1 AND owner_kind=$2 AND owner_id=$3 AND label=$4 AND step_key=ANY($5)`,
    [learner, ownerKind, ownerId, label, followups],
  );
  const stale = rows.filter(row => row.payload_work_id === work.workId && row.prepaid_generation !== null && row.prepaid_generation !== work.generation);
  const retained = rows.filter(row => !stale.includes(row));
  if (retained.some(row => !samePrice(row, budget) || (row.prepaid_generation !== null && row.payload_work_id !== work.workId))) {
    throw new EffectIdentityMismatch('Effect stage already held or used with different terms');
  }
  const missing = followups.filter(step => !retained.some(row => row.step_key === step));
  await requireBudget(tx, budget, missing.length + Number(firstCall));
  if (!missing.length) return;
  await tx.withLearnerWrite(async tick => {
    if (stale.length) await tx.query(
      `DELETE FROM effects WHERE learner_id=$1 AND owner_kind=$2 AND owner_id=$3 AND label=$4 AND step_key=ANY($5) AND prepaid_generation IS NOT NULL`,
      [learner, ownerKind, ownerId, label, stale.map(row => row.step_key)],
    );
    for (const step of missing) await tx.insert('effects', {
      learner_id: learner, owner_kind: ownerKind, owner_id: ownerId, step_key: step, label, input_digest: '', state: 'started',
      started_tick: tick, payload_work_id: work.workId, prepaid_generation: work.generation,
      reserved_usd_micros: budget.reserveUsdMicros, budget_route: budget.route,
    });
  });
}

async function publishPricedReceipt(tx: DbTransaction, identity: EffectIdentity, providerEffectId: string | null): Promise<EffectResult> {
  await lockLearner(tx, tx.learner);
  const { rows: [receipt] } = await tx.query<{ state: 'started' | 'done'; result: unknown }>(
    `SELECT state,result FROM effects WHERE ${BY_IDENTITY} AND provider_effect_id=$6
       AND state IN ('started','done') AND result IS NOT NULL AND reserved_usd_micros IS NOT NULL AND ${MAY_SETTLE}`,
    [...identity, providerEffectId],
  );
  if (!receipt) return { kind: 'unknown', providerEffectId };
  const result = json.parse(receipt.result);
  if (receipt.state === 'started') await tx.withLearnerWrite(tick => tx.query(
    `UPDATE effects SET state='done', ended_tick=$6 WHERE ${BY_IDENTITY}`, [...identity, tick],
  ));
  return { kind: 'done', result };
}

/** A supplied authorization check runs under the learner lock for reservation and replay. */
export async function runEffect(
  db: Db, request: EffectRequest,
  invoke: (providerEffectId: string, checkDispatch: (tx: DbTransaction) => Promise<void>) => Promise<Json>,
  authorize?: (tx: DbTransaction) => Promise<void> | void,
  basis?: { manifest: Manifest; work?: WorkRef & { ownerSlot?: WorkRequest } },
  budget?: EffectBudget,
): Promise<EffectResult> {
  const { ownerKind, ownerId, stepKey, label, input } = request;
  const learner = learnerId(request.learner);
  const identity: EffectIdentity = [learner, ownerKind, ownerId, stepKey, label];
  const digest = hashJson(input);
  if (budget && (!Number.isSafeInteger(budget.reserveUsdMicros) || budget.reserveUsdMicros <= 0 ||
      !Number.isSafeInteger(budget.limitUsdMicros) || budget.limitUsdMicros <= 0 || !budget.route)) throw new Error('Invalid effect budget');
  const stages = budget?.workStages;
  const work = request.payloadWork;
  if (stages && (!work || (stages !== 'claim' && (stages.followups.includes(stepKey) || new Set(stages.followups).size !== stages.followups.length)))) {
    throw new Error('Invalid effect stage reservation');
  }
  const reservation = await db.tx({ learner }, async tx => {
    await lockLearner(tx, learner);
    await assertUnburned(tx, 'fact', [ownerId]);
    const { rows: [erased] } = await tx.query<{ provider_effect_id: string }>(
      `SELECT provider_effect_id FROM erased_effect_receipts WHERE ${BY_IDENTITY}`, identity,
    );
    if (erased) return { kind: 'unknown', providerEffectId: erased.provider_effect_id } as const;
    if (work) await assertPayloadWork(tx, work);
    await authorize?.(tx);
    const { rows: [prior] } = await tx.query<EffectRow>(
      `SELECT input_digest, provider_effect_id, state, result, budget_route, reserved_usd_micros::text,
              prepaid_generation::text, payload_work_id, input_basis IS NULL AS legacy, result IS NOT NULL AS has_result,
              ${MAY_SETTLE} AS basis_current FROM effects WHERE ${BY_IDENTITY}`, identity,
    );
    if (prior && prior.prepaid_generation === null) {
      if (prior.input_digest !== digest || !samePrice(prior, budget)) throw new EffectIdentityMismatch('Effect identity already used with different input');
      if (budget && stages && stages !== 'claim' && prior.has_result && prior.basis_current) await reserveFollowups(tx, identity, work!, budget, stages.followups, false);
      if (budget && prior.state === 'started' && prior.has_result) return publishPricedReceipt(tx, identity, prior.provider_effect_id);
      if (prior.state === 'done') {
        if (!prior.basis_current && prior.legacy) throw new LifecycleError(409, '旧发送凭据缺少跨删除水位的输入依据。', 'legacy_effect_basis_missing');
        if (!prior.basis_current) throw new Error('Effect inputs no longer authorized');
        return { kind: 'done', result: json.parse(prior.result) } as const;
      }
      return { kind: 'unknown', providerEffectId: prior.provider_effect_id, ...(budget && prior.state === 'started' ? { inFlight: true as const } : {}) } as const;
    }
    if (stages === 'claim') {
      if (!prior || prior.prepaid_generation !== work!.generation || prior.payload_work_id !== work!.workId || !samePrice(prior, budget)) {
        throw new EffectIdentityMismatch('Effect stage has no matching work reservation');
      }
    } else if (prior) throw new EffectIdentityMismatch('Effect stage must claim its work reservation');
    else if (budget && stages) await reserveFollowups(tx, identity, work!, budget, stages.followups, true);
    else if (budget) await requireBudget(tx, budget, 1);

    const providerEffectId = newUlid();
    const inputMetadata = request.status ? { ...effectInputMetadata(input), status: request.status } : effectInputMetadata(input);
    return tx.withLearnerWrite(async tick => {
      if (stages === 'claim') await tx.query(`DELETE FROM effects WHERE ${BY_IDENTITY} AND prepaid_generation IS NOT NULL`, identity);
      await tx.insert('effects', {
        learner_id: learner, owner_kind: ownerKind, owner_id: ownerId, step_key: stepKey, label,
        input_digest: digest, input: inputMetadata === null ? null : JSON.stringify(inputMetadata),
        provider_effect_id: providerEffectId, state: 'started', started_tick: tick,
        input_basis: basis ? JSON.stringify(basis) : null,
        ...(work && { payload_work_id: work.workId }),
        ...(budget && { reserved_usd_micros: budget.reserveUsdMicros, budget_route: budget.route }),
      });
      return { kind: 'invoke', providerEffectId, tick, deletionWatermark: await deletionWatermark(tx) } as const;
    });
  });
  if (reservation.kind !== 'invoke') return reservation;

  let dispatchError: { value: unknown } | undefined;
  const checkDispatch = async (tx: DbTransaction) => {
    try {
      if (tx.learner !== learner) throw new Error('Effect dispatch learner mismatch');
      await lockLearner(tx, learner);
      await checkEffectAccess(tx, request);
      if (!basis) await assertDeletionWatermark(tx, reservation.deletionWatermark);
      const { rows: [active] } = await tx.query(
        `SELECT 1 FROM effects WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$6
           AND provider_effect_id=$7 AND ${MAY_SETTLE}`,
        [...identity, reservation.tick, reservation.providerEffectId],
      );
      if (!active) throw new LifecycleError(409, '原发送凭据已失效。', 'effect_dispatch_stale');
    } catch (error) {
      dispatchError = { value: error };
      throw error;
    }
  };
  const settleActualAmount = async (tx: DbTransaction, amount: number) => {
    const keys = [learner, reservation.providerEffectId, reservation.tick, amount] as const;
    for (const table of ['effects', 'erased_effect_receipts'] as const) {
      const updated = await tx.query(
        `UPDATE ${table} SET actual_usd_micros=$4
         WHERE learner_id=$1 AND provider_effect_id=$2 AND started_tick=$3 AND reserved_usd_micros IS NOT NULL AND actual_usd_micros IS NULL`,
        keys,
      );
      if (updated.rowCount) return;
    }
  };

  let outcome: EffectResult;
  let encoded: string | null = null;
  let actual: number | null = null;
  let invoked: { value: Json } | undefined;
  try {
    invoked = { value: canonicalizeJson(await invoke(reservation.providerEffectId, checkDispatch)) };
  } catch (error) {
    if (dispatchError && error === dispatchError.value) {
      if (budget) await db.tx({ learner }, tx => tx.withLearnerWrite(() => settleActualAmount(tx, 0))).catch(() => {});
      throw error;
    }
    outcome = { kind: 'unknown', providerEffectId: reservation.providerEffectId };
  }
  if (invoked) {
    const result = invoked.value;
    if (budget) {
      try {
        const reported = budget.actualUsdMicros(result);
        if (reported !== null && Number.isSafeInteger(reported) && reported >= 0) actual = reported;
      } catch {
        actual = null;
      }
    }
    encoded = JSON.stringify(result);
    outcome = { kind: 'done', result };
  }

  if (budget && encoded !== null) {
    const saved = await db.tx({ learner }, tx => tx.withLearnerWrite(async () => {
      if (actual !== null) await settleActualAmount(tx, actual);
      const receipt = await tx.query(
        `UPDATE effects SET result=$6 WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$7 AND result IS NULL AND ${MAY_SETTLE}`,
        [...identity, encoded, reservation.tick],
      );
      return receipt.rowCount === 1;
    }));
    if (!saved) return { kind: 'unknown', providerEffectId: reservation.providerEffectId };
    return db.tx({ learner }, tx => publishPricedReceipt(tx, identity, reservation.providerEffectId));
  }
  return db.tx({ learner }, tx => tx.withLearnerWrite(async tick => {
    if (!budget) {
      await assertUnburned(tx, 'fact', [ownerId]);
      if (!basis) await assertDeletionWatermark(tx, reservation.deletionWatermark);
      await authorize?.(tx);
    } else {
      const current = await tx.query(
        `SELECT 1 FROM effects WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$6 AND ${MAY_SETTLE}`,
        [...identity, reservation.tick],
      );
      if (!current.rowCount) return { kind: 'unknown', providerEffectId: reservation.providerEffectId };
    }
    const updated = await tx.query(
      `UPDATE effects SET state=$6, result=$7, ended_tick=$8, input=input-'status' WHERE ${BY_IDENTITY} AND state='started' AND started_tick=$9`,
      [...identity, outcome.kind, encoded, tick, reservation.tick],
    );
    if (updated.rowCount !== 1) throw new Error('Effect reservation no longer active');
    return outcome;
  }));
}

const localReadQueue = new Map<string, Promise<unknown>>();
function serializeLocalRead<T>(key: string, run: () => Promise<T>): Promise<T> {
  const prev = localReadQueue.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(run);
  const tail = next.then(() => {}, () => {});
  localReadQueue.set(key, tail);
  void tail.finally(() => { if (localReadQueue.get(key) === tail) localReadQueue.delete(key); });
  return next;
}

/** A local read and its replay receipt commit together. A database failure leaves no claim. */
export async function recordLocalRead(
  db: Db, request: EffectRequest, read: (tx: ReadTransaction) => Promise<string>, authorize: (tx: DbTransaction) => Promise<void>,
): Promise<string> {
  const learner = learnerId(request.learner);
  const identity: EffectIdentity = [learner, request.ownerKind, request.ownerId, request.stepKey, request.label];
  const digest = hashJson(request.input);
  const checkSaved = (saved: Pick<EffectRow, 'state' | 'result' | 'input_digest'>) => {
    if (saved.input_digest !== digest || saved.state !== 'done' || typeof saved.result !== 'string') {
      throw new Error('Workspace read receipt does not match the request');
    }
    return saved.result;
  };
  const findSaved = async (tx: ReadTransaction) => (await tx.query<Pick<EffectRow, 'state' | 'result' | 'input_digest'>>(
    `SELECT state, result, input_digest FROM effects WHERE ${BY_IDENTITY}`, identity,
  )).rows[0];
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
  if (request.label.startsWith('local:')) {
    return serializeLocalRead(identity.join('\0'), async () => {
      const staged = await db.snapshot({ learner }, async tx => {
        await checkEffectAccess(tx, request, authorize);
        const saved = await findSaved(tx);
        if (saved) return { cached: true as const, value: checkSaved(saved) };
        return { cached: false as const, clock: await readClock(tx), value: await read(tx) };
      });
      if (staged.cached) return staged.value;
      return commitLocalRead(async tx => (await readClock(tx) === staged.clock ? staged.value : read(tx)));
    });
  }
  return commitLocalRead(read);
}
