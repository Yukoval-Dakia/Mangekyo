import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import {
  orchestratorWatch, orchestratorWatchType, parseResolveOrchestratorWatchInput, resolveOrchestratorWatchCommand, serializeOrchestratorWatch,
} from '../views/orchestrator-watch.ts';

class WatchResolveError extends Error {}

export default defineCommand({
  type: resolveOrchestratorWatchCommand,
  destructive: false,
  schema: { parse: parseResolveOrchestratorWatchInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const fact = await ctx.read.fact(factId(input.id), { mode: 'following' });
    if (fact.type !== orchestratorWatchType) throw new WatchResolveError('对象不是观察登记。');
    if (fact.ref.rev !== input.expectedRev) throw new WatchResolveError('观察登记版本已变更。');
    const current = orchestratorWatch(fact.value);
    if (current.status !== 'pending') throw new WatchResolveError('观察登记已结算。');
    return [{
      kind: 'revise',
      id: factId(input.id),
      expectedRev: input.expectedRev,
      data: serializeOrchestratorWatch({ ...current, status: input.resolution }),
    }];
  },
});
