import type { FactId, FactSnapshot, Json, LearnerId, Revision, Tick } from '@mangekyo/kernel';
import { readSelectedExternalSource, type SelectedExternalAccess } from './external-source.ts';
import { changedExternalBlocks, externalRevisionDiff } from './external-diff.ts';
import { captureRef } from './parse.ts';
import { externalEpoch } from './external-selection.ts';
import { externalRecord, externalResourceId } from './external-values.ts';
import { captureSourceType, isExternalSourceData, sourceEnvelope, type SourceEnvelope } from './source.ts';

export type ExternalBlockWitness = ReturnType<typeof externalBlockWitness>;
export type ExternalBlockPurpose = 'learning' | 'teaching' | 'background-research';
const externalBlockPurposes: readonly ExternalBlockPurpose[] = ['learning', 'teaching', 'background-research'];
export class ExternalBlockUnavailable extends Error {}

export const isExternalBlockPurpose = (purpose: string): purpose is ExternalBlockPurpose =>
  (externalBlockPurposes as readonly string[]).includes(purpose);

export function externalBlockWitness(input: unknown) {
  const row = externalRecord(input);
  return { ...captureRef(row), accessEpoch: externalEpoch(row.accessEpoch), blockId: externalResourceId(row.blockId) };
}

const witness = (snapshot: FactSnapshot, blockId: string) =>
  ({ id: snapshot.ref.id, rev: snapshot.ref.rev, accessEpoch: snapshot.accessEpoch, blockId });

function externalSource(fact: FactSnapshot | null) {
  if (fact?.type !== captureSourceType) return null;
  const source = sourceEnvelope(fact.value);
  return isExternalSourceData(source) ? source : null;
}

const isRetractedSource = (fact: FactSnapshot | null): boolean => fact?.type === captureSourceType && fact.value == null;

export function planExternalBlockWork(
  previous: FactSnapshot | null, current: FactSnapshot | null, purpose: ExternalBlockPurpose,
): { readonly rebuild: readonly ExternalBlockWitness[]; readonly retire: readonly ExternalBlockWitness[] } {
  if (!isExternalBlockPurpose(purpose)) throw new Error('外部块处理用途无效。');
  const plan = planBlockChanges(previous, current, [purpose]);
  return { rebuild: plan.rebuild, retire: plan.retire.map(item => item.witness) };
}

export type ExternalFactTransitionRow = {
  readonly type: string; readonly accessEpoch: string; readonly rev: number;
  readonly kind: string; readonly purpose: readonly string[]; readonly data: Json | null;
};

export function reconstructExternalFactPair(
  learner: LearnerId, id: FactId, kind: string, rows: readonly ExternalFactTransitionRow[],
): { readonly previous: FactSnapshot; readonly current: FactSnapshot } | null {
  if (rows.length !== 2) return null;
  const [prevRow, currRow] = rows as [ExternalFactTransitionRow, ExternalFactTransitionRow];
  const make = (row: ExternalFactTransitionRow, epoch: string): FactSnapshot => ({
    ref: { learner, id, rev: row.rev as Revision }, type: row.type, value: row.data as Json, purpose: row.purpose, accessEpoch: epoch as Tick,
  });
  const prevEpoch = kind === 'set_purpose' || kind === 'retract' ? String(BigInt(currRow.accessEpoch) - 1n) : currRow.accessEpoch;
  return { previous: make(prevRow, prevEpoch), current: make(currRow, currRow.accessEpoch) };
}

type PlannedExternalBlockRetirement = { readonly witness: ExternalBlockWitness; readonly purposes: readonly ExternalBlockPurpose[] };

export function planExternalBlockRetirements(previous: FactSnapshot | null, current: FactSnapshot | null): {
  readonly retire: readonly PlannedExternalBlockRetirement[]; readonly rebuild: readonly ExternalBlockWitness[];
} {
  return planBlockChanges(previous, current, externalBlockPurposes);
}

function externalTransition(previous: FactSnapshot | null, current: FactSnapshot | null, purposes: readonly ExternalBlockPurpose[]) {
  if (isRetractedSource(previous) || (previous && current && (previous.ref.learner !== current.ref.learner ||
      previous.ref.id !== current.ref.id || current.ref.rev !== previous.ref.rev + 1))) {
    throw new Error('外部块计划需要同一原件的连续修订。');
  }
  const before = externalSource(previous);
  const retracted = isRetractedSource(current);
  const after = retracted ? null : externalSource(current);
  if (previous && current && !retracted && (before?.sourceSelectionId !== after?.sourceSelectionId ||
      before?.sourceSelectionEpoch !== after?.sourceSelectionEpoch || before?.externalId !== after?.externalId)) {
    throw new Error('外部块计划需要同一原件的连续修订。');
  }
  const shared = purposes.some(p => previous?.purpose.includes(p) && current?.purpose.includes(p));
  const diff = shared && before && after ? externalRevisionDiff(before, after) : null;
  const changed = diff ? changedExternalBlocks(diff) : new Set<string>();
  for (const id of diff?.removed ?? []) changed.add(id);
  return { before, after, changed };
}

function planBlockChanges(previous: FactSnapshot | null, current: FactSnapshot | null, purposes: readonly ExternalBlockPurpose[]) {
  const { before, after, changed } = externalTransition(previous, current, purposes);
  const retired = new Map<string, { witness: ExternalBlockWitness; purposes: ExternalBlockPurpose[] }>();
  const rebuilt = new Map<string, ExternalBlockWitness>();
  for (const purpose of purposes) {
    const oldUse = previous && before && previous.purpose.includes(purpose);
    const newUse = current && after && current.purpose.includes(purpose);
    const continuous = oldUse && newUse && previous.accessEpoch === current.accessEpoch;
    if (oldUse) for (const { id } of before.unit.blocks) {
      if (continuous && !changed.has(id)) continue;
      const item = retired.get(id);
      if (item) item.purposes.push(purpose);
      else retired.set(id, { witness: witness(previous, id), purposes: [purpose] });
    }
    if (newUse) for (const { id } of after.unit.blocks) {
      if (!continuous || changed.has(id)) rebuilt.set(id, witness(current, id));
    }
  }
  return { retire: [...retired.values()], rebuild: [...rebuilt.values()] };
}

export function parseExternalBlockSlotKey(slotKey: string): ExternalBlockWitness | null {
  try { return externalBlockWitness(JSON.parse(slotKey)); }
  catch { return null; }
}

export function externalBlockRetirementMatchesSlot(
  retirements: readonly PlannedExternalBlockRetirement[], slotKey: string, purpose?: string,
): boolean {
  const parsed = parseExternalBlockSlotKey(slotKey);
  return Boolean(parsed && retirements.some(({ witness: target, purposes }) =>
    target.id === parsed.id && target.blockId === parsed.blockId &&
    parsed.rev <= target.rev && (!purpose || purposes.includes(purpose as ExternalBlockPurpose))));
}

function atBlock(source: SourceEnvelope, blockId: string) {
  const block = source.unit.blocks.find(({ id }) => id === blockId);
  if (!block || block.body.status !== 'known' || !block.body.contentHash) throw new ExternalBlockUnavailable('外部块不可用或已移除。');
  return { id: block.id, parentId: block.parentId, contentHash: block.body.contentHash, text: block.body.text };
}

async function readBlockFact(access: SelectedExternalAccess, ref: ExternalBlockWitness, rev = ref.rev) {
  const selected = await readSelectedExternalSource(access, ref.id, { mode: 'pinned', rev });
  if (selected.fact.accessEpoch !== ref.accessEpoch) throw new ExternalBlockUnavailable('外部块访问代次已变更。');
  return selected;
}

export async function openCurrentExternalBlock(
  access: SelectedExternalAccess, ref: ExternalBlockWitness, check?: (fact: FactSnapshot) => Promise<void>,
) {
  const selected = await readSelectedExternalSource(access, ref.id, { mode: 'following' });
  const { fact: current, source } = selected;
  if (current.accessEpoch !== ref.accessEpoch || ref.rev > current.ref.rev) throw new ExternalBlockUnavailable('外部块访问代次或版本已变更。');
  const block = atBlock(source, ref.blockId);
  const stamp = source.externalBlockRevisions?.[ref.blockId] ?? current.ref.rev;
  if (stamp > current.ref.rev) throw new Error('外部块版本见证无效。');
  const { fact: proof, source: pinned } = ref.rev === current.ref.rev ? selected : await readBlockFact(access, ref);
  const old = pinned === source ? block : atBlock(pinned, ref.blockId);
  if (block.contentHash !== old.contentHash || block.parentId !== old.parentId) throw new ExternalBlockUnavailable('外部块已变更。');
  if (stamp > ref.rev) {
    let newer = stamp === current.ref.rev ? source : (await readBlockFact(access, ref, stamp as Revision)).source;
    if (newer.externalBlockRevisions) throw new ExternalBlockUnavailable('外部块已变更。');
    for (let rev = stamp - 1; rev >= ref.rev; rev--) {
      const older = rev === ref.rev ? pinned : (await readBlockFact(access, ref, rev as Revision)).source;
      const diff = externalRevisionDiff(older, newer);
      if (changedExternalBlocks(diff).has(ref.blockId) || diff.removed.includes(ref.blockId)) throw new ExternalBlockUnavailable('外部块已变更。');
      newer = older;
    }
  }
  await check?.(proof);
  return block;
}
