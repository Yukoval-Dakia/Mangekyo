import { defineDeriver, type GatherContext } from '@mangekyo/kernel';
import { evaluateRetention, forecastType, readAnyRetentionMethod, type RetentionInput } from '../views/retention.ts';

export default defineDeriver({
  name: 'learner/retention-forecast',
  version: '1',
  slot: forecastType,
  // The activity adapter gathers comparable, authorized observations in this snapshot.
  gather(ctx, read: (ctx: GatherContext) => Promise<Omit<RetentionInput, 'observedThrough'> & { method?: string }>) {
    return read(ctx).then(input => ({
      kind: 'input', data: { ...input, observedThrough: ctx.snapshotTick }, effects: [],
    }));
  },
  // Older sealed jobs predate method selection. New jobs bind the selected
  // version at enqueue; the executor handles Python via evaluateFrozenRetention.
  derive({ method = 'last-independent-result@1', ...input }) {
    const algorithm = readAnyRetentionMethod(method);
    if (!algorithm) return { kind: 'unknown', reason: '冻结预测使用了未知的保持方法。' };
    if ('engine' in algorithm) throw new Error('Python retention method requires the sealed Python executor');
    return { kind: 'value', value: evaluateRetention(algorithm, input) };
  },
});
