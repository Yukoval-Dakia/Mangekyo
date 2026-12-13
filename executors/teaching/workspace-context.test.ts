import { expect, it } from 'vitest';
import { createToolResultArchive } from '@mangekyo/executor-agent-platform';
import { buildCompanionTurnMessages } from './companion-tools.ts';
import { projectWorkspaceContext, type StudyMessage } from './workspace-context.ts';
import {toolCall} from './test/chat.ts';

it('buildCompanionTurnMessages preserves static systemMessages[0] (B0/B1/B2/B5) and dynamic B4 from assembledContext', () => {
  const messages = buildCompanionTurnMessages('帮我讲牛顿定律', [], undefined, {
    provider: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', protocol: 'openai' },
    runEffect: async (_s, fn) => fn('step'),
    assembledContext: {
      version: 1, surface: 'classroom_advance', privacyProfile: 'standard', totalEstimatedTokens: 50,
      watermark: [], staleFallbackUsed: false, omissions: [], witnesses: [], digest: 'h',
      blocks: [
        { id: 'B0', cache: 'static', provenance: 'learner_declared', estimatedTokens: 10, items: [], renderedText: '禁止直接给答案' },
        { id: 'B2', cache: 'static', provenance: 'learner_declared', estimatedTokens: 10, items: [], renderedText: '讲解多举反例' },
        { id: 'B5', cache: 'static', provenance: 'system_inferred', estimatedTokens: 10, items: [], renderedText: '先画受力图' },
        { id: 'B4', cache: 'dynamic', provenance: 'learner_declared', estimatedTokens: 10, items: [], renderedText: '当前题目 q1' },
      ],
    },
  }, false);
  const sysText = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  expect(sysText).toContain('禁止直接给答案');
  expect(sysText).toContain('讲解多举反例');
  expect(sysText).toContain('先画受力图');
  expect(sysText).toContain('当前题目 q1');
});

it('bounds large Python and Exa results while keeping tool pairs and the newest result', () => {
  const results = createToolResultArchive(), previews = new WeakMap();
  const result = (name: string, output: string, step: number) => {
    const {content, preview} = results.publish(name, step, output, 800, name === 'run_sandbox' ? 'calc' : 'res');
    const message = {role:'tool' as const, tool_call_id:name, content};
    previews.set(message, preview);
    return message;
  };
  const user = { role: 'user', content: 'u'.repeat(22000) } as const;
  const earlier = { role: 'assistant', tool_calls: [toolCall('run_sandbox', 'run_sandbox', {}), toolCall('exa_search',
    'exa_search', {})], content: null,
    providerTurn: { protocol: 'anthropic', content: [{ type: 'thinking', signature: 'fixture' }] } } satisfies StudyMessage;
  const current = { role: 'assistant', tool_calls: [toolCall('read_workspace', 'read_workspace', {})], content: null } satisfies StudyMessage;
  const large = 'text read '.repeat(1150);
  const latest = result('read_workspace', large, 5);
  const messages = [user, earlier, result('run_sandbox', large, 1), result('exa_search', large, 2), current, latest];
  const projected = projectWorkspaceContext(messages, previews);
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(48 * 1024);
  expect(projected.slice(1)).toMatchObject([earlier, { tool_call_id: 'run_sandbox' }, { tool_call_id: 'exa_search' }, current, latest]);
  expect(projected[1]).toBe(earlier);
  const {handle} = JSON.parse(projected[2]!.content!);
  expect(handle).toMatch(/^@calc_/);
  expect(results.handle(handle)?.value).toBe(large);
  expect(JSON.parse(createToolResultArchive().open({handle}).content).code).toBe('not_found');
});
