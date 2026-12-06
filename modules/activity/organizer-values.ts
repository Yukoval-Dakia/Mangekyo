import { factId, type CommandContext, type FactId, type FactSnapshot, type Revision } from '@mangekyo/kernel';
import { textMaterial } from './library-values.ts';
import { factIdParser, positiveRevision, recordParser, textValue } from './validation.ts';

export const organizerNoteType = 'activity.organizerNote';
export const createOrganizerNote = 'activity.organizerCreateNote';
export const saveOrganizerNote = 'activity.organizerSaveNote';
export const restoreOrganizerNote = 'activity.organizerRestoreNote';

export type OrganizerNoteSource = { readonly id: FactId; readonly title: string };
export type OrganizerNote = { readonly title: string; readonly markdown: string; readonly source: OrganizerNoteSource | null };

const record = recordParser(() => new Error('安排格式无效。'));
const noteId = factIdParser(() => new Error('笔记标识无效。'));
const text = (input: Record<string, unknown>, key: string, limit: number, label: string): string =>
  textValue(input[key], () => new Error(`${label}无效。`), { limit, preserveWhitespace: true });
const title = (input: unknown): string => text(record(input), 'title', 240, '标题').trim();
const revision = (input: Record<string, unknown>, key: string): Revision => positiveRevision(input[key], () => new Error('版本号无效。'));

const material = (input: Record<string, unknown>): FactId | null =>
  input.materialId == null ? null : typeof input.materialId === 'string' ? factId(input.materialId) : (() => { throw new Error('链接材料无效。'); })();

const parsedSource = (value: unknown): OrganizerNoteSource | null => {
  if (value === null) return null;
  const source = record(value);
  if (typeof source.id !== 'string') throw new Error('笔记来源无效。');
  return { id: factId(source.id), title: title(source) };
};

const noteBody = (value: Record<string, unknown>) => ({ title: title(value), markdown: text(value, 'markdown', 8000, '笔记正文') });
export const organizerNote = (input: unknown): OrganizerNote => {
  const value = record(input);
  return { ...noteBody(value), source: parsedSource(value.source) };
};
export const organizerNoteView = (current: FactSnapshot, history: readonly FactSnapshot[]) => {
  const version = (fact: FactSnapshot) => ({ rev: fact.ref.rev, ...organizerNote(fact.value) });
  return { id: current.ref.id, ...version(current), versions: history.map(version) };
};
export const organizerNoteDraft = (input: unknown) => {
  const value = record(input);
  return { ...noteBody(value), materialId: material(value) };
};
export const organizerNoteSaveInput = (input: unknown) => {
  const value = record(input);
  return { id: noteId(value.id), expectedRev: revision(value, 'expectedRev'), ...organizerNoteDraft(value) };
};

export function organizerNoteRestoreInput(input: unknown) {
  const value = record(input);
  const expectedRev = revision(value, 'expectedRev');
  const restoreRev = revision(value, 'restoreRev');
  if (restoreRev >= expectedRev) throw new Error('只能恢复更早的版本。');
  return { id: noteId(value.id), expectedRev, restoreRev };
}

export function prepareOrganizerNote(input: unknown, newId: FactId) {
  const value = record(input);
  if (typeof value.id !== 'string' || !value.id.length) {
    return { type: createOrganizerNote, input: { id: newId, ...organizerNoteDraft(input) } };
  }
  const target = { ...value, expectedRev: value.expectedRev ?? value.rev };
  return value.restoreRev === undefined
    ? { type: saveOrganizerNote, input: organizerNoteSaveInput(target) }
    : { type: restoreOrganizerNote, input: organizerNoteRestoreInput(target) };
}

export async function verifiedSource(ctx: CommandContext, materialId: FactId | null): Promise<OrganizerNoteSource | null> {
  if (materialId === null) return null;
  return { id: materialId, title: textMaterial((await ctx.read.fact(materialId, { mode: 'following' })).value).title };
}

export const projectLegacyTextbookNote = (fact: FactSnapshot) => ({
  kind: 'legacyNote' as const, readOnly: true as const, owner: organizerNoteType,
  ...fact.ref, accessEpoch: fact.accessEpoch, purpose: fact.purpose, ...organizerNote(fact.value),
});
