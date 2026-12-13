import { requireObj } from '../shared/values.ts';

export const pauseScope = 'nudges_and_paid_background';
export const pauseRecord = (value: unknown) => requireObj(value, '暂停状态格式无效。');

export function pauseInstant(value: unknown): string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new Error('暂停到期时间无效。');
  return new Date(value).toISOString();
}

export function carePauseValue(value: unknown) {
  const { active, scope, expiresAt } = pauseRecord(value);
  if (typeof active !== 'boolean' || scope !== pauseScope) throw new Error('暂停状态格式无效。');
  return { active, scope: pauseScope, expiresAt: pauseInstant(expiresAt) } as const;
}
