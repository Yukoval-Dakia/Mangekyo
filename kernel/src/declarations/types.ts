import type { FactId, Revision } from './ids.ts';
import type { Json } from '../../../packages/contracts/primitives.ts';

export type {
  CommandContext,
  CommandInput,
  CommandReceipt,
  DerivationSnapshot,
  EffectReceipt,
  EffectRequest,
  FactReadOptions,
  FactRef,
  FactSnapshot,
  GatherContext,
  GatherInput,
  Json,
  JsonObject,
  Outcome,
  RangeSnapshot,
  ReadContext,
  SlotRef,
  ValueSchema,
  WaitTarget,
  Waiting,
} from '../../../packages/contracts/primitives.ts';

export type FactWrite =
  | {
    readonly kind: 'create';
    readonly id: FactId;
    readonly factType: string;
    readonly data: Json;
    readonly purpose?: readonly string[];
    readonly sticky?: true;
    readonly recreateIfRetracted?: true;
  }
  | {
    readonly kind: 'correct';
    readonly id: FactId;
    readonly expectedRev: Revision;
    readonly data: Json;
    readonly sticky?: boolean;
  }
  | {
    readonly kind: 'revise';
    readonly id: FactId;
    readonly expectedRev: Revision;
    readonly data: Json;
  }
  | { readonly kind: 'retract'; readonly id: FactId; readonly expectedRev: Revision }
  | {
    readonly kind: 'set_purpose';
    readonly id: FactId;
    readonly expectedRev: Revision;
    readonly purpose: readonly string[];
    readonly scopedPurpose?: string;
  };
