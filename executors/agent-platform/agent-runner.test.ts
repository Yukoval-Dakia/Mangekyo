import { describe, expect, it } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import { runAgent, ToolRegistry, type AgentSpec, type EffectLedgerPort } from './index.ts';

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
    let providerCalls = 0;
    let toolCalls = 0;

    const tools = new ToolRegistry({
      specs: [{
        name: 'calc',
        description: 'compute',
        parameters: { type: 'object', properties: { x: { type: 'number' } } },
        access: 'serial',
        label: '计算',
        execute: async args => {
          toolCalls += 1;
          return JSON.stringify({ result: Number(args.x) * 2 });
        },
      }],
    });

    const transport: CompletionTransport = async (_ep, body) => {
      providerCalls += 1;
      const parsed = JSON.parse(body) as { messages: Array<{ role: string }> };
      if (!parsed.messages.some(m => m.role === 'tool')) {
        return {
          model: 'auto/deepseek-v4.1-flash',
          usage: { prompt_tokens: 10, completion_tokens: 5 },
          toolCalls: [{ id: 't1', type: 'function', function: { name: 'calc', arguments: '{"x":21}' } }],
        };
      }
      return {
        model: 'auto/deepseek-v4.1-flash',
        usage: { prompt_tokens: 20, completion_tokens: 8 },
        content: '结果是 42。',
      };
    };

    const spec: AgentSpec<string, string> = {
      id: 'temporal-step', toolCallBudget: 1,
      buildInitialMessages: q => [{ role: 'user', content: q }],
      tools: () => tools,
      finalize: s => s.lastText,
    };

    const options = {
      provider: { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' },
      effectLedger: ledger, transport, turnId: 'ledger-replay',
    };
    const first = await runAgent(spec, '算 21*2', options);
    const replay = await runAgent(spec, '算 21*2', options);
    expect(first.state.wrapUpReason).toBe('budget');
    expect(replay.output).toBe(first.output);
    expect(replay.state.messages).toEqual(first.state.messages);
    expect(replay.usage.inputTokens).toBe(30);
    expect(providerCalls).toBe(2);
    expect(toolCalls).toBe(1);
  });
});
