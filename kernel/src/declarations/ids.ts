import type { Brand, CommandId, DerivationId, FactId, LearnerId, Revision, Tick } from '../../../packages/contracts/primitives.ts';

export type { Brand, CommandId, DerivationId, FactId, LearnerId, Revision, Tick };

function ulid<Id extends string>(value: string, kind: string): Id {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) throw new Error(`${kind} must be a ULID`);
  return value as Id;
}
export const learnerId = (value: string): LearnerId => ulid(value, 'Learner ID');
export const factId = (value: string): FactId => ulid(value, 'Fact ID');
export const commandId = (value: string): CommandId => ulid(value, 'Command ID');
export const derivationId = (value: string): DerivationId => ulid(value, 'Derivation ID');
