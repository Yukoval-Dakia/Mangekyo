import type { FactId, ReadContext, Revision } from '@mangekyo/kernel';
import { carePauseValue, pauseScope } from '../facts/care/pause.ts';

export const pauseCare = 'companion.pauseCare';
export const resumeCare = 'companion.resumeCare';
/** Short-lived gate only: never a permanent learner-risk profile, never raw quotes. */
export const carePauseTtlMs = 24 * 60 * 60 * 1000;
const inactiveStatus = Object.freeze({ active: false, scope: pauseScope, expiresAt: null, revision: 0 as Revision });
export const carePauseScope = inactiveStatus.scope;

export type CarePauseStatus = Readonly<{
  active: boolean;
  scope: typeof carePauseScope;
  expiresAt: string | null;
  revision: Revision;
}>;

export async function readCarePause(read: ReadContext, id: FactId, now = Date.now()): Promise<CarePauseStatus> {
  const fact = await read.fact(id, { mode: 'following' }).catch(() => null);
  if (!fact) return inactiveStatus;
  const value = carePauseValue(fact.value);
  return { ...value, active: value.active && Date.parse(value.expiresAt) > now, revision: fact.ref.rev };
}
