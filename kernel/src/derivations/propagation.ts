import { canonicalJsonString } from '../commands/canonical.ts';
import type { CommandHooks, FactChange } from '../commands/contracts.ts';
import { queryOne, queryRows } from '../db/insert.ts';
import type { DbTransaction, ReadTransaction } from '../db/types.ts';
import type { SlotDefinition, Trigger } from '../declarations/define.ts';
import type { DerivationId, FactId, Revision, Tick } from '../declarations/ids.ts';
import type { JsonObject, SlotRef } from '../declarations/types.ts';
import { cancelPendingWork, requestWork, type WorkRequest } from '../work/demand.ts';
import { wakeWaitingWork, wakeWaitingWorkBatch } from '../work/wait.ts';
import type { CandidateHooks, SlotChange } from './candidate.ts';
import {
  findDerivationInvalidatedBatch, findFactDependentsBatch, findManifestDependents,
  type ManifestChange, type ManifestDependent,
} from './manifest-dependents.ts';

export type FindDirectDependents = (tx: ReadTransaction, change: ManifestChange) => Promise<readonly ManifestDependent[]>;
type TriggerEvent =
  | { readonly kind: 'fact'; readonly change: FactChange }
  | { readonly kind: 'slot'; readonly slot: SlotRef; readonly currentId: DerivationId | null }
  | { readonly kind: 'always' };
type SlotTarget = { readonly key: string; readonly scopeKeys: JsonObject; readonly evidenceEligible: boolean };
export type SlotPropagationPolicy = {
  readonly slot: Pick<SlotDefinition, 'type' | 'policy' | 'triggers'>;
  readonly deriver: string;
  readonly targets: (tx: ReadTransaction, event: TriggerEvent) => readonly SlotTarget[] | Promise<readonly SlotTarget[]>;
};
type SlotAddress = Pick<WorkRequest, 'slotType' | 'slotKey'>;
type AffectedSlot = SlotAddress & { readonly needed: boolean };
type CatalogEntry = SlotAddress & { readonly scopeKeys: string; readonly evidenceEligible: boolean };

const liveDerivation = `NOT d.is_shadow AND d.invalidated_tick IS NULL
  AND (d.lifecycle='candidate' OR (d.lifecycle IN ('effective','superseded') AND d.effective_tick IS NOT NULL))`;
const activeCandidate = `d.lifecycle='candidate' AND EXISTS (
  SELECT 1 FROM work w WHERE w.learner_id=d.learner_id AND w.slot_type=d.slot_type AND w.slot_key=d.slot_key
    AND w.state='ready' AND w.gather->>'id'=d.id)`;
const address = 'd.slot_type AS "slotType", d.slot_key AS "slotKey"';
const slotIdentity = (type: string, key: string) => JSON.stringify([type, key]);
const clearSlotCurrent = (tx: DbTransaction, slot: SlotAddress, id: DerivationId, tick: Tick, error: string) =>
  tx.query(
    `UPDATE slot_state SET current_id=NULL, changed_tick=$5, last_error=$6
     WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3 AND current_id=$4`,
    [tx.learner, slot.slotType, slot.slotKey, id, tick, error],
  );
export async function invalidateDerivationTree(
  tx: DbTransaction, tick: Tick, initial: readonly DerivationId[], reason: string,
): Promise<void> {
  const error = JSON.stringify({ reason }), seen = new Set<string>(), queue = [...initial];
  while (queue.length) {
    const currentId = queue.shift()!;
    if (seen.has(currentId)) continue;
    seen.add(currentId);
    const stale = await queryOne<SlotAddress>(
      tx,
      `UPDATE derivations d SET lifecycle='stale', invalidated_tick=$3, error=$4
       WHERE d.learner_id=$1 AND d.id=$2 AND ${liveDerivation} RETURNING ${address}`,
      [tx.learner, currentId, tick, error],
    );
    if (!stale) continue;
    await clearSlotCurrent(tx, stale, currentId, tick, error);
    for (const dep of await findManifestDependents(tx, { kind: 'derivation-invalidated', derivationId: currentId })) {
      queue.push(dep.derivationId);
    }
  }
}
export async function invalidateFactViewDependents(
  tx: DbTransaction, tick: Tick, fact: { id: FactId; rev: Revision }, preserveSlots: readonly string[], prior?: DerivationId,
) {
  const rows = await queryRows<{ id: DerivationId }>(
    tx,
    `SELECT d.id FROM derivations d WHERE d.learner_id=$1 AND (d.manifest->'inputs') @> $2::jsonb
       AND d.slot_type<>ALL($3::text[]) AND d.lifecycle<>'superseded' AND ${liveDerivation}`,
    [tx.learner, JSON.stringify([{ kind: 'fact', ...fact }]), preserveSlots],
  );
  const dependents = prior ? await findManifestDependents(tx, { kind: 'derivation-invalidated', derivationId: prior }) : [];
  await invalidateDerivationTree(tx, tick, [...rows.map(r => r.id), ...dependents.map(r => r.derivationId)], 'fact-view-changed');
  const work = await queryRows<{ id: string; slotType: string; slotKey: string }>(
    tx,
    `SELECT id, slot_type AS "slotType", slot_key AS "slotKey" FROM work
     WHERE learner_id=$1 AND gather_manifest @> $2::jsonb AND slot_type<>ALL($3::text[]) AND state IN ('ready','waiting')`,
    [tx.learner, JSON.stringify({ inputs: [{ kind: 'fact', ...fact }] }), preserveSlots],
  );
  await cancelPendingWork(tx, tick, work, 'fact-view-changed');
}
async function markStale(tx: DbTransaction, tick: Tick, dependent: Extract<ManifestDependent, { effect: 'stale' }>) {
  const error = JSON.stringify({ reason: dependent.reason });
  const stale = await queryOne<AffectedSlot>(
    tx,
    `WITH invalidated AS (SELECT d.id, (${activeCandidate}) AS needed FROM derivations d
       WHERE d.learner_id=$1 AND d.id=$2 AND ${liveDerivation})
     UPDATE derivations d SET lifecycle='stale', invalidated_tick=$3, error=$4 FROM invalidated
     WHERE d.learner_id=$1 AND d.id=invalidated.id RETURNING ${address}, invalidated.needed`,
    [tx.learner, dependent.derivationId, tick, error],
  );
  if (!stale) return null;
  const cleared = await clearSlotCurrent(tx, stale, dependent.derivationId, tick, error);
  return { ...stale, clearedCurrent: cleared.rowCount === 1 };
}
const markBehind = (tx: DbTransaction, id: DerivationId) => queryOne<AffectedSlot>(
  tx,
  `UPDATE derivations d SET freshness='behind' WHERE d.learner_id=$1 AND d.id=$2 AND ${liveDerivation} AND d.freshness='current'
   RETURNING ${address}, ((${activeCandidate}) OR EXISTS (
     SELECT 1 FROM slot_state s WHERE (s.learner_id,s.slot_type,s.slot_key,s.current_id)=(d.learner_id,d.slot_type,d.slot_key,d.id)
   )) AS needed`,
  [tx.learner, id],
);
const preservesSealedWork = async (tx: ReadTransaction, { slotType, slotKey }: SlotAddress) => Boolean(await queryOne(
  tx,
  `SELECT 1 FROM derivations d WHERE d.learner_id=$1 AND d.slot_type=$2 AND d.slot_key=$3
     AND d.freshness='behind' AND ${liveDerivation} AND ${activeCandidate}`,
  [tx.learner, slotType, slotKey],
));
const matchesTrigger = (trigger: Trigger, event: TriggerEvent) =>
  trigger.kind === 'fact' ? event.kind === 'fact' && trigger.factType === event.change.factType
    : trigger.kind === 'slot' ? event.kind === 'slot' && trigger.slotType === event.slot.type : event.kind === 'always';
async function writeCatalog(tx: DbTransaction, tick: Tick, entry: CatalogEntry, published: SlotChange | undefined) {
  const key = [tx.learner, entry.slotType, entry.slotKey];
  const existing = await queryOne<{ current_id: string | null; same_scope: boolean; evidence_eligible: boolean }>(
    tx,
    `SELECT current_id, scope_keys=$4::jsonb AS same_scope, evidence_eligible
     FROM slot_state WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3`,
    [...key, entry.scopeKeys],
  );
  if (!existing) {
    await tx.insert('slot_state', {
      learner_id: tx.learner, slot_type: entry.slotType, slot_key: entry.slotKey,
      scope_keys: entry.scopeKeys, evidence_eligible: entry.evidenceEligible, changed_tick: tick,
    });
    return true;
  }
  if (existing.same_scope && existing.evidence_eligible === entry.evidenceEligible) return false;
  const promoting = published?.kind === 'effective' && published.id === existing.current_id
    && existing.same_scope && entry.evidenceEligible;
  if (existing.current_id !== null && !promoting) {
    throw new Error(`Slot catalog changed with a live value: ${entry.slotType}/${entry.slotKey}`);
  }
  await tx.query(
    'UPDATE slot_state SET scope_keys=$4, evidence_eligible=$5, changed_tick=$6 WHERE learner_id=$1 AND slot_type=$2 AND slot_key=$3',
    [...key, entry.scopeKeys, entry.evidenceEligible, tick],
  );
  return true;
}
async function applyFastFacts(tx: DbTransaction, tick: Tick, facts: readonly FactChange[]) {
  const invalidated = new Set<DerivationId>();
  const cleared = new Map<string, SlotRef>();
  const process = async (dependents: readonly ManifestDependent[]) => {
    const groups = new Map<string, DerivationId[]>();
    for (const dependent of dependents) {
      if (dependent.effect !== 'stale' || invalidated.has(dependent.derivationId)) continue;
      const list = groups.get(dependent.reason) ?? [];
      list.push(dependent.derivationId);
      groups.set(dependent.reason, list);
    }
    const next: DerivationId[] = [];
    for (const [reason, ids] of groups) {
      const error = JSON.stringify({ reason });
      const updated = await tx.query<{ id: DerivationId; slotType: string; slotKey: string }>(
        `UPDATE derivations d SET lifecycle='stale', invalidated_tick=$3, error=$4
         WHERE d.learner_id=$1 AND d.id=ANY($2::text[]) AND ${liveDerivation}
         RETURNING d.id, d.slot_type AS "slotType", d.slot_key AS "slotKey"`,
        [tx.learner, ids, tick, error],
      );
      const fresh = updated.rows.filter(row => !invalidated.has(row.id));
      for (const row of fresh) {
        invalidated.add(row.id);
        next.push(row.id);
      }
      if (!fresh.length) continue;
      const clearedRows = await tx.query<{ slotType: string; slotKey: string }>(
        `UPDATE slot_state SET current_id=NULL, changed_tick=$3, last_error=$4
         WHERE learner_id=$1 AND current_id=ANY($2::text[])
         RETURNING slot_type AS "slotType", slot_key AS "slotKey"`,
        [tx.learner, fresh.map(row => row.id), tick, error],
      );
      for (const row of clearedRows.rows) {
        cleared.set(JSON.stringify([row.slotType, row.slotKey]), {
          learner: tx.learner, type: row.slotType, key: row.slotKey,
        });
      }
    }
    return next;
  };
  const frontier: DerivationId[] = [];
  const unscoped = facts.filter(fact => fact.scopedPurpose === undefined).map(fact => fact.ref.id);
  frontier.push(...await process(await findFactDependentsBatch(tx, unscoped)));
  for (const fact of facts.filter(entry => entry.scopedPurpose !== undefined)) {
    frontier.push(...await process(await findManifestDependents(tx, {
      kind: 'fact-changed', factId: fact.ref.id, ...(fact.scopedPurpose === undefined ? {} : { scopedPurpose: fact.scopedPurpose }),
    })));
  }
  while (frontier.length) {
    const batch = frontier.splice(0, 128);
    frontier.push(...await process(await findDerivationInvalidatedBatch(tx, batch)));
  }
  if (cleared.size) await wakeWaitingWorkBatch(tx, tick, [...cleared.values()]);
}

export function createPropagationHooks(
  policies: readonly SlotPropagationPolicy[],
  findDependents: FindDirectDependents = findManifestDependents,
): CommandHooks & Pick<CandidateHooks, 'onSlotChanged'> & { readonly onAlways: (tx: DbTransaction, tick: Tick) => Promise<void> } {
  const byType = new Map(policies.map(policy => [policy.slot.type, policy]));
  if (byType.size !== policies.length) throw new Error('Duplicate slot propagation policy');
  async function apply(tx: DbTransaction, tick: Tick, facts: readonly FactChange[], change?: SlotChange, always = false) {
    if ((change && change.slot.learner !== tx.learner) || facts.some(fact => fact.ref.learner !== tx.learner)) {
      throw new Error('Propagation input learner does not match transaction');
    }
    const changedFacts = facts.filter(fact => fact.kind !== 'create');
    if (!byType.size && !change && !always && findDependents === findManifestDependents) {
      if (changedFacts.length) await applyFastFacts(tx, tick, changedFacts);
      return;
    }
    const frontier: ManifestChange[] = facts.filter(fact => fact.kind !== 'create').map(fact => ({
      kind: 'fact-changed', factId: fact.ref.id, ...(fact.scopedPurpose === undefined ? {} : { scopedPurpose: fact.scopedPurpose }),
    }));
    const events: TriggerEvent[] = facts.map(fact => ({ kind: 'fact', change: fact }));
    if (always) events.push({ kind: 'always' });
    if (change?.kind === 'effective' && change.previousCurrent) {
      frontier.push({ kind: 'slot-replaced', previousDerivationId: change.previousCurrent });
    } else if (change?.kind === 'rejected' || change?.kind === 'invalidated') {
      frontier.push({ kind: 'derivation-invalidated', derivationId: change.id });
    }
    const behind = new Set<DerivationId>(), invalidated = new Set<DerivationId>();
    const wake = new Map<string, SlotRef>(), demands = new Map<string, WorkRequest>(), catalog = new Map<string, CatalogEntry>();
    const demandEager = (slotType: string, slotKey: string) => {
      const policy = byType.get(slotType);
      if (policy?.slot.policy === 'eager') demands.set(slotIdentity(slotType, slotKey), { slotType, slotKey, deriver: policy.deriver });
    };
    for (const source of frontier) {
      for (const dependent of await findDependents(tx, source)) {
        if (dependent.effect === 'behind') {
          behind.add(dependent.derivationId);
          continue;
        }
        if (invalidated.has(dependent.derivationId)) continue;
        const stale = await markStale(tx, tick, dependent);
        if (!stale) continue;
        invalidated.add(dependent.derivationId);
        frontier.push({ kind: 'derivation-invalidated', derivationId: dependent.derivationId });
        if (stale.needed || stale.clearedCurrent) demandEager(stale.slotType, stale.slotKey);
        if (stale.clearedCurrent) {
          const slot = { learner: tx.learner, type: stale.slotType, key: stale.slotKey };
          wake.set(slotIdentity(stale.slotType, stale.slotKey), slot);
          events.push({ kind: 'slot', slot, currentId: null });
        }
      }
    }
    if (change) wake.set(slotIdentity(change.slot.type, change.slot.key), change.slot);
    const published = change?.kind === 'effective' && !invalidated.has(change.id) ? change : undefined;
    if (published) events.push({ kind: 'slot', slot: published.slot, currentId: published.id });
    if (change && change.kind !== 'invalidated' && change.freshness === 'behind') demandEager(change.slot.type, change.slot.key);
    for (const event of events) {
      for (const policy of byType.values()) {
        if (!policy.slot.triggers.some(trigger => matchesTrigger(trigger, event))) continue;
        for (const target of await policy.targets(tx, event)) {
          const slotType = policy.slot.type, identity = slotIdentity(slotType, target.key);
          const scopeKeys = canonicalJsonString(target.scopeKeys);
          const previous = catalog.get(identity);
          if (previous && (previous.scopeKeys !== scopeKeys || previous.evidenceEligible !== target.evidenceEligible)) {
            throw new Error(`Conflicting slot catalog projections: ${slotType}/${target.key}`);
          }
          catalog.set(identity, { slotType, slotKey: target.key, scopeKeys, evidenceEligible: target.evidenceEligible });
          if (!(published?.slot.type === slotType && published.slot.key === target.key)) demandEager(slotType, target.key);
        }
      }
    }
    for (const [identity, entry] of catalog) {
      if (await writeCatalog(tx, tick, entry, published)) {
        wake.set(identity, { learner: tx.learner, type: entry.slotType, key: entry.slotKey });
      }
    }
    if (published) {
      for (const dependent of await findDependents(tx, { kind: 'derivation-published', derivationId: published.id })) {
        if (dependent.effect !== 'behind') throw new Error('A publication can only add range evidence');
        behind.add(dependent.derivationId);
      }
    }
    for (const id of behind) {
      const result = await markBehind(tx, id);
      if (result?.needed) demandEager(result.slotType, result.slotKey);
    }
    for (const work of demands.values()) if (!await preservesSealedWork(tx, work)) await requestWork(tx, tick, work);
    for (const slot of wake.values()) await wakeWaitingWork(tx, tick, slot);
  }
  return {
    onFactsChanged: (tx, tick, changes) => apply(tx, tick, changes),
    onSlotChanged: (tx, tick, change) => apply(tx, tick, [], change),
    onAlways: (tx, tick) => apply(tx, tick, [], undefined, true),
  };
}
