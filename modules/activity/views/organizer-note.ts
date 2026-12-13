import type { FactSnapshot } from '@mangekyo/kernel';
import note from '../facts/organizer-note.ts';

export const organizerNoteType = note.type;
export const organizerNote = note.schema.parse;

export const organizerNoteView = (current: FactSnapshot, history: readonly FactSnapshot[]) => {
  const version = (fact: FactSnapshot) => ({ rev: fact.ref.rev, ...organizerNote(fact.value) });
  return { id: current.ref.id, ...version(current), versions: history.map(version) };
};

export const projectLegacyTextbookNote = (fact: FactSnapshot) => ({
  kind: 'legacyNote' as const, readOnly: true as const, owner: organizerNoteType,
  ...fact.ref, accessEpoch: fact.accessEpoch, purpose: fact.purpose, ...organizerNote(fact.value),
});
