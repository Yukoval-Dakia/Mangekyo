import type { CommandContext, FactId, FactSnapshot } from '@mangekyo/kernel';
import { organizerNote, organizerNoteType, type OrganizerNoteSource } from './organizer-values.ts';
import { textMaterial } from './library-values.ts';

export const organizerNoteView = (current: FactSnapshot, history: readonly FactSnapshot[]) => {
  const version = (fact: FactSnapshot) => ({ rev: fact.ref.rev, ...organizerNote(fact.value) });
  return { id: current.ref.id, ...version(current), versions: history.map(version) };
};

export async function verifiedSource(ctx: CommandContext, materialId: FactId | null): Promise<OrganizerNoteSource | null> {
  if (materialId === null) return null;
  return { id: materialId, title: textMaterial((await ctx.read.fact(materialId, { mode: 'following' })).value).title };
}

export const projectLegacyTextbookNote = (fact: FactSnapshot) => ({
  kind: 'legacyNote' as const, readOnly: true as const, owner: organizerNoteType,
  ...fact.ref, accessEpoch: fact.accessEpoch, purpose: fact.purpose, ...organizerNote(fact.value),
});
