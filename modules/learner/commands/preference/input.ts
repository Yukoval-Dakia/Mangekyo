import { factId, type Revision } from '@mangekyo/kernel';
import { learnerPreference, preferenceRecord } from '../../facts/preference/values.ts';

function preferenceId(value: Record<string, unknown>) {
  if (typeof value.id !== 'string') throw new Error('偏好标识无效。');
  return factId(value.id);
}

export function preferenceDeclareInput(input: unknown) {
  const value = preferenceRecord(input);
  return {
    id: preferenceId(value),
    data: learnerPreference(value.data ?? value),
    teach: value.teach === true,
    research: value.research === true,
  };
}

export function preferenceRetractInput(input: unknown) {
  const value = preferenceRecord(input);
  const id = preferenceId(value);
  const expectedRev = value.expectedRev;
  if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev) || expectedRev < 1) throw new Error('版本号无效。');
  return { id, expectedRev: expectedRev as Revision };
}

export function preferenceReviseInput(input: unknown) {
  const value = preferenceRecord(input);
  return {
    ...preferenceRetractInput(value),
    data: learnerPreference(value.data ?? value),
    preserveScope: value.preserveScope === true,
  };
}

export function preferencePurposesInput(input: unknown) {
  const value = preferenceRecord(input);
  if (typeof value.teaching !== 'boolean' || typeof value.research !== 'boolean') throw new Error('偏好授权无效。');
  return { ...preferenceRetractInput(value), teaching: value.teaching, research: value.research };
}
