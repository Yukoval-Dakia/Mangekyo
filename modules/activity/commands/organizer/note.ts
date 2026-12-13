import { factId, type FactId, type ReadContext, type Revision } from '@mangekyo/kernel';
import { noteBody, type OrganizerNoteSource } from '../../facts/organizer/note.ts';
import { textMaterial } from '../../views/library-values.ts';
import { factIdParser, positiveRevision, recordParser } from '../../views/validation.ts';

const record = recordParser(() => new Error('安排格式无效。'));
const noteId = factIdParser(() => new Error('笔记标识无效。'));
const revision = (input: Record<string, unknown>, key: string): Revision => positiveRevision(input[key], () => new Error('版本号无效。'));

export function organizerNoteDraft(value: Record<string, unknown>) {
  const body = noteBody(value);
  if (value.materialId != null && typeof value.materialId !== 'string') throw new Error('链接材料无效。');
  return { ...body, materialId: value.materialId == null ? null : factId(value.materialId) };
}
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

export async function verifiedSource(read: Pick<ReadContext, 'fact'>, materialId: FactId | null): Promise<OrganizerNoteSource | null> {
  if (materialId === null) return null;
  return { id: materialId, title: textMaterial((await read.fact(materialId, { mode: 'following' })).value).title };
}
