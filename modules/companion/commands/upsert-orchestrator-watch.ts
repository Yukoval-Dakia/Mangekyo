import { defineCommand, factId, type FactWrite } from '@mangekyo/kernel';
import { readForCreation } from './research/current-fact.ts';
import { parseWatchCore } from '../facts/research/watch.ts';
import { researchPurpose } from '../views/research.ts';
import { isNonEmptyStr, optionalRev, requireObj, toJson } from '../facts/shared/values.ts';
import { orchestratorWatchType, upsertOrchestratorWatchCommand, type OrchestratorWatch } from '../views/orchestrator-watch.ts';

function parseUpsertOrchestratorWatchInput(value: unknown) {
  const raw = requireObj(value, '观察登记指令格式无效。');
  const id = isNonEmptyStr(raw.id) ? raw.id.trim() : '';
  if (!id) throw new Error('观察登记缺少稳定标识。');
  const existingRev = optionalRev(raw.existingRev);
  return { id, ...parseWatchCore(raw), ...(existingRev !== undefined ? { existingRev } : {}) };
}

class WatchInputError extends Error {}

export default defineCommand({
  type: upsertOrchestratorWatchCommand,
  destructive: false,
  schema: { parse: parseUpsertOrchestratorWatchInput },
  async write(ctx, input): Promise<readonly FactWrite[]> {
    const value = toJson<OrchestratorWatch>({
      dedupKey: input.dedupKey,
      trigger: input.trigger,
      ...(input.fireAtMs !== undefined ? { fireAtMs: input.fireAtMs } : {}),
      expiresAtMs: input.expiresAtMs,
      status: 'pending',
      rationale: input.rationale,
      watchVersion: 1,
    });
    const id = factId(input.id);
    const fact = await readForCreation(ctx.read, id);
    if (!fact) {
      return [{ kind: 'create', id, factType: orchestratorWatchType, purpose: ['storage', researchPurpose], data: value }];
    }
    if (fact.type !== orchestratorWatchType) throw new WatchInputError('观察标识被其他对象占用。');
    if (input.existingRev !== fact.ref.rev) throw new WatchInputError('观察登记版本已变更。');
    return [{ kind: 'revise', id, expectedRev: fact.ref.rev, data: value }];
  },
});
