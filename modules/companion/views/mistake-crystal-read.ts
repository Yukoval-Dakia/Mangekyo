import { createAuthorizedFactReader, factId, listFactIds, readAvailable, type FactSnapshot, type ReadTransaction, type Revision, type Tick } from '@mangekyo/kernel';
import { CRYSTAL_MIN_SOURCES, mistakeCrystal, mistakeCrystalType, type MistakeCrystal } from './mistake-crystal-def.ts';

export type OpenedCrystal = { readonly fact: FactSnapshot; readonly value: MistakeCrystal };

/** Every consumer re-verifies all pinned sources; a crystal with fewer than three live sources is unavailable immediately. */
export async function openMistakeCrystals(
  list: () => Promise<readonly FactSnapshot[]>,
  reopen: (ref: { id: string; rev: number; accessEpoch: string }) => Promise<FactSnapshot>,
  conceptIds?: readonly string[],
): Promise<{ crystals: readonly OpenedCrystal[]; unsupported: readonly { id: string; rev: number }[] }> {
  const crystals: OpenedCrystal[] = [], unsupported: { id: string; rev: number }[] = [];
  for (const fact of await list()) {
    if (fact.type !== mistakeCrystalType) continue;
    let value: MistakeCrystal;
    try { value = mistakeCrystal(fact.value); } catch { unsupported.push({ id: fact.ref.id, rev: fact.ref.rev }); continue; }
    if (value.withdrawn === 'learner') continue;
    if (conceptIds && !conceptIds.includes(value.conceptId)) continue;
    let live = 0;
    for (const ref of value.sourceRefs) {
      const source = await readAvailable(() => reopen(ref));
      if (source?.ref.rev === ref.rev && source.accessEpoch === ref.accessEpoch && Array.isArray((source.value as { feedback?: unknown }).feedback) &&
        (source.value as { feedback: { questionId: string; result: string }[] }).feedback.some(item => item.questionId === ref.itemId && ['incorrect', 'partial'].includes(item.result))) live++;
    }
    if (live >= CRYSTAL_MIN_SOURCES && !value.withdrawn) crystals.push({ fact, value });
    else if (!value.withdrawn) unsupported.push({ id: fact.ref.id, rev: fact.ref.rev });
  }
  return { crystals, unsupported };
}

/** Crystals for a concept scope, every pinned source reopened under the caller's recipient. */
export async function readMistakeCrystals(tx: ReadTransaction, maySend: (fact: FactSnapshot) => boolean, conceptIds?: readonly string[]) {
  const read = createAuthorizedFactReader(tx, 'teaching', maySend);
  const ids = await listFactIds(tx, { types: [mistakeCrystalType] });
  const list = async () => (await Promise.all(ids.map(id => read.fact(id, { mode: 'following' }).catch(() => undefined))))
    .filter((fact): fact is FactSnapshot => Boolean(fact));
  return openMistakeCrystals(list, ref => read.reopen({ id: factId(ref.id), rev: ref.rev as Revision, accessEpoch: ref.accessEpoch as Tick, mode: 'pinned' }), conceptIds);
}

/** Consumer seam shared by textbook authoring and the diagnosis lens: bounded rules only, ids added to the allowed witness set. */
export function withMistakeCrystals<T extends { readonly concept?: { readonly id: string } | null; readonly mistakes?: readonly unknown[]; readonly witnessFactIds?: readonly string[] }>(
  crystals: readonly OpenedCrystal[], context: T): T {
  const chosen = crystals.filter(({ value }) => !context.concept || value.conceptId === context.concept.id).slice(0, 4);
  return { ...context, mistakes: [...(context.mistakes ?? []), ...chosen.map(({ value }) => ({ summary: value.rule }))],
    witnessFactIds: [...(context.witnessFactIds ?? []), ...chosen.map(({ fact }) => fact.ref.id)] };
}

export function diagnosisCrystals(diagnosis: { readonly concept_history?: unknown }, crystals: readonly OpenedCrystal[]) {
  const history = (diagnosis.concept_history ?? {}) as { state?: string; concepts?: readonly { conceptId: string }[]; conceptIds?: readonly string[] };
  const ids = history.state === 'observed' ? (history.concepts ?? []).map(item => item.conceptId) : history.conceptIds ?? [];
  return crystals.filter(({ value }) => ids.includes(value.conceptId)).map(({ fact, value }) => ({ id: fact.ref.id, rev: fact.ref.rev, rule: value.rule, source_refs: value.sourceRefs }));
}
