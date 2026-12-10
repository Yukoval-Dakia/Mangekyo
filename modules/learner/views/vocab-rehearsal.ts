import { factId, listFactIds, readable, stableId, type ReadContext, type ReadTransaction, type Revision } from '@mangekyo/kernel';
import { materialText, textMaterialType, vocabCue, vocabCuePurpose, vocabCueType } from './vocab-cue-values.ts';
import { sentenceWithWordAt } from './vocab-cue.ts';

export const vocabRehearsalType = 'learner.vocabRehearsal';
export const completeVocabRehearsal = 'learner.completeVocabRehearsal';

export function vocabRehearsalRef(id: unknown, rev: unknown) {
  if (typeof id !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id) ||
      typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) throw new Error('词位引用无效。');
  return { cueId: factId(id), cueRev: rev as Revision };
}

export function vocabRehearsal(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('回看记录无效。');
  const value = input as Record<string, unknown>;
  const { day, materialId } = value;
  if (Object.keys(value).length !== 4 || typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      typeof materialId !== 'string') throw new Error('回看记录无效。');
  return { ...vocabRehearsalRef(value.cueId, value.cueRev), materialId: factId(materialId), day };
}

export const vocabRehearsalId = (cueId: string, cueRev: number, day: string) => factId(stableId('vocab-rehearsal', cueId, String(cueRev), day));

export async function readVocabRehearsal(read: ReadContext, cueId: ReturnType<typeof factId>, expectedRev?: Revision) {
  const cue = await readable(() => read.fact(cueId, { mode: 'following' }));
  if (cue?.type !== vocabCueType || (expectedRev !== undefined && cue.ref.rev !== expectedRev)) return;
  const value = vocabCue(cue.value);
  if (value.state !== 'stuck') return;
  const source = await readable(() => read.fact(factId(value.materialId), { mode: 'pinned', rev: value.materialRev }));
  if (source?.type !== textMaterialType) return;
  const { title, text } = materialText(source.value);
  const excerpt = sentenceWithWordAt(text, value.word, value.offset);
  if (!excerpt) return;
  return { cueId, cueRev: cue.ref.rev, word: value.word, materialId: source.ref.id, materialRev: source.ref.rev, title, ...excerpt };
}

export async function vocabRehearsed(read: ReadContext, cueId: string, cueRev: number, day: string) {
  const fact = await readable(() => read.fact(vocabRehearsalId(cueId, cueRev, day), { mode: 'following' }));
  return fact?.type === vocabRehearsalType;
}

export async function vocabRehearsalForDay(read: ReadContext, ref: ReturnType<typeof vocabRehearsalRef>, day: string) {
  const source = await readVocabRehearsal(read, ref.cueId, ref.cueRev);
  return source && { ...source, day, completed: await vocabRehearsed(read, ref.cueId, ref.cueRev, day) };
}

export async function nextVocabRehearsal(tx: ReadTransaction, read: ReadContext, day: string) {
  const ids = await listFactIds(tx, { types: [vocabCueType], purpose: vocabCuePurpose, jsonField: ['state', 'stuck'], order: 'changed_desc' });
  for (const id of ids) {
    const source = await readVocabRehearsal(read, id);
    if (source && !await vocabRehearsed(read, id, source.cueRev, day)) return source;
  }
  return undefined;
}
