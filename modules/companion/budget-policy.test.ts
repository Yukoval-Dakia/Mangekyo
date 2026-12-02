import { describe, expect, it } from 'vitest';
import { classifyBudgetRoute, DEFAULT_BACKGROUND_BUDGET_USD_MICROS, normalizeBudgetPolicy, reserveSubtaskBudgets, summarizeTrackBudget } from './budget-policy.ts';

describe('D07 dual-track budget policy', () => {
  it('defaults unconfigured background cap to 0 USD while allowing unmetered local routes', () => {
    const policy = normalizeBudgetPolicy({ unmeteredRoutes: ['Ollama-Local'] });
    expect([policy.backgroundLimitUsdMicros, policy.activeLimitUsdMicros]).toEqual([DEFAULT_BACKGROUND_BUDGET_USD_MICROS, null]);
    expect([classifyBudgetRoute('local:qwen'), classifyBudgetRoute('ollama-local', policy.unmeteredRoutes), classifyBudgetRoute('deepseek')]).toEqual(['unmetered', 'unmetered', 'metered']);
    const bg = reserveSubtaskBudgets({ policy, track: 'background', effects: [], requests: [{ id: 'paid', reserveUsdMicros: 100, route: 'deepseek' }, { id: 'free', reserveUsdMicros: 500, route: 'local:qwen' }] });
    expect(bg.decisions).toEqual([{ id: 'paid', allowed: false, metering: 'metered', reservedUsdMicros: 0, reason: 'background_budget_unconfigured' }, { id: 'free', allowed: true, metering: 'unmetered', reservedUsdMicros: 0 }]);
  });
  it('retains state=unknown occupancy without zeroing and caps concurrent subtasks by parent and track', () => {
    const policy = normalizeBudgetPolicy({ activeLimitUsdMicros: 500, backgroundLimitUsdMicros: 1000 });
    const effects = [{ track: 'background', state: 'unknown', reservedUsdMicros: 200, actualUsdMicros: 0, route: 'deepseek', rootTaskId: 'p1' }, { track: 'background', state: 'done', reservedUsdMicros: 100, actualUsdMicros: 80, route: 'deepseek', rootTaskId: 'p2' }, { track: 'active', state: 'done', reservedUsdMicros: 400, actualUsdMicros: 400, route: 'deepseek' }] as const;
    expect(summarizeTrackBudget(policy, 'background', effects)).toMatchObject({ settledUsdMicros: 80, heldUsdMicros: 200, unknownUsdMicros: 200, unknownEffectCount: 1, remainingUsdMicros: 720 });
    const res = reserveSubtaskBudgets({ policy, track: 'background', effects, parentLimitUsdMicros: 450, rootTaskId: 'p1', requests: [{ id: 's1', reserveUsdMicros: 150, route: 'deepseek' }, { id: 's2', reserveUsdMicros: 150, route: 'deepseek' }, { id: 's3', reserveUsdMicros: 100, route: 'deterministic' }, { id: 's4', reserveUsdMicros: 80, route: 'deepseek', subtaskLimitUsdMicros: 50 }] });
    expect(res.decisions.map(d => [d.id, d.allowed, d.reservedUsdMicros, d.reason])).toEqual([['s1', true, 150, undefined], ['s2', false, 0, 'parent_cap_exceeded'], ['s3', true, 0, undefined], ['s4', false, 0, 'subtask_cap_exceeded']]);
    expect([res.totalReservedUsdMicros, res.remainingParentUsdMicros, res.remainingTrackUsdMicros, summarizeTrackBudget(policy, 'active', effects).remainingUsdMicros]).toEqual([150, 100, 570, 100]);
  });
});
