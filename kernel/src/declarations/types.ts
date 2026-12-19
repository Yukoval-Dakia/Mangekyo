import type { FactReadOptions, FactSnapshot, Json, ReadContext } from '../../../packages/contracts/primitives.ts';
import type { FactId, Revision, Tick } from './ids.ts';
import type { ContextPurpose } from '../learner-context-contract.ts';

export type {
  CommandContext, CommandInput, CommandReceipt, DerivationSnapshot, EffectReceipt, EffectRequest,
  FactReadOptions, FactRef, FactSnapshot, GatherContext, GatherInput, Json, JsonObject, Outcome,
  RangeSnapshot, ReadContext, SlotRef, ValueSchema, Waiting, WaitTarget,
} from '../../../packages/contracts/primitives.ts';

export const authorizedReadBrand = Symbol('AuthorizedReadContext');
export type ReadPurpose = ContextPurpose | 'workbook-assessment';
export type AuthorizedFactOptions =
  | Extract<FactReadOptions, { mode: 'following' }>
  | (Extract<FactReadOptions, { mode: 'pinned' }> & { readonly allowPureGrantContinuation?: boolean });

export interface AuthorizedReadContext<P extends ReadPurpose = ReadPurpose> extends ReadContext {
  readonly [authorizedReadBrand]: true;
  readonly purpose: P;
  readonly authEpochTick: Tick;
  readonly recipient: 'learner' | 'model' | 'external';
  fact<Value = Json>(id: FactId, options: AuthorizedFactOptions): Promise<FactSnapshot<Value>>;
}

export type FactWrite =
  | Readonly<{
    kind: 'create'; id: FactId; factType: string; data: Json;
    purpose?: readonly string[]; sticky?: true; recreateIfRetracted?: true;
  }>
  | Readonly<{ kind: 'correct'; id: FactId; expectedRev: Revision; data: Json; sticky?: boolean }>
  | Readonly<{ kind: 'restore'; id: FactId; expectedRev: Revision; data: Json; purpose: readonly string[]; sticky: boolean }>
  | Readonly<{ kind: 'revise'; id: FactId; expectedRev: Revision; data: Json }>
  | Readonly<{ kind: 'retract'; id: FactId; expectedRev: Revision }>
  | Readonly<{ kind: 'set_purpose'; id: FactId; expectedRev: Revision; purpose: readonly string[]; scopedPurpose?: string }>;
