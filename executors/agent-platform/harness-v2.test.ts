import { describe, expect, it, vi } from 'vitest';
import { runAgent, runSubagent, ToolRegistry } from './index.ts';

const provider = { baseUrl: 'https://api.example.com/v1', model: 'auto/deepseek-v4.1-flash' };

describe('ADR-0015 AgentHarness v2 & Standard SKILL.md', () => {
  it('validates tool args against JSON Schema, isolates tool exceptions, and trips Doom-Loop fuse', async () => {
    let execCount = 0;
    const tools = new ToolRegistry({
      specs: [
        {
          name: 'lookup',
          description: 'Lookup item',
          parameters: {
            type: 'object',
            properties: { id: { type: 'string', minLength: 2 }, mode: { type: 'string', enum: ['fast', 'full'] } },
            required: ['id'],
            additionalProperties: false,
          },
          access: 'read',
          label: '查询',
          async execute(args) {
            execCount += 1;
            if (args.id === 'boom') throw new Error('upstream socket reset');
            return JSON.stringify({ ok: true, id: args.id });
          },
        },
      ],
    });

    const toolMsgs: Array<Record<string, unknown>> = [];
    let round = 0;
    const res = await runAgent(
      {
        id: 'guard-test',
        maxRounds: 8,
        toolCallBudget: 10,
        buildInitialMessages: () => [{ role: 'user', content: '查记录' }],
        tools: () => tools,
        finalize: s => s.lastText,
      },
      null,
      {
        provider,
        doomLoop: { maxIdenticalCalls: 3 },
        transport: async (_ep, body) => {
          const msgs = (JSON.parse(body) as { messages: Array<{ role: string; content: string }> }).messages;
          const lastTool = msgs.at(-1);
          if (lastTool?.role === 'tool') toolMsgs.push(JSON.parse(lastTool.content));
          round += 1;
          if (round <= 5) {
            const args = round === 1 ? { mode: 'bad' } : { id: round === 2 ? 'boom' : 'same' };
            const call = { name: 'lookup', arguments: JSON.stringify(args) };
            return { model: provider.model, toolCalls: [{ id: String(round), type: 'function', function: call }] };
          }
          return { model: provider.model, content: '已避开死循环并收口。' };
        },
      },
    );

    expect(res.output).toBe('已避开死循环并收口。');
    expect(toolMsgs[0]).toMatchObject({ ok: false, code: 'invalid_args', field: 'id' });
    expect(toolMsgs[1]).toMatchObject({ ok: false, code: 'tool_error', message: expect.stringContaining('upstream socket reset') });
    expect(toolMsgs[4]).toMatchObject({ ok: false, code: 'limit_exceeded', message: expect.stringContaining('防死循环熔断') });
    // c1 rejected by schema (0), c2 executed & threw (1), c3 executed (2), c4 executed (3), c5 blocked by doom-loop before exec (still 3!)
    expect(execCount).toBe(3);
  });

  it('rejects discovery and proxy calls outside the subagent allowlist', async () => {
    const execute = vi.fn(async () => 'private');
    const lookup = { name: 'lookup', description: 'lookup', parameters: {}, access: 'read' as const, label: '查询', execute };
    const parentTools = new ToolRegistry({
      specs: [lookup, { ...lookup, name: 'detail', discoverable: true }],
    });
    const calls = [
      { name: 'find_tools', arguments: '{"query":"detail"}' },
      { name: 'call_discovered_tool', arguments: '{"tool":"detail"}' },
      { name: 'detail', arguments: '{}' },
    ];
    let round = 0;
    const result = await runSubagent({
      id: 'subset', buildInitialMessages: () => [{ role: 'user', content: '查阅' }], finalize: s => s.lastText,
    }, null, {
      provider, parentTools, allowedTools: ['lookup', 'detail'],
      transport: async () => {
        const request = calls[round++];
        return request
          ? { model: provider.model, toolCalls: [{ id: String(round), type: 'function', function: request }] }
          : { model: provider.model, content: '结束' };
      },
    });
    expect(result.state.activeDiscoveredTools).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(result.telemetry.flatMap(r => r.toolCalls.map(t => t.errorCode))).toEqual(Array(3).fill('tool_unavailable'));
  });
});
