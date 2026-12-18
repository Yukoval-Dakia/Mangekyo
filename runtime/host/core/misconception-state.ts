import {
  canonicalJsonString, createCommandReadContext, derivationId, factId, invalidateDerivationTree, listLiveFactRows,
  MissingSlotInputs, parseManifest, readLearnerClock, readSlotDerivations, revalidateManifest, stableId, storeSettledValue,
  type CommandHooks, type DbTransaction, type DerivationSnapshot, type FactReadOptions, type ManifestInput,
  type ReadContext, type SlotRef, type Tick,
} from '@mangekyo/kernel/host-api';
import { misconceptionEvidenceTypes, misconceptionPatternType, parseMisconceptionPattern } from '@mangekyo/module-learner/views/misconception-pattern';
import {
  collectMisconceptionState, misconceptionStateDeriver, misconceptionStateType,
} from '@mangekyo/module-learner/views/misconception-state';
import { listMemoryHolds } from './memory-holds.ts';

const relevantTypes = new Set<string>([
  misconceptionPatternType, 'learner.misconception', 'companion.memoryHold', ...misconceptionEvidenceTypes,
]);

export async function syncMisconceptionStates(
  tx: DbTransaction, tick: Tick, changes: Parameters<CommandHooks['onFactsChanged']>[2],
  options: { readonly conceptIds?: readonly string[]; readonly force?: boolean } = {},
): Promise<void> {
  if (!options.force && !changes.some(change => relevantTypes.has(change.factType))) return;
  const patterns = await listLiveFactRows(tx, { types: [misconceptionPatternType], order: 'changed_desc', limit: 512 });
  if (!patterns.length) return;
  const writeTick = ((await readLearnerClock(tx)) ?? tick) as Tick;
  const held = await listMemoryHolds(tx);
  const base = createCommandReadContext(tx, 'storage');
  const invalidate = async (key: string, reason: string) => {
    const rows = await readSlotDerivations(tx, {
      slotTypes: [misconceptionStateType], slotKey: key, derivers: [misconceptionStateDeriver],
      lifecycles: ['effective', 'superseded'], onlyLive: true, limit: 16,
    });
    if (rows.length) await invalidateDerivationTree(tx, writeTick, rows.map(row => derivationId(row.id)), reason);
  };
  for (const pattern of patterns) {
    let parsed;
    try { parsed = parseMisconceptionPattern(pattern.data); } catch { await invalidate(pattern.id, 'misconception-pattern-invalid'); continue; }
    if (options.conceptIds?.length && !options.conceptIds.includes(parsed.conceptId)) continue;
    if (held.has(pattern.id) || parsed.withdrawn || parsed.mergedIntoId !== null) {
      await invalidate(pattern.id, 'misconception-pattern-unavailable');
      continue;
    }
    const inputs: ManifestInput[] = [];
    const keys = new Set<string>();
    const record = (input: ManifestInput) => {
      const key = canonicalJsonString(input);
      if (!keys.has(key)) { keys.add(key); inputs.push(input); }
    };
    const read: Pick<ReadContext, 'fact' | 'slot'> = {
      async fact<Value = never>(id: Parameters<ReadContext['fact']>[0], readOptions: FactReadOptions) {
        if (held.has(id)) throw new Error('Fact is held');
        const snapshot = await base.fact<Value>(id, readOptions);
        record({ kind: 'fact', id: snapshot.ref.id, rev: snapshot.ref.rev, accessEpoch: snapshot.accessEpoch, mode: readOptions.mode });
        return snapshot;
      },
      async slot<Value = never>(ref: SlotRef, readOptions: Parameters<ReadContext['slot']>[1]): Promise<DerivationSnapshot<Value>> {
        if (held.has(ref.key)) throw new MissingSlotInputs([{ ref, changedTick: writeTick }]);
        let snapshot: DerivationSnapshot<Value>;
        try { snapshot = await base.slot<Value>(ref, readOptions); }
        catch (error) {
          if (!(error instanceof Error) || !error.message.includes('outcome does not match Outcome contract')) {
            throw new MissingSlotInputs([{ ref, changedTick: writeTick }]);
          }
          const rows = await readSlotDerivations(tx, {
            slotTypes: [ref.type], slotKeys: [ref.key], lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
          });
          const row = rows[0];
          if (!row || row.value === null || row.value === undefined) throw new MissingSlotInputs([{ ref, changedTick: writeTick }]);
          const verdict = await revalidateManifest(tx, parseManifest(row.manifest));
          if (verdict.kind !== 'valid') throw new MissingSlotInputs([{ ref, changedTick: writeTick }]);
          snapshot = {
            id: derivationId(row.id), slot: { learner: tx.learner, type: ref.type, key: ref.key },
            outcome: { kind: 'value', value: row.value as Value },
          };
        }
        record({ kind: 'slot', slotType: ref.type, slotKey: ref.key, derivationId: snapshot.id, mode: readOptions.mode });
        return snapshot;
      },
    };
    const collected = await collectMisconceptionState(read, tx.learner, factId(pattern.id), writeTick).catch(() => undefined);
    if (!collected?.ok) {
      await invalidate(pattern.id, collected?.reason ?? 'misconception-state-unavailable');
      continue;
    }
    const manifest = parseManifest({
      version: 1, learner: tx.learner, purpose: 'storage', gatherTick: writeTick, inputs,
    });
    const valid = await revalidateManifest(tx, manifest);
    if (valid.kind !== 'valid') { await invalidate(pattern.id, 'misconception-state-input-invalid'); continue; }
    const current = await readSlotDerivations(tx, {
      slotTypes: [misconceptionStateType], slotKey: pattern.id, derivers: [misconceptionStateDeriver],
      lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
    });
    const prev = current[0];
    const storedValue = { kind: 'value' as const, value: collected.value };
    if (prev && prev.manifest && prev.value &&
        canonicalJsonString(prev.value) === canonicalJsonString(storedValue) &&
        canonicalJsonString(prev.manifest) === canonicalJsonString(manifest)) continue;
    await storeSettledValue(tx, writeTick, {
      kind: 'publish', previous: prev ? derivationId(prev.id) : null, slotType: misconceptionStateType,
      key: pattern.id, id: derivationId(stableId('misconception-state', pattern.id, writeTick, canonicalJsonString(manifest))),
      deriver: misconceptionStateDeriver,
      scope: { patternId: collected.patternId, conceptId: collected.value.conceptId, patternKey: collected.value.patternKey },
      value: storedValue, manifest,
    }, { onSlotChanged: async () => {} });
  }
}
