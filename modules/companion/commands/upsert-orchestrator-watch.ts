import { defineCommand, factId, isFactNotFound, type FactWrite, type Revision } from '@mangekyo/kernel';
import {
  orchestratorWatchType, parseUpsertOrchestratorWatchInput, serializeOrchestratorWatch, upsertOrchestratorWatchCommand,
} from '../views/orchestrator-watch.ts';
import { researchPurpose } from '../views/research.ts';

class WatchInputError extends Error {}

export default defineCommand({
  type: upsertOrchestratorWatchCommand,
  destructive: false,
  schema: { parse: parseUpsertOrchestratorWatchInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const value = serializeOrchestratorWatch({
      dedupKey: input.dedupKey,
      trigger: input.trigger,
      ...(input.fireAtMs !== undefined ? { fireAtMs: input.fireAtMs } : {}),
      expiresAtMs: input.expiresAtMs,
      status: 'pending',
      rationale: input.rationale,
      watchVersion: 1,
    });
    let existingRev: Revision | null = null;
    try {
      const fact = await ctx.read.fact(factId(input.id), { mode: 'following' });
      if (fact.type !== orchestratorWatchType) throw new WatchInputError('观察标识被其他对象占用。');
      existingRev = fact.ref.rev;
    } catch (error) {
      if (!isFactNotFound(error)) throw error;
    }
    if (existingRev === null) {
      return [{
        kind: 'create',
        id: factId(input.id),
        factType: orchestratorWatchType,
        purpose: ['storage', researchPurpose],
        data: value,
      }];
    }
    if (input.existingRev !== existingRev) throw new WatchInputError('观察登记版本已变更。');
    return [{ kind: 'revise', id: factId(input.id), expectedRev: existingRev, data: value }];
  },
});
