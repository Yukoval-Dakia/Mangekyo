import { canonicalJsonString } from '../commands/canonical.ts';
import { followingRevisionFloor, followingWitnessMatches } from '../commands/purpose-witness.ts';
import { readManifestClock } from '../db/learner.ts';
import { snapshotClock, type ReadTransaction } from '../db/types.ts';
import { derivationId, type Tick } from '../declarations/ids.ts';
import type { Outcome, SlotRef } from '../declarations/types.ts';
import { parseManifest, type Manifest, type ManifestInput, type ManifestVerdict } from './manifest.ts';

type Derivation = {
  id: string; slot_type: string; slot_key: string; lifecycle: string;
  invalidated_tick: string | null; effective_tick: string | null; is_shadow: boolean; manifest: unknown;
};
type FactInput = Extract<ManifestInput, { kind: 'fact' }>;
type ReadClock = ReadTransaction[typeof snapshotClock];
export type CurrentValueDerivation<Value> = {
  id: string; slot_type: string; slot_key: string; deriver: string;
  effective_tick: Tick; value: Outcome<Value>; manifest: unknown;
};

const invalid = (reason: string): ManifestVerdict => ({ kind: 'invalid', reason });
const valid = (behind = false): ManifestVerdict => ({ kind: 'valid', freshness: behind ? 'behind' : 'current' });

export async function readCurrentValueDerivations<Value>(
  tx: ReadTransaction, type: string,
  window: number | { limit: number; valuePath: readonly string[]; oneOf: readonly string[] },
  id?: string, key?: string, deriverPrefix?: string,
) {
  // A dimension resolved during gather is only present in the published value.
  // Select the latest current derivation per requested dimension, before LIMIT.
  const { limit, valuePath, oneOf } = typeof window === 'number' ? { limit: window, valuePath: null, oneOf: null } : window;
  const path = valuePath && ['value', ...valuePath];
  return (await tx.query<CurrentValueDerivation<Value>>(
    `SELECT ${path ? 'DISTINCT ON (d.value #>> $7::text[])' : ''}
       d.id, d.slot_type, d.slot_key, d.deriver, d.effective_tick::text, d.value, d.manifest
     FROM slot_state s JOIN derivations d ON (d.learner_id,d.slot_type,d.slot_key,d.id)=(s.learner_id,s.slot_type,s.slot_key,s.current_id)
     WHERE s.learner_id=$1 AND s.slot_type=$2 AND ($3::text IS NULL OR d.id=$3)
       AND ($5::text IS NULL OR d.slot_key=$5) AND ($6::text IS NULL OR starts_with(d.deriver,$6))
       AND ($7::text[] IS NULL OR (d.value #>> $7::text[]) = ANY($8::text[]))
       AND d.lifecycle='effective' AND d.selection_ended_tick IS NULL AND d.invalidated_tick IS NULL
       AND NOT d.is_shadow AND d.effective_tick >= d.gather_tick AND d.value->>'kind'='value'
     ORDER BY ${path ? 'd.value #>> $7::text[],' : ''} d.effective_tick DESC, d.id LIMIT $4`,
    [tx.learner, type, id ?? null, limit, key ?? null, deriverPrefix ?? null, path, oneOf],
  )).rows;
}

/** Caller supplies one snapshot or holds the learner write lock for the whole check. */
export const revalidateManifest = (
  tx: ReadTransaction, manifest: Manifest, purpose = manifest.purpose, visiting: ReadonlySet<string> = new Set(),
): Promise<ManifestVerdict> => checkManifest(tx, manifest, purpose, visiting);

export const revalidateSnapshotManifest = (tx: ReadTransaction, manifest: Manifest, purpose = manifest.purpose) =>
  checkManifest(tx, manifest, purpose, new Set(), tx[snapshotClock]);

async function checkManifest(
  tx: ReadTransaction, manifest: Manifest, purpose: string, visiting: ReadonlySet<string>, readClock?: ReadClock,
): Promise<ManifestVerdict> {
  if (manifest.learner !== tx.learner) return invalid('Manifest learner does not match transaction');
  const clock = await (readClock?.() ?? readManifestClock(tx));
  if (clock === undefined || BigInt(manifest.gatherTick) > BigInt(clock)) return invalid('Gather tick is ahead of the learner clock');
  let behind = false;
  // A follow-up turn adds slot witnesses to a long list of facts. Batch adjacent facts
  // without moving any check across a slot or range, preserving the first failure.
  for (let i = 0; i < manifest.inputs.length;) {
    const input = manifest.inputs[i++]!;
    if (input.kind === 'fact') {
      const facts: FactInput[] = [input];
      while (i < manifest.inputs.length) {
        const next = manifest.inputs[i]!;
        if (next.kind !== 'fact') break;
        facts.push(next);
        i++;
      }
      const verdict = await checkFactManifest(tx, facts, manifest.gatherTick, purpose);
      if (verdict.kind === 'invalid') return verdict;
      continue;
    }
    const verdict = await checkInput(tx, input, manifest.gatherTick, purpose, visiting, readClock);
    if (verdict.kind === 'invalid') return verdict;
    behind ||= verdict.freshness === 'behind';
  }
  return valid(behind);
}

/** Enumerate the fact witnesses of a manifest already revalidated by the caller. */
export async function manifestFactInputs(
  tx: ReadTransaction, inputs: Manifest['inputs'], visitSlot?: (slotType: string, slotKey: string) => void,
) {
  return (await collectManifestWitnesses(tx, inputs, visitSlot)).facts;
}

export async function collectManifestWitnesses(
  tx: ReadTransaction, inputs: Manifest['inputs'], visitSlot?: (slotType: string, slotKey: string) => void,
) {
  const facts: FactInput[] = [];
  const seen = new Set<string>();
  let hasUnwitnessedLeaf = false;
  let pending = inputs;
  while (pending.length) {
    const slots = new Set<string>();
    for (const input of pending) {
      if (input.kind === 'fact') facts.push(input);
      else for (const member of input.kind === 'slot' ? [input] : input.members) {
        visitSlot?.(input.slotType, member.slotKey);
        slots.add(member.derivationId);
      }
    }
    const ids = [...slots].filter(id => !seen.has(id));
    if (!ids.length) break;
    ids.forEach(id => seen.add(id));
    const { rows } = await tx.query<{ manifest: unknown }>('SELECT manifest FROM derivations WHERE learner_id=$1 AND id=ANY($2::text[])', [tx.learner, ids]);
    pending = rows.flatMap(row => {
      const nested = parseManifest(row.manifest).inputs;
      // Flattening must not let a sibling fact authorize a derivation with no source.
      if (nested.every(input => input.kind === 'range' && !input.members.length)) hasUnwitnessedLeaf = true;
      return nested;
    });
  }
  return { facts, hasUnwitnessedLeaf };
}

async function checkDerivation(
  tx: ReadTransaction, id: string, slotType: string, slotKey: string, at: Tick, purpose: string, visiting: ReadonlySet<string>,
  readClock: ReadClock,
): Promise<Derivation | null> {
  if (visiting.has(id)) throw new Error('Cyclic input manifest');
  const { rows: [row] } = await tx.query<Derivation>(
    `SELECT id, slot_type, slot_key, lifecycle, invalidated_tick::text, effective_tick::text, is_shadow, manifest
     FROM derivations WHERE learner_id=$1 AND id=$2`, [tx.learner, id],
  );
  if (!row || row.slot_type !== slotType || row.slot_key !== slotKey || row.is_shadow || row.invalidated_tick !== null ||
      row.effective_tick === null || !['effective', 'superseded'].includes(row.lifecycle) || BigInt(row.effective_tick) > BigInt(at)) {
    return null;
  }
  const manifest = parseManifest(row.manifest);
  if (BigInt(manifest.gatherTick) > BigInt(row.effective_tick)) return null;
  const nested = await checkManifest(tx, manifest, purpose, new Set(visiting).add(id), readClock);
  return nested.kind === 'valid' ? row : null;
}

async function checkFactManifest(tx: ReadTransaction, inputs: readonly FactInput[], at: Tick, purpose: string) {
  const matches = followingWitnessMatches('f', followingRevisionFloor('f', '$3::text'), 'q.rev', 'q.epoch');
  const { rows: [row] } = await tx.query<{ count: number }>(
    `SELECT COUNT(*)::integer AS count FROM jsonb_to_recordset($2::jsonb) AS q(id text, rev integer, mode text, epoch text)
     JOIN facts f ON f.learner_id=$1 AND f.id=q.id
     JOIN fact_revs r ON (r.learner_id,r.fact_id,r.rev)=(f.learner_id,f.id,q.rev)
     WHERE r.kind='value' AND f.retracted_rev IS NULL AND r.tick <= $4::bigint
       AND ($3=ANY(f.purpose) OR 'all'=ANY(f.purpose)) AND ($3=ANY(r.purpose) OR 'all'=ANY(r.purpose))
       AND CASE WHEN q.mode='following' THEN ${matches} ELSE f.access_epoch::text=q.epoch END`,
    [tx.learner, JSON.stringify(inputs.map(({ id, rev, mode, accessEpoch }) => ({ id, rev, mode, epoch: accessEpoch }))), purpose, at],
  );
  return row?.count === inputs.length ? valid() : invalid('Fact input changed or is denied');
}

async function checkInput(
  tx: ReadTransaction, input: Exclude<ManifestInput, FactInput>, at: Tick, purpose: string,
  visiting: ReadonlySet<string>, readClock: ReadClock,
): Promise<ManifestVerdict> {
  if (input.kind === 'slot') {
    const row = await checkDerivation(tx, input.derivationId, input.slotType, input.slotKey, at, purpose, visiting, readClock);
    if (!row) return invalid('Derivation input is invalid or denied');
    const { rows: [state] } = await tx.query<{ current_id: string | null }>(
      'SELECT current_id FROM slot_state WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3', [tx.learner, input.slotType, input.slotKey],
    );
    if (input.mode === 'following' && state?.current_id !== input.derivationId) return invalid('Following slot input changed');
    return valid(input.mode === 'asof' && row.lifecycle === 'superseded');
  }
  const encodedScope = canonicalJsonString(input.scope);
  const catalog = await tx.query<{ slot_key: string; current_id: string | null; changed_tick: string }>(
    `SELECT slot_key, current_id, changed_tick::text FROM slot_state
     WHERE learner_id=$1 AND slot_type=$2 AND evidence_eligible AND scope_keys @> $3::jsonb`,
    [tx.learner, input.slotType, encodedScope],
  );
  const current = new Map(catalog.rows.map(row => [row.slot_key, row.current_id]));
  const recorded = new Set(input.members.map(member => member.slotKey));
  if (catalog.rows.some(row => !recorded.has(row.slot_key) && BigInt(row.changed_tick) <= BigInt(input.watermark))) {
    return invalid('Range omitted a member already eligible at gather');
  }
  const { rows: [history] } = await tx.query<{ changed: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM derivations WHERE learner_id=$1 AND slot_type=$2 AND NOT is_shadow
       AND effective_tick > $3::bigint AND scope_keys @> $4::jsonb) AS changed`,
    [tx.learner, input.slotType, input.watermark, encodedScope],
  );
  let behind = history?.changed === true || catalog.rows.length !== input.members.length;
  for (const member of input.members) {
    const row = await checkDerivation(tx, member.derivationId, input.slotType, member.slotKey, at, purpose, visiting, readClock);
    if (!row || BigInt(row.effective_tick!) > BigInt(input.watermark) || !current.has(member.slotKey)) {
      return invalid('Recorded range member is invalid, denied or moved outside the scope');
    }
    behind ||= current.get(member.slotKey) !== member.derivationId || row.lifecycle === 'superseded';
  }
  return valid(behind);
}

async function effectiveSlotRow<Value>(tx: ReadTransaction, slot: SlotRef, deriver: string, pinnedId?: string, rejectSlotError = false) {
  if (slot.learner !== tx.learner) return undefined;
  return (await tx.query<{ id: string; value: Outcome<Value>; manifest: unknown; gather_tick: string }>(
    `SELECT d.id,d.value,d.manifest,d.gather_tick::text FROM slot_state s JOIN derivations d USING (learner_id,slot_type,slot_key)
     WHERE s.learner_id=$1 AND s.slot_type=$2 AND s.slot_key=$3 AND d.deriver=$4
       AND (NOT $6 OR s.last_error IS NULL) AND d.effective_tick>=d.gather_tick AND NOT d.is_shadow AND d.invalidated_tick IS NULL
       AND (($5::text IS NULL AND d.id=s.current_id AND d.lifecycle='effective' AND d.freshness='current' AND d.selection_ended_tick IS NULL)
         OR ($5 IS NOT NULL AND d.id=$5 AND d.lifecycle IN ('effective','superseded')))`,
    [slot.learner, slot.type, slot.key, deriver, pinnedId ?? null, rejectSlotError],
  )).rows[0];
}

/** Read the settled outcome of exactly this current, error-free slot and purpose. */
export async function readCurrentSlotOutcome<Value>(tx: ReadTransaction, slot: SlotRef, deriver: string, use: string) {
  const row = await effectiveSlotRow<Value>(tx, slot, deriver, undefined, true);
  if (!row) return undefined;
  const manifest = parseManifest(row.manifest);
  if (manifest.purpose !== use || manifest.gatherTick !== row.gather_tick || (await revalidateManifest(tx, manifest)).kind !== 'valid') return undefined;
  return { id: derivationId(row.id), slot, outcome: row.value };
}

export async function readEffectiveSlotVersion<Value>(tx: ReadTransaction, slot: SlotRef, deriver: string, use: string, pinnedId?: string) {
  const row = await effectiveSlotRow<Value>(tx, slot, deriver, pinnedId);
  if (!row || row.value?.kind !== 'value') return undefined;
  const manifest = parseManifest(row.manifest);
  if (manifest.gatherTick !== row.gather_tick) return undefined;
  for (const requested of new Set([manifest.purpose, use])) {
    const verdict = await revalidateManifest(tx, manifest, requested);
    if (verdict.kind !== 'valid' || (!pinnedId && verdict.freshness !== 'current')) return undefined;
  }
  return { manifest, deriver, snapshot: { id: derivationId(row.id), slot, outcome: row.value } };
}
