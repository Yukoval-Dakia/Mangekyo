import { factId, type FactId, type Revision } from '@mangekyo/kernel';

export function assertionRevision(value: unknown): Revision {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647)
    throw new Error('记忆来源版本无效。');
  return value as Revision;
}

export function assertionId(value: unknown): FactId {
  if (typeof value !== 'string') throw new Error('记忆标识无效。');
  return factId(value);
}
