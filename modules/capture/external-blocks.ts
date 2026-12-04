import type { FactId, FactSnapshot, Json, LearnerId, Revision, Tick } from '@mangekyo/kernel';
import { openSelectedExternalSource, type SelectedExternalAccess } from './external-source.ts';
import { changedExternalBlocks, externalRevisionDiff } from './external-diff.ts';
import { captureRef } from './parse.ts';
import { externalEpoch } from './external-selection.ts';
import { externalRecord, externalResourceId } from './external-values.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope, type SourceEnvelope } from './source.ts';

export type ExternalBlockWitness = ReturnType<typeof externalBlockWitness>;
export type ExternalBlockPurpose = 'learning' | 'teaching' | 'background-research';
export const externalBlockPurposes: readonly ExternalBlockPurpose[] = ['learning', 'teaching', 'background-research'];
export class ExternalBlockUnavailable extends Error {}

export function isExternalBlockPurpose(purpose: string): purpose is ExternalBlockPurpose {
  return purpose === 'learning' || purpose === 'teaching' || purpose === 'background-research';
}

export function externalBlockWitness(input: unknown) {
  const row = externalRecord(input);
  return { ...captureRef(row), accessEpoch: externalEpoch(row.accessEpoch), blockId: externalResourceId(row.blockId) };
}

function witness(snapshot: FactSnapshot, blockId: string) {
  return { id: snapshot.ref.id, rev: snapshot.ref.rev, accessEpoch: snapshot.accessEpoch, blockId };
}

function externalSource(fact: FactSnapshot | null) {
  if (fact?.type !== captureSourceType) return null;
  const source = sourceEnvelope(fact.value);
  return isExternalSourceData(source) ? source : null;
}

function isRetractedSource(fact: FactSnapshot | null): boolean {
  return Boolean(fact && fact.type === captureSourceType && fact.value == null);
}

export function planExternalBlockWork(
  previous: FactSnapshot | null, current: FactSnapshot | null, purpose: ExternalBlockPurpose,
): { readonly rebuild: readonly ExternalBlockWitness[]; readonly retire: readonly ExternalBlockWitness[] } {
  if (!isExternalBlockPurpose(purpose)) throw new Error('外部块处理用途无效。');
  if (isRetractedSource(previous)) throw new Error('外部块计划需要同一原件的连续修订。');
  const before = externalSource(previous);
  if (isRetractedSource(current)) {
    if (previous && (previous.ref.learner !== current!.ref.learner ||
        previous.ref.id !== current!.ref.id || current!.ref.rev !== previous.ref.rev + 1)) {
      throw new Error('外部块计划需要同一原件的连续修订。');
    }
    const oldEligible = Boolean(before && previous?.purpose.includes(purpose));
    return { rebuild: [], retire: (oldEligible ? before!.unit.blocks : []).map(({ id }) => witness(previous!, id)) };
  }
  const after = externalSource(current);
  if (!before && !after) return { rebuild: [], retire: [] };
  if (previous && current && (previous.ref.learner !== current.ref.learner ||
      previous.ref.id !== current.ref.id || current.ref.rev !== previous.ref.rev + 1 ||
      before?.sourceSelectionId !== after?.sourceSelectionId || before?.sourceSelectionEpoch !== after?.sourceSelectionEpoch ||
      before?.externalId !== after?.externalId)) throw new Error('外部块计划需要同一原件的连续修订。');
  const oldEligible = Boolean(before && previous?.purpose.includes(purpose));
  const newEligible = Boolean(after && current?.purpose.includes(purpose));
  const beforeBlocks = oldEligible ? before!.unit.blocks : [];
  const afterBlocks = newEligible ? after!.unit.blocks : [];
  const accessChanged = previous?.accessEpoch !== current?.accessEpoch;
  const diff = oldEligible && newEligible ? externalRevisionDiff(before!, after!) : null;
  const changed = diff && changedExternalBlocks(diff);
  const removed = new Set(diff?.removed);
  return {
    rebuild: afterBlocks.filter(({ id }) => !changed || accessChanged || changed.has(id)).map(({ id }) => witness(current!, id)),
    retire: beforeBlocks.filter(({ id }) => !newEligible || accessChanged || !changed || changed.has(id) || removed.has(id)).map(({ id }) => witness(previous!, id)),
  };
}

export type ExternalFactTransitionRow = {
  readonly type: string;
  readonly accessEpoch: string;
  readonly rev: number;
  readonly kind: string;
  readonly purpose: readonly string[];
  readonly data: Json | null;
};

export function reconstructExternalFactPair(
  learner: LearnerId, id: FactId, kind: string, rows: readonly ExternalFactTransitionRow[],
): { readonly previous: FactSnapshot; readonly current: FactSnapshot } | null {
  if (rows.length !== 2) return null;
  const [prevRow, currRow] = rows as [ExternalFactTransitionRow, ExternalFactTransitionRow];
  const make = (row: ExternalFactTransitionRow, epoch: string): FactSnapshot => ({
    ref: { learner, id, rev: row.rev as Revision },
    type: row.type,
    value: row.data as Json,
    purpose: row.purpose,
    accessEpoch: epoch as Tick,
  });
  const epochBumped = kind === 'set_purpose' || kind === 'retract';
  const prevEpoch = epochBumped ? String(BigInt(currRow.accessEpoch) - 1n) : currRow.accessEpoch;
  return { previous: make(prevRow, prevEpoch), current: make(currRow, currRow.accessEpoch) };
}

export type PlannedExternalBlockRetirement = {
  readonly witness: ExternalBlockWitness;
  readonly purposes: readonly ExternalBlockPurpose[];
};

export function planExternalBlockRetirements(previous: FactSnapshot | null, current: FactSnapshot | null): {
  readonly retire: readonly PlannedExternalBlockRetirement[];
  readonly rebuild: readonly ExternalBlockWitness[];
} {
  const retired = new Map<string, { witness: ExternalBlockWitness; purposes: Set<ExternalBlockPurpose> }>();
  const rebuilt = new Map<string, ExternalBlockWitness>();
  for (const purpose of externalBlockPurposes) {
    const plan = planExternalBlockWork(previous, current, purpose);
    for (const item of plan.retire) {
      const key = JSON.stringify([item.id, item.blockId]);
      const entry = retired.get(key) ?? { witness: item, purposes: new Set<ExternalBlockPurpose>() };
      entry.purposes.add(purpose);
      retired.set(key, entry);
    }
    for (const item of plan.rebuild) {
      rebuilt.set(JSON.stringify([item.id, item.rev, item.accessEpoch, item.blockId]), item);
    }
  }
  return {
    retire: [...retired.values()].map(({ witness: item, purposes }) => ({ witness: item, purposes: [...purposes] })),
    rebuild: [...rebuilt.values()],
  };
}

export function parseExternalBlockSlotKey(slotKey: string): ExternalBlockWitness | null {
  try { return externalBlockWitness(JSON.parse(slotKey)); }
  catch { return null; }
}

export function externalBlockRetirementMatchesSlot(
  retirements: readonly PlannedExternalBlockRetirement[], slotKey: string, purpose?: string,
): boolean {
  const parsed = parseExternalBlockSlotKey(slotKey);
  if (!parsed) return false;
  return retirements.some(({ witness: target, purposes }) =>
    target.id === parsed.id && target.blockId === parsed.blockId &&
    parsed.rev <= target.rev && (!purpose || purposes.includes(purpose as ExternalBlockPurpose)));
}

function atBlock(source: SourceEnvelope, blockId: string) {
  const block = source.unit.blocks.find(({ id }) => id === blockId);
  if (!block || block.body.status !== 'known' || !block.body.contentHash) throw new ExternalBlockUnavailable('外部块不可用或已移除。');
  return { id: block.id, parentId: block.parentId, contentHash: block.body.contentHash, text: block.body.text };
}

async function readBlockFact(access: SelectedExternalAccess, ref: ExternalBlockWitness, rev = ref.rev) {
  const fact = await openSelectedExternalSource(access, ref.id, { mode: 'pinned', rev });
  if (fact.accessEpoch !== ref.accessEpoch) throw new ExternalBlockUnavailable('外部块访问代次已变更。');
  return fact;
}

export async function openPinnedExternalBlock(access: SelectedExternalAccess, ref: ExternalBlockWitness) {
  return atBlock(sourceEnvelope((await readBlockFact(access, ref)).value), ref.blockId);
}

export async function openCurrentExternalBlock(
  access: SelectedExternalAccess, ref: ExternalBlockWitness, check?: (fact: FactSnapshot) => Promise<void>,
) {
  const current = await openSelectedExternalSource(access, ref.id, { mode: 'following' });
  if (current.accessEpoch !== ref.accessEpoch || ref.rev > current.ref.rev) throw new ExternalBlockUnavailable('外部块访问代次或版本已变更。');
  const source = sourceEnvelope(current.value);
  const block = atBlock(source, ref.blockId);
  const stamp = source.externalBlockRevisions?.[ref.blockId] ?? current.ref.rev;
  if (stamp > current.ref.rev) throw new Error('外部块版本见证无效。');
  const proof = ref.rev === current.ref.rev ? current : await readBlockFact(access, ref);
  const pinned = sourceEnvelope(proof.value);
  const old = atBlock(pinned, ref.blockId);
  if (block.contentHash !== old.contentHash || block.parentId !== old.parentId) throw new ExternalBlockUnavailable('外部块已变更。');
  if (stamp > ref.rev) {
    let newer = stamp === current.ref.rev ? source : sourceEnvelope((await readBlockFact(access, ref, stamp as Revision)).value);
    if (newer.externalBlockRevisions) throw new ExternalBlockUnavailable('外部块已变更。');
    for (let rev = stamp - 1; rev >= ref.rev; rev--) {
      const older = rev === ref.rev ? pinned : sourceEnvelope((await readBlockFact(access, ref, rev as Revision)).value);
      const diff = externalRevisionDiff(older, newer);
      if (changedExternalBlocks(diff).has(ref.blockId) || diff.removed.includes(ref.blockId)) throw new ExternalBlockUnavailable('外部块已变更。');
      newer = older;
    }
  }
  await check?.(proof);
  return block;
}
