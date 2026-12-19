import { defineDeriver, factId, type GatherContext } from '@mangekyo/kernel';
import {
  collectMisconceptionState, misconceptionStateType, type MisconceptionStateValue,
} from '../views/misconception-state.ts';

export default defineDeriver<{ patternId: string }, { state: MisconceptionStateValue | null }, MisconceptionStateValue>({
  name: 'learner/misconception-state',
  version: '1',
  slot: misconceptionStateType,
  async gather(ctx: GatherContext, key: { patternId: string }) {
    const collected = await collectMisconceptionState(ctx.read, ctx.learner, factId(key.patternId), ctx.snapshotTick);
    return { kind: 'input', data: { state: collected.ok ? collected.value : null }, effects: [] };
  },
  derive(input) {
    return input.state ? { kind: 'value', value: input.state } : { kind: 'unknown', reason: 'misconception-state-unavailable' };
  },
});
