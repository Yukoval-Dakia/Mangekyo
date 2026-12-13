import { expect, it, vi } from 'vitest';
import { lintArtifactPedagogy } from '@mangekyo/presentation-runtime';
import { adaptWorkspaceResult, learningHostDefinitions, type LearningTools } from './learning-tools.ts';
import { runCompanionTurn } from './skills/companion-skill.ts';
import { deps, mockChat, toolCall } from './test/chat.ts';
import { presentationTool } from './workspace-tools.ts';

const tool = presentationTool({}, '');
const view = {
  version: 2 as const, id: 'oscillator', revision: 'r1', title: '弹簧振子', fallback: '平衡位置速度最大',
  sections: [{ id: 's', title: '位置', layout: 'stack' as const, nodes: [{
    kind: 'micro_canvas' as const, id: 'diagram', label: '图', fallback: '平衡位置',
    markup: '<svg><text fill="#111">O</text></svg>',
  }] }],
};
const call = (id: string) => toolCall(id, 'mount_artifact', { view });
const question = '请画图解释平衡位置的速度';
const answer = '平衡位置的速度最大。';

it('MAN-277 returns the exact lint location once and shares the hard stop with the discovered alias', async () => {
  const lint = lintArtifactPedagogy(view);
  if (lint.ok) throw new Error('expected a dead color');
  const error = {
    ok: false, code: 'invalid_args', field: 'view', message: lint.error,
    selfHeal: { ...lint.selfHeal, example: '不要回传'.repeat(1000) },
  };
  const execute = vi.fn<LearningTools['execute']>(async name => adaptWorkspaceResult(JSON.stringify(error), name));
  const learningTools: LearningTools = {
    definitions: learningHostDefinitions(false, ['tutoring'], tool), execute, writes: () => [], writeKeys: name => [name],
    preparePython: async () => ({ ok: true, values: [] }), authorizeHandles: async () => ({ ok: true }),
  };
  mockChat((body, round) => {
    const replies = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    if (round === 0) return [call('first'), toolCall('discover', 'find_tools', { query: 'manage_activity' })];
    if (round === 1) {
      expect(replies[0]).toMatchObject({ ok: false, selfHeal: lint.selfHeal, retryable: true, mountFailures: 1 });
      expect(JSON.stringify(replies[0])).not.toMatch(/不要回传|next/);
      const alias = toolCall('alias', 'call_discovered_tool', { tool: 'manage_activity', arguments: { action: 'mount_artifact', view } });
      return [call('second'), alias, call('third')];
    }
    const names = body.tools.map(t => t.function.name);
    expect(names).not.toContain('mount_artifact');
    expect(names).toContain('run_sandbox');
    for (const result of replies.slice(2)) {
      expect(result).toMatchObject({ ok: false, retryable: false, mountFailures: 2, message: expect.stringMatching(/禁止重试.*纯文字.*mkx/) });
      expect(result).not.toHaveProperty('next');
    }
    return answer;
  });
  const result = await runCompanionTurn(question, [], undefined, { ...deps, learningTools, mkxCanary: true });
  expect(result.message).toBe(answer);
  expect(result.trace).toContain('图解挂载已停止重试');
  expect(execute).toHaveBeenCalledTimes(2);
});

it('MAN-277 counts schema failures before dispatch and suppresses mkx advice when disabled', async () => {
  const execute = vi.fn(async () => JSON.stringify({ state: 'rejected' }));
  const workspace = { presentationTool: tool, writes: () => [], execute };
  mockChat((body, round) => {
    if (!round) return [toolCall('missing', 'mount_artifact', {}), call('rejected'), call('blocked')];
    const results = body.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    expect(results[0]).toMatchObject({
      code: 'invalid_args', mountFailures: 1, selfHeal: { path: expect.stringContaining('view'), rule: expect.any(String) },
    });
    expect(results[1]).toMatchObject({ retryable: false, mountFailures: 2 });
    expect(results[2].message).toContain('禁止重试');
    expect(JSON.stringify(results)).not.toContain('mkx');
    return answer;
  });
  await runCompanionTurn(question, [], undefined, { ...deps, tools: { workspace }, mkxCanary: false });
  expect(execute).toHaveBeenCalledTimes(1);
});

it('只保留本轮成功挂载的图解，未挂载标记不进入正文、流和效果回执', async () => {
  const ghost = '[[artifact:double-rail]]';
  const real = '[[artifact:oscillator]]';
  const workspace = {
    presentationTool: tool, writes: () => [], execute: async () => JSON.stringify({ state: 'done', mountId: 'mount1' }),
  };
  mockChat((_, round) => !round ? [call('diagram')] : answer + ghost + real);
  const chunks: string[] = [], effects: string[] = [];
  const result = await runCompanionTurn(question, [], undefined, {
    ...deps, tools: { workspace }, onTextDelta: delta => { chunks.push(delta); },
    runEffect: async (step, invoke) => {
      const value = await invoke(String(step.index));
      effects.push(value);
      return value;
    },
  });
  expect(result.message).toBe(answer + real);
  expect(chunks.join('')).toBe(answer + real);
  expect(effects.join('')).not.toContain(ghost);
  mockChat(() => answer + ghost + real);
  expect((await runCompanionTurn(question, [], undefined, deps)).message).toBe(answer);
});
