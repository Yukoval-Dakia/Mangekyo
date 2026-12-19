import {
  bindFactGrantHistory, bindFactIndex, bindFactMemoryHolds, canonicalJsonString, createCommandReadContext,
  derivationId, factId,
  invalidateDerivationTree, listLiveFactRows,
  manifestFactInputs, MissingSlotInputs, parseManifest, readAvailable, readLearnerClock,
  readSlotDerivations, revalidateManifest,
  publishConceptCheckpoints, storeSettledValue, type CommandHooks, type DbTransaction,
  type DerivationSnapshot, type FactReadOptions,
  type ManifestInput, type ReadContext, type ReadTransaction, type Revision, type SlotRef, type Tick,
} from '@mangekyo/kernel/host-api';
import {
  misconceptionPatternType, parseMisconceptionPattern, type MisconceptionPattern,
} from '@mangekyo/module-learner/views/misconception-pattern';
import {
  collectMisconceptionState, misconceptionStateDeriver, misconceptionStateType,
} from '@mangekyo/module-learner/views/misconception-state';
import { isModelCompetitionOutput } from '@mangekyo/module-learner/views/model-competition';
import { rec } from '@mangekyo/module-learner/views/mastery';
import { competitionPhotosAllowed } from './workbook-assessment-read.ts';
import { listMemoryHolds } from './memory-holds.ts';
import { checkpointId, readConceptCoverage } from './misconception-checkpoint.ts';

const relevantTypes = new Set<string>([
  misconceptionPatternType, 'learner.misconception', 'companion.memoryHold', 'content.asset',
  'learner.workbookAppealGrade', 'activity.workbookFormalAssessment', 'activity.workbookRubricAssessment',
  'activity.workbookAttempt', 'activity.interactiveCheck', 'activity.workbookCorrection',
  'learner.cognitiveRebuttal', 'companion.memoryAssertion', 'activity.studyTurn',
]);

export async function competitionInputsAvailable(
  tx: ReadTransaction, inputs: ManifestInput[], held: ReadonlySet<string>,
) {
  const read = createCommandReadContext(tx, 'teaching');
  for (const input of await manifestFactInputs(tx, inputs)) {
    if (held.has(input.id)) return false;
    const fact = await readAvailable(() => read.fact(input.id, input.mode === 'pinned'
      ? { mode: 'pinned', rev: input.rev as Revision } : { mode: 'following' }));
    if (!fact || !await competitionPhotosAllowed(tx, fact, held)) return false;
  }
  return true;
}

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
  const invalidate = async (keys: readonly string[], reason: string) => {
    if (!keys.length) return;
    const rows = await readSlotDerivations(tx, {
      slotTypes: [misconceptionStateType], slotKeys: keys, derivers: [misconceptionStateDeriver],
      lifecycles: ['effective', 'superseded'], onlyLive: true, limit: Math.min(512, keys.length * 16),
    });
    if (rows.length) {
      await invalidateDerivationTree(tx, writeTick, [...new Set(rows.map(row => derivationId(row.id)))], reason);
    }
  };
  const parsed = new Map<string, { pattern: MisconceptionPattern; invalid: boolean }>();
  for (const row of patterns) {
    try { parsed.set(row.id, { pattern: parseMisconceptionPattern(row.data), invalid: held.has(row.id) }); }
    catch { parsed.set(row.id, { pattern: {} as MisconceptionPattern, invalid: true }); }
  }
  const resolveTarget = (id: string) => {
    const seen = new Set<string>();
    let current = id;
    for (let depth = 0; depth < 16; depth += 1) {
      if (seen.has(current) || held.has(current)) return undefined;
      seen.add(current);
      const found = parsed.get(current);
      if (!found || found.invalid || found.pattern.withdrawn) return undefined;
      if (found.pattern.mergedIntoId === null) return { id: current, pattern: found.pattern };
      current = found.pattern.mergedIntoId;
    }
    return undefined;
  };
  const groups = new Map<string, Set<string>>();
  const invalidKeys: string[] = [];
  for (const row of patterns) {
    const found = parsed.get(row.id);
    if (!found || found.invalid || found.pattern.withdrawn) { invalidKeys.push(row.id); continue; }
    if (found.pattern.mergedIntoId === null) groups.set(row.id, new Set([row.id]));
  }
  for (const row of patterns) {
    const found = parsed.get(row.id);
    if (!found || found.invalid || found.pattern.withdrawn || found.pattern.mergedIntoId === null) continue;
    const target = resolveTarget(row.id);
    if (!target) { invalidKeys.push(row.id); continue; }
    const group = groups.get(target.id);
    const targetPattern = parsed.get(target.id)?.pattern;
    if (!group || !targetPattern || targetPattern.conceptId !== found.pattern.conceptId) { invalidKeys.push(row.id); continue; }
    group.add(row.id);
    invalidKeys.push(row.id);
  }
  if (invalidKeys.length) await invalidate([...new Set(invalidKeys)], 'misconception-pattern-unavailable');
  const published: string[] = [];
  const concepts = [...new Set([...groups.keys()].map(id => parsed.get(id)!.pattern.conceptId))]
    .filter(id => !options.conceptIds?.length || options.conceptIds.includes(id));
  if (!concepts.length) return;
  const coverage = await readConceptCoverage(tx, concepts);
  for (const [targetId, group] of groups) {
    const targetPattern = parsed.get(targetId)?.pattern;
    if (!targetPattern) continue;
    if (options.conceptIds?.length && !options.conceptIds.includes(targetPattern.conceptId)) continue;
    const inputs: ManifestInput[] = [];
    const keys = new Set<string>();
    const record = (input: ManifestInput) => {
      const key = canonicalJsonString(input);
      if (!keys.has(key)) { keys.add(key); inputs.push(input); }
    };
    const read: Pick<ReadContext, 'fact' | 'slot'> = bindFactIndex(bindFactMemoryHolds(bindFactGrantHistory({
      async fact<Value = never>(id: Parameters<ReadContext['fact']>[0], readOptions: FactReadOptions) {
        if (held.has(id)) throw new Error('Fact is held');
        const snapshot = await base.fact<Value>(id, readOptions);
        record({ kind: 'fact', id: snapshot.ref.id, rev: snapshot.ref.rev, accessEpoch: snapshot.accessEpoch, mode: readOptions.mode });
        return snapshot;
      },
      async slot<Value = never>(ref: SlotRef, readOptions: Parameters<ReadContext['slot']>[1]): Promise<DerivationSnapshot<Value>> {
        if (held.has(ref.key)) throw new MissingSlotInputs([{ ref, changedTick: writeTick }]);
        if (ref.type !== 'learner.modelCompetition') throw new MissingSlotInputs([{ ref, changedTick: writeTick }]);
        try {
          const rows = await readSlotDerivations(tx, {
            slotTypes: [ref.type], slotKeys: [ref.key], lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
          });
          const row = rows[0];
          if (!row || row.value === null || row.value === undefined) throw new Error('missing');
          const manifest = parseManifest(row.manifest);
          const verdict = await revalidateManifest(tx, manifest);
          if (verdict.kind !== 'valid' || verdict.freshness !== 'current') throw new Error('stale');
          if (!await competitionInputsAvailable(tx, manifest.inputs, held)) throw new Error('held');
          const raw = rec(row.value);
          const value = raw.kind === 'value' && raw.value !== undefined ? raw.value : row.value;
          if (!isModelCompetitionOutput(value)) throw new Error('invalid outcome');
          record({ kind: 'slot', slotType: ref.type, slotKey: ref.key, derivationId: derivationId(row.id), mode: readOptions.mode });
          return {
            id: derivationId(row.id), slot: { learner: tx.learner, type: ref.type, key: ref.key },
            outcome: { kind: 'value', value: value as Value },
          };
        } catch {
          throw new MissingSlotInputs([{ ref, changedTick: writeTick }]);
        }
      },
    }, tx), tx), tx, 'storage');
    const sourceIds = [...group].sort((left, right) => left === targetId ? -1 : right === targetId ? 1 : left.localeCompare(right));
    const collected = await collectMisconceptionState(read, tx.learner, factId(targetId), writeTick, sourceIds.map(factId))
      .catch(() => undefined);
    if (!collected?.ok) {
      await invalidate([...group], collected?.reason ?? 'misconception-state-unavailable');
      continue;
    }
    const manifest = parseManifest({
      version: 1, learner: tx.learner, purpose: 'storage', gatherTick: writeTick, inputs,
    });
    const valid = await revalidateManifest(tx, manifest);
    if (valid.kind !== 'valid' || valid.freshness !== 'current') {
      await invalidate([...group], 'misconception-state-input-invalid');
      continue;
    }
    const current = await readSlotDerivations(tx, {
      slotTypes: [misconceptionStateType], slotKey: targetId, derivers: [misconceptionStateDeriver],
      lifecycles: ['effective'], currentOnly: true, onlyLive: true, limit: 1,
    });
    const prev = current[0];
    const storedValue = { kind: 'value' as const, value: collected.value };
    if (prev && prev.manifest && prev.value &&
        canonicalJsonString(prev.value) === canonicalJsonString(storedValue) &&
        canonicalJsonString(prev.manifest) === canonicalJsonString(manifest)) continue;
    const id = checkpointId(targetId, manifest, storedValue, coverage.get(targetPattern.conceptId) ?? '');
    await storeSettledValue(tx, writeTick, {
      kind: 'publish', previous: prev ? derivationId(prev.id) : null, slotType: misconceptionStateType,
      key: targetId, id,
      deriver: misconceptionStateDeriver,
      scope: { patternId: collected.patternId, conceptId: collected.value.conceptId, patternKey: collected.value.patternKey },
      value: storedValue, manifest,
    }, { onSlotChanged: async () => {} });
    published.push(id);
  }
  await publishConceptCheckpoints(tx, misconceptionStateType, writeTick, published);
}
