import { factId, type FactId, type Revision } from '@mangekyo/kernel';
import { requireObj } from '../shared/values.ts';

export const crystalRecord = (value: unknown, label: string) => requireObj(value, label + '格式无效。');
export const crystalId = (value: unknown, label: string): FactId => {
  if (typeof value !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) throw new Error(`${label}无效。`);
  return factId(value);
};
export const crystalRevision = (value: unknown, label: string): Revision => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`${label}无效。`);
  return value as Revision;
};
