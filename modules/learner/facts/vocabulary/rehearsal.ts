import { factId } from '@mangekyo/kernel';
import { vocabRehearsalRef } from '../../views/vocab-rehearsal.ts';
import { record } from './fields.ts';

export function vocabRehearsal(input: unknown) {
  const value = record(input, '回看记录');
  const { day, materialId } = value;
  if (Object.keys(value).length !== 4 || typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      typeof materialId !== 'string') throw new Error('回看记录无效。');
  return { ...vocabRehearsalRef(value.cueId, value.cueRev), materialId: factId(materialId), day };
}
