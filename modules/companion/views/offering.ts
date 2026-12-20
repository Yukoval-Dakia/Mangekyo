import {
  createCommandReadContext, isFactUnavailable, listErasureRequestsRows, listLiveFactRows, parseManifest, readFactCommandBirth,
  readFactOrigin, readLearnerClock, readSlotStatus, readSlotDerivations,
  revalidateManifest, SlotReadError, type FactId, type FactRevisionBasis,
  type LearnerId, type Manifest, type ManifestInput, type ReadContext, type ReadTransaction,
} from '@mangekyo/kernel';
import { captureSourceType, isExternalSourceData } from '@mangekyo/module-capture/views/source';
import offering from '../facts/offering.ts';
import { offeringIdentity } from '../facts/offering/contract.ts';

export const manageOffering = 'companion.manageOffering';
export const offeringType = offering.type;
export const parseOfferingRecord = (data: unknown) => offering.schema.parse(data);
export type OfferingRecord = ReturnType<typeof offering.schema.parse>;
export type Offering = Extract<OfferingRecord, { status: 'active' }>;
export type ActionRef = Offering['artifact']['primary']['actions'][number];
export type OfferingDraft = Pick<Offering, 'goal' | 'target' | 'intent' | 'validFrom' | 'expiresAt' | 'artifact' | 'placement'>;
export type OfferingSources = {
  facts: readonly FactRevisionBasis[];
  slots: readonly { slotType: string; slotKey: string; derivationId: string }[];
};

class OfferingChanged extends Error {}
const changed = () => new OfferingChanged('呈递依据已变更或不可用。');
const watermark = async (tx: ReadTransaction) => (await listErasureRequestsRows(tx, { limit: 1 }))[0]?.generation ?? '0';

// The command repeats these reads under the learner lock. Never promote caller JSON to a witness.
export async function witnessOffering(read: ReadContext, learner: LearnerId, sources: OfferingSources) {
  const inputs: ManifestInput[] = [];
  if (!sources.facts.length || sources.facts.length + sources.slots.length > 32) throw changed();
  for (const { id, rev, epoch } of sources.facts) {
    const fact = await read.fact(id, { mode: 'following' });
    if (fact.type === offeringType || fact.ref.rev !== rev || fact.accessEpoch !== epoch ||
        (fact.type === captureSourceType && isExternalSourceData(fact.value))) throw changed();
    inputs.push({ kind: 'fact', mode: 'following', id: fact.ref.id, rev: fact.ref.rev, accessEpoch: fact.accessEpoch });
  }
  for (const { slotType, slotKey, derivationId } of sources.slots) {
    const slot = await read.slot({ learner, type: slotType, key: slotKey }, { mode: 'following' });
    if (slot.id !== derivationId || slot.outcome.kind !== 'value') throw changed();
    inputs.push({ kind: 'slot', mode: 'following', slotType, slotKey, derivationId: slot.id });
  }
  return inputs;
}

export function offeringSources(manifest: Manifest): OfferingSources {
  return {
    facts: manifest.inputs.flatMap(i => i.kind === 'fact' ? [{ id: i.id, rev: i.rev as FactRevisionBasis['rev'], epoch: i.accessEpoch }] : []),
    slots: manifest.inputs.filter(i => i.kind === 'slot'),
  };
}

// A following edge validates the selected ID. It does not propagate behind from a range or asof edge below it.
async function current(tx: ReadTransaction, manifest: Manifest, seen = new Set<string>()): Promise<boolean> {
  for (const purpose of new Set([manifest.purpose, 'teaching'])) {
    const verdict = await revalidateManifest(tx, manifest, purpose);
    if (verdict.kind !== 'valid' || verdict.freshness !== 'current') return false;
  }
  for (const input of manifest.inputs) {
    if (input.kind === 'fact' || (input.kind === 'slot' && input.mode === 'pinned')) continue;
    for (const { derivationId } of input.kind === 'slot' ? [input] : input.members) {
      if (seen.has(derivationId)) continue;
      seen.add(derivationId);
      const [row] = await readSlotDerivations(tx, { id: derivationId, currentOnly: true, onlyLive: true });
      if (!row || row.lifecycle !== 'effective' || row.error || row.freshness !== 'current' ||
          (await readSlotStatus(tx, row.slotType, row.slotKey))?.lastError) return false;
      if (!await current(tx, parseManifest(row.manifest), seen)) return false;
    }
  }
  return true;
}

export async function prepareOffering(
  tx: ReadTransaction, draft: OfferingDraft, sources: OfferingSources, expectedRev: number,
) {
  const deletionWatermark = await watermark(tx);
  const inputs = await witnessOffering(createCommandReadContext(tx, 'teaching'), tx.learner, sources);
  const manifest = parseManifest({ version: 1, learner: tx.learner, purpose: 'teaching', gatherTick: await readLearnerClock(tx), inputs });
  const value = offering.schema.parse({
    ...draft, ...offeringIdentity(draft.goal, draft.target, draft.intent), version: 1, status: 'active',
    revision: expectedRev + 1, replaces: expectedRev || null, manifest, deletionWatermark,
  });
  if (value.status !== 'active' || !await current(tx, manifest)) throw changed();
  return { op: 'upsert', value } as const;
}

const verified = Symbol('current offering');
export type VerifiedOffering = Offering & { readonly [verified]: number };

export const isVerifiedOffering = (value: VerifiedOffering, now: number) => value[verified] === now;

export async function readOffering(
  tx: ReadTransaction, id: FactId, now: number,
): Promise<VerifiedOffering | undefined> {
  const read = createCommandReadContext(tx, 'teaching');
  try {
    const [row] = await listLiveFactRows(tx, { types: [offeringType], ids: [id], purpose: 'teaching' });
    if (!row) return;
    const value = offering.schema.parse(row.data);
    if (value.status !== 'active' || value.id !== id || value.revision !== row.currentRev ||
        !(now >= value.validFrom && now < value.expiresAt) || value.deletionWatermark !== await watermark(tx) ||
        !await readFactCommandBirth(tx, id, { rev: row.currentRev, commandTypes: [manageOffering], author: 'companion' }) ||
        !await current(tx, value.manifest)) return;
    const origin = await readFactOrigin(tx, id, row.currentRev as FactRevisionBasis['rev']);
    if (!origin || BigInt(value.manifest.gatherTick) >= BigInt(origin.tick)) return;
    await witnessOffering(read, tx.learner, offeringSources(value.manifest));
    return Object.defineProperty(value, verified, { value: now }) as VerifiedOffering;
  } catch (error) {
    if (isFactUnavailable(error) || error instanceof SlotReadError || error instanceof OfferingChanged) return;
    throw error;
  }
}
