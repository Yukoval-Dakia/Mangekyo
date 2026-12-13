import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { isNonEmptyStr, optionalRev, requireObj, toJson } from '../facts/shared/values.ts';
import { orchestratorWatch, orchestratorWatchType, resolveOrchestratorWatchCommand, type OrchestratorWatch } from '../views/orchestrator-watch.ts';

function parseResolveOrchestratorWatchInput(value: unknown) {
  const raw = requireObj(value, '观察结算指令格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  if (!id) throw new Error('观察结算缺少对象。');
  const expectedRev = optionalRev(raw.expectedRev);
  if (expectedRev === undefined) throw new Error('观察结算缺少版本。');
  if (raw.resolution !== 'fired' && raw.resolution !== 'cancelled') throw new Error('观察结算状态无效。');
  return { id, expectedRev, resolution: raw.resolution } as const;
}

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
      data: toJson<OrchestratorWatch>({ ...current, status: input.resolution }),
    }];
  },
});
