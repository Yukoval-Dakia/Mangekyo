import { queryRows } from '../db/insert.ts';
import { readManifestClock } from '../db/learner.ts';
import { snapshotClock, type ReadTransaction } from '../db/types.ts';
import { parseManifest, type Manifest, type ManifestInput, type ManifestVerdict } from './manifest.ts';

type FactRow = {
  id: string; current_rev: number; access_epoch: string; purpose: string[]; retracted_rev: number | null;
};
type RevisionRow = {
  fact_id: string; rev: number; kind: string; purpose: string[]; tick: string; command_id: string;
};
type CommandRow = {
  id: string; state: string;
  receipt: { scopedPurposeChanges?: readonly { id?: string; rev?: number; purpose?: string }[] } | null;
};
type SlotRow = {
  slot_type: string; slot_key: string; current_id: string | null; changed_tick: string;
  evidence_eligible: boolean; scope_keys: unknown;
};
type DerivationRow = {
  id: string; slot_type: string; slot_key: string; lifecycle: string; invalidated_tick: string | null;
  effective_tick: string | null; is_shadow: boolean; manifest: unknown; scope_keys: unknown;
};

export type BatchManifestRequest = Readonly<{ manifest: Manifest; purpose?: string }>;

const contains = (container: unknown, wanted: unknown): boolean => {
  if (Array.isArray(wanted)) {
    return Array.isArray(container) && wanted.every(item => container.some(candidate => contains(candidate, item)));
  }
  if (wanted !== null && typeof wanted === 'object') {
    if (container === null || typeof container !== 'object' || Array.isArray(container)) return false;
    const record = container as Record<string, unknown>;
    return Object.entries(wanted as Record<string, unknown>).every(([key, value]) =>
      Object.hasOwn(record, key) && contains(record[key], value));
  }
  if (Array.isArray(container)) return container.some(candidate => contains(candidate, wanted));
  return container === wanted;
};

export async function revalidateManifestBatch(
  tx: ReadTransaction, requests: readonly BatchManifestRequest[],
): Promise<readonly ManifestVerdict[]> {
  if (!requests.length) return [];
  const invalid = (reason: string): ManifestVerdict => ({ kind: 'invalid', reason });
  const valid = (behind = false): ManifestVerdict => ({ kind: 'valid', freshness: behind ? 'behind' : 'current' });
  const clock = await (tx[snapshotClock]?.() ?? readManifestClock(tx));
  const finalManifests = requests.map(request => request.manifest);
  const derivationCache = new Map<string, DerivationRow>();
  const factIds = new Set<string>(), derivationIds = new Set<string>(), slotTypes = new Set<string>();
  const rangeSlotTypes = new Set<string>();
  const scanInputs = (inputs: readonly ManifestInput[]) => {
    for (const input of inputs) {
      if (input.kind === 'fact') factIds.add(input.id);
      else if (input.kind === 'slot') { derivationIds.add(input.derivationId); slotTypes.add(input.slotType); }
      else {
        slotTypes.add(input.slotType);
        rangeSlotTypes.add(input.slotType);
        for (const member of input.members) derivationIds.add(member.derivationId);
      }
    }
  };
  for (const manifest of finalManifests) scanInputs(manifest.inputs);
  for (let loaded = false; !loaded;) {
    loaded = true;
    const pendingDerivations = [...derivationIds].filter(id => !derivationCache.has(id));
    if (pendingDerivations.length) {
      const rows = await queryRows<DerivationRow>(tx,
        `SELECT id, slot_type, slot_key, lifecycle, invalidated_tick::text, effective_tick::text, is_shadow, manifest, scope_keys
         FROM derivations WHERE learner_id=$1 AND id=ANY($2::text[])`, [tx.learner, pendingDerivations]);
      for (const row of rows) {
        derivationCache.set(row.id, row);
        if (row.is_shadow || row.invalidated_tick !== null || row.effective_tick === null ||
            !['effective', 'superseded'].includes(row.lifecycle)) continue;
        let parsed: Manifest;
        try { parsed = parseManifest(row.manifest); } catch { continue; }
        const before = derivationIds.size + factIds.size;
        scanInputs(parsed.inputs);
        if (derivationIds.size + factIds.size !== before) loaded = false;
      }
    }
  }
  const factRows = factIds.size ? await queryRows<FactRow>(tx,
    `SELECT id, current_rev, access_epoch::text, purpose, retracted_rev FROM facts WHERE learner_id=$1 AND id=ANY($2::text[])`,
    [tx.learner, [...factIds]]) : [];
  const facts = new Map(factRows.map(row => [row.id, row]));
  const revisions = new Map<string, RevisionRow>();
  const commands = new Map<string, CommandRow>();
  if (factIds.size) {
    for (const row of await queryRows<RevisionRow>(tx,
      `SELECT fact_id, rev, kind, purpose, tick::text, command_id FROM fact_revs
       WHERE learner_id=$1 AND fact_id=ANY($2::text[])`, [tx.learner, [...factIds]])) {
      revisions.set(`${row.fact_id}:${row.rev}`, row);
    }
    if (revisions.size) {
      for (const row of await queryRows<CommandRow>(tx,
        `SELECT id, state, receipt FROM commands WHERE learner_id=$1 AND id=ANY($2::text[])`,
        [tx.learner, [...new Set([...revisions.values()].map(row => row.command_id))]])) commands.set(row.id, row);
    }
  }
  const slots = new Map<string, SlotRow>();
  if (slotTypes.size) {
    for (const row of await queryRows<SlotRow>(tx,
      `SELECT slot_type, slot_key, current_id, changed_tick::text, evidence_eligible, scope_keys FROM slot_state
       WHERE learner_id=$1 AND slot_type=ANY($2::text[])`, [tx.learner, [...slotTypes]])) {
      slots.set(`${row.slot_type}\0${row.slot_key}`, row);
    }
  }
  const slotHistory = new Map<string, { effective_tick: string; scope_keys: unknown }[]>();
  if (rangeSlotTypes.size) {
    for (const row of await queryRows<{ slot_type: string; effective_tick: string; scope_keys: unknown }>(tx,
      `SELECT slot_type, effective_tick::text, scope_keys
       FROM derivations WHERE learner_id=$1 AND slot_type=ANY($2::text[]) AND NOT is_shadow
         AND effective_tick IS NOT NULL`, [tx.learner, [...rangeSlotTypes]])) {
      const bucket = slotHistory.get(row.slot_type) ?? [];
      bucket.push(row);
      slotHistory.set(row.slot_type, bucket);
    }
  }
  const allow = (purposes: readonly string[], purpose: string) => purposes.includes('all') || purposes.includes(purpose);
  const floor = (fact: FactRow, purpose: string) => {
    if (fact.current_rev === 1) return 1;
    let rev = fact.current_rev;
    while (rev > 1) {
      const revision = revisions.get(`${fact.id}:${rev}`);
      const command = revision && commands.get(revision.command_id);
      const scoped = command?.state === 'done' && command.receipt?.scopedPurposeChanges?.some(change =>
        change && change.id === fact.id && change.rev === rev &&
        typeof change.purpose === 'string' && change.purpose !== purpose);
      if (!scoped) break;
      rev--;
    }
    return rev;
  };
  const witnessMatches = (fact: FactRow, rev: number, epoch: string, mode: 'following' | 'pinned', purpose: string) => {
    if (mode === 'following') {
      if (rev === fact.current_rev) return fact.access_epoch === epoch;
      if (rev < fact.current_rev &&
          (BigInt(fact.access_epoch) - BigInt(fact.current_rev - rev)).toString() === epoch) {
        return rev >= floor(fact, purpose);
      }
      return false;
    }
    return fact.access_epoch === epoch;
  };
  const checkFact = (input: Extract<ManifestInput, { kind: 'fact' }>, at: string, purpose: string) => {
    const fact = facts.get(input.id), revision = revisions.get(`${input.id}:${input.rev}`);
    if (!fact || !revision || fact.retracted_rev !== null || revision.kind !== 'value' ||
        BigInt(revision.tick) > BigInt(at) || !allow(fact.purpose, purpose) || !allow(revision.purpose, purpose)) return false;
    return witnessMatches(fact, input.rev, input.accessEpoch, input.mode, purpose);
  };
  const checkDerivation = (
    rowId: string, slotType: string, slotKey: string, at: string, purpose: string,
    visiting: ReadonlySet<string>, purposeCache: Map<string, ManifestVerdict>,
  ): DerivationRow | null => {
    if (visiting.has(rowId)) throw new Error('Cyclic input manifest');
    const row = derivationCache.get(rowId);
    if (!row || row.slot_type !== slotType || row.slot_key !== slotKey || row.is_shadow || row.invalidated_tick !== null ||
        row.effective_tick === null || !['effective', 'superseded'].includes(row.lifecycle) ||
        BigInt(row.effective_tick) > BigInt(at)) return null;
    let manifest: Manifest;
    try { manifest = parseManifest(row.manifest); } catch { return null; }
    if (BigInt(manifest.gatherTick) > BigInt(row.effective_tick)) return null;
    const verdict = checkManifest(row.id, manifest, purpose, new Set(visiting).add(rowId), purposeCache);
    return verdict.kind === 'valid' ? row : null;
  };
  const checkInput = (
    input: ManifestInput, at: string, purpose: string, visiting: ReadonlySet<string>, purposeCache: Map<string, ManifestVerdict>,
  ): ManifestVerdict => {
    if (input.kind === 'fact') return checkFact(input, at, purpose) ? valid() : invalid('Fact input changed or is denied');
    if (input.kind === 'slot') {
      const row = checkDerivation(input.derivationId, input.slotType, input.slotKey, at, purpose, visiting, purposeCache);
      if (!row) return invalid('Derivation input is invalid or denied');
      const state = slots.get(`${input.slotType}\0${input.slotKey}`);
      if (input.mode === 'following' && state?.current_id !== input.derivationId) return invalid('Following slot input changed');
      return valid(input.mode === 'asof' && row.lifecycle === 'superseded');
    }
    const catalog = [...slots.values()].filter(row => row.slot_type === input.slotType && row.evidence_eligible &&
      contains(row.scope_keys, input.scope));
    const current = new Map(catalog.map(row => [row.slot_key, row.current_id]));
    const recorded = new Set(input.members.map(member => member.slotKey));
    if (catalog.some(row => !recorded.has(row.slot_key) && BigInt(row.changed_tick) <= BigInt(input.watermark))) {
      return invalid('Range omitted a member already eligible at gather');
    }
    const changed = (slotHistory.get(input.slotType) ?? []).some(row =>
      row.effective_tick !== null && BigInt(row.effective_tick) > BigInt(input.watermark) && contains(row.scope_keys, input.scope));
    let behind = changed || catalog.length !== input.members.length;
    for (const member of input.members) {
      const row = checkDerivation(member.derivationId, input.slotType, member.slotKey, at, purpose, visiting, purposeCache);
      if (!row || BigInt(row.effective_tick!) > BigInt(input.watermark) || !current.has(member.slotKey)) {
        return invalid('Recorded range member is invalid, denied or moved outside the scope');
      }
      behind ||= current.get(member.slotKey) !== member.derivationId || row.lifecycle === 'superseded';
    }
    return valid(behind);
  };
  const checkManifest = (
    cacheId: string, manifest: Manifest, purpose: string, visiting: ReadonlySet<string>, purposeCache: Map<string, ManifestVerdict>,
  ): ManifestVerdict => {
    const cached = purposeCache.get(`${cacheId}\0${manifest.purpose}\0${purpose}`);
    if (cached) return cached;
    if (manifest.learner !== tx.learner) return invalid('Manifest learner does not match transaction');
    if (clock === undefined || BigInt(manifest.gatherTick) > BigInt(clock)) return invalid('Gather tick is ahead of the learner clock');
    let behind = false;
    for (const input of manifest.inputs) {
      const verdict = checkInput(input, manifest.gatherTick, purpose, visiting, purposeCache);
      if (verdict.kind === 'invalid') return verdict;
      behind ||= verdict.freshness === 'behind';
    }
    const verdict = valid(behind);
    purposeCache.set(`${cacheId}\0${manifest.purpose}\0${purpose}`, verdict);
    return verdict;
  };
  const verdicts = new Map<number, ManifestVerdict>();
  const sharedCache = new Map<string, ManifestVerdict>();
  requests.forEach((request, index) => {
    const purpose = request.purpose ?? request.manifest.purpose;
    verdicts.set(index, checkManifest(`top:${index}`, request.manifest, purpose, new Set(), sharedCache));
  });
  return requests.map((_request, index) => verdicts.get(index)!);
}
