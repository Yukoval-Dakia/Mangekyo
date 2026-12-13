import type { GatherContext } from '@mangekyo/kernel';
import type { WitnessRef } from '../../views/intervention-lift.ts';
import { openWitness, witnessIdentity } from '../../views/memory-evidence.ts';

const LIFT_PURPOSE = 'background-research';

export function liftWitnessReader(ctx: GatherContext) {
  const opened = new Map<string, Awaited<ReturnType<typeof openWitness>>>();
  return async (ref: WitnessRef | undefined, allowed?: readonly string[], errMsg = '对账见证类型不符。') => {
    if (!ref) return;
    const key = witnessIdentity(ref);
    const witness = opened.get(key) ?? (await openWitness(ctx.read, ref, LIFT_PURPOSE));
    opened.set(key, witness);
    if (allowed && !allowed.includes(witness.type)) throw new Error(errMsg);
  };
}
