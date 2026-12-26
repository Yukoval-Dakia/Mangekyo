import { describe, expect, it, vi } from 'vitest';
import { ProviderTransportFailure, type CompletionTransport } from '@mangekyo/executor-llm-transport';
import { runAgent, type EffectLedgerPort } from './index.ts';
import { agentSpec, mkTool, provider, toolCall, toolRounds } from './test/rounds.ts';

function createMemoryLedger(): EffectLedgerPort {
  const store = new Map<string, string>();
  return {
    async runEffect(req, invoke) {
      const key = `${req.index}:${req.provider}:${req.requestDigest}`;
      const hit = store.get(key);
      if (hit !== undefined) return hit;
      const result = await invoke(`req-${req.index}`);
      store.set(key, result);
      return result;
    },
  };
}

describe('@mangekyo/executor-agent-platform AgentRunner', () => {
  it('supports EffectLedger replay with 0 duplicate provider calls', async () => {
    const ledger = createMemoryLedger();
    const calc = vi.fn(async ({ x }: Record<string, unknown>) => JSON.stringify({ result: Number(x) * 2 }));
    const tool = mkTool('calc', calc, { parameters: { type: 'object', properties: { x: { type: 'number' } } } });
    const spec = agentSpec('temporal-step', [tool], '算 21*2', { toolCallBudget: 1 });
    const { requests, transport } = toolRounds([toolCall('t1', 'calc', { x: 21 })], [
      { prompt_tokens: 10, completion_tokens: 5 }, { prompt_tokens: 20, completion_tokens: 8 },
    ], '结果是 42。');
    const options = { provider, effectLedger: ledger, transport, turnId: 'ledger-replay' };
    const first = await runAgent(spec, null, options);
    const replay = await runAgent(spec, null, options);
    expect(requests[1]!.messages).toContainEqual(expect.objectContaining({ role: 'tool', content: '{"result":42}' }));
    expect(first.state.wrapUpReason).toBe('budget');
    expect(replay.state.messages).toEqual(first.state.messages);
    for (const result of [first, replay]) {
      expect(result).toMatchObject({ output: '结果是 42。', usage: { inputTokens: 30, outputTokens: 13 } });
    }
    expect(requests).toHaveLength(2);
    expect(calc).toHaveBeenCalledOnce();
  });

  it('trips the Doom-Loop fuse after consecutive tool errors across rounds', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('upstream socket reset'));
    const lookup = mkTool('flaky_lookup', execute, {
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    });
    const spec = agentSpec('man226-consecutive-errors', [lookup], '查记录', { maxRounds: 6, toolCallBudget: 12 });
    const { requests, transport } = toolRounds(['e1', 'e2'].map(id => toolCall(id, lookup.name, { id })));
    const res = await runAgent(spec, null, {
      provider: { ...provider, model: 'deepseek-v4.1-flash' }, transport,
      doomLoop: { maxConsecutiveToolErrors: 2, maxTripsBeforeWrapUp: 1 },
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(3);
    expect(requests[2]!.tools).toBeUndefined();
    expect(res.state).toMatchObject({
      doomLoop: { consecutiveToolErrors: 2, tripCount: 1 }, wrapUpReason: 'doom_loop', toolsEnabled: false,
    });
  });

  const failErr = (msg: string, s?: number) => () => {
    throw s ? new ProviderTransportFailure('provider_unavailable', msg, s) : new Error(msg);
  };
  it.each([
    ['400-en', false, () => ({ rejectedHttpStatus: 400, rejectedReason: 'bad tools' }), 2, true],
    ['400-empty', false, () => ({ rejectedHttpStatus: 400, rejectedReason: '' }), 2, true],
    ['400-auth', false, () => ({ rejectedHttpStatus: 400, fatalKind: 'auth' as const }), 1, false],
    ['500-fake-400', false, failErr('HTTP 400', 500), 1, false],
    ['raw-fake-400', false, failErr('HTTP 400 fake'), 1, false],
    ['mid-503-fake-400', true, failErr('HTTP 400', 503), 3, true],
    ['mid-raw-fake-503', true, failErr('HTTP 503 fake'), 2, false],
  ])('MAN-622 · 工具降级与重试按可信状态码一致 (%s)', async (_l, withTool, fail, callsExpected, ok) => {
    const tool = mkTool('t', async () => '{}', { parameters: { type: 'object' } });
    const spec = agentSpec('man622', [tool], 'q', { maxRounds: 4, toolCallBudget: 2 });
    const transport = vi.fn<CompletionTransport>().mockResolvedValue({ model: 'm', content: 'ok' });
    if (withTool) transport.mockResolvedValueOnce({ model: 'm', toolCalls: [toolCall('c1', 't')] });
    transport.mockImplementationOnce(async () => fail());
    const run = runAgent(spec, null, { provider: { ...provider, model: 'm' }, transport });
    if (ok) expect((await run).output).toBe('ok'); else await expect(run).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(callsExpected);
  });
});
