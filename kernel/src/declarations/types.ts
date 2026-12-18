import type { Json } from '../../../packages/contracts/primitives.ts';
import type { FactId, Revision } from './ids.ts';

export type {
  CommandContext, CommandInput, CommandReceipt, DerivationSnapshot, EffectReceipt, EffectRequest,
  FactReadOptions, FactRef, FactSnapshot, GatherContext, GatherInput, Json, JsonObject, Outcome,
  RangeSnapshot, ReadContext, SlotRef, ValueSchema, Waiting, WaitTarget,
} from '../../../packages/contracts/primitives.ts';

export type FactWrite =
  | Readonly<{
    kind: 'create'; id: FactId; factType: string; data: Json;
    purpose?: readonly string[]; sticky?: true; recreateIfRetracted?: true;
  }>
  | Readonly<{ kind: 'correct'; id: FactId; expectedRev: Revision; data: Json; sticky?: boolean }>
  | Readonly<{ kind: 'restore'; id: FactId; expectedRev: Revision; data: Json; purpose: readonly string[]; sticky: boolean }>
  | Readonly<{ kind: 'revise'; id: FactId; expectedRev: Revision; data: Json; purpose?: readonly string[] }>
  | Readonly<{ kind: 'retract'; id: FactId; expectedRev: Revision }>
  | Readonly<{ kind: 'set_purpose'; id: FactId; expectedRev: Revision; purpose: readonly string[]; scopedPurpose?: string }>;
