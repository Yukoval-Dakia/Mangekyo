import type {
  Brand,
  CommandId,
  DerivationId,
  FactId,
  LearnerId,
  Revision,
  Tick,
} from '../../../packages/contracts/primitives.ts';

export type { Brand, CommandId, DerivationId, FactId, LearnerId, Revision, Tick };

function ulid<Id extends string>(value: string, kind: string): Id {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) {
    throw new Error(`${kind} must be a ULID`);
  }
  return value as Id;
}

export function learnerId(value: string): LearnerId {
  return ulid(value, 'Learner ID');
}

export function factId(value: string): FactId {
  return ulid(value, 'Fact ID');
}

export function commandId(value: string): CommandId {
  return ulid(value, 'Command ID');
}

export function derivationId(value: string): DerivationId {
  return ulid(value, 'Derivation ID');
}
