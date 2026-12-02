import { expect, it } from 'vitest';
import { runCompanionTurn, type TeachingActivity } from './index.ts';
import { learningHostDefinitions } from './learning-tools.ts';
import { createLearningTurn } from './learning-turn.ts';
import { runStudyAgent } from './study-agent.ts';
import { studyToolResults } from './study-tool-results.ts';
import { deps, mockChat, mockSettings, model, providerModel, responseFrame, sseResponse, stubCompanionPorts, watchFetch } from './test/chat.ts';
import { teachCompanionMarker, teachCompanionPrompt } from './prompt.ts';
import { executeCompanionTurn } from './turn-companion.ts';
import type { GuardableTurn } from './turn-context.ts';
import { createTurnWitnessLedger } from './turn-witness.ts';

const settings = mockSettings();
type Turn = GuardableTurn & { readonly classroom?: { readonly mode: string } };

it('streams visible deltas without requiring onProgress and holds split private tags', async () => {
  for (const [body, message, expected] of [
    [responseFrame({ content: '先看' }, providerModel) + responseFrame({ content: '条件。' }, providerModel, 'stop') + 'data: [DONE]\n\n', '先看条件。', ['先看', '条件。']],
    [responseFrame({ content: '<th' }) + responseFrame({ content: 'ink>秘密</th' }) + responseFrame({ content: 'ink>正式回复' }, providerModel, 'stop') + 'data: [DONE]\n\n', '正式回复', ['正式回复']],
  ] as const) {
    const deltas: string[] = [];
    watchFetch().mockResolvedValue(sseResponse(body));
    const result = await runCompanionTurn('为什么？', [], undefined, { ...deps, onTextDelta: async d => { deltas.push(d); } });
    expect([result.message, deltas]).toEqual([message, [...expected]]);
  }
});

it('suppresses tool-call round text, signals tool progress, and streams thinking plus tool steps', async () => {
  const workspace = { narrowSaves: true as const, writes: () => [], execute: async () => JSON.stringify({ state: 'done', id: 'page', rev: 1 }) };
  const toolFrame = (title: string) => responseFrame({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'save_page', arguments: JSON.stringify({ title, content: '正文' }) } }] }, providerModel, 'tool_calls') + 'data: [DONE]\n\n';
  const deltas1: string[] = [], r1 = [sseResponse(toolFrame('页')), sseResponse(responseFrame({ content: '已保存。' }, providerModel, 'stop') + 'data: [DONE]\n\n')];
  watchFetch().mockImplementation(async () => r1.shift()!);
  expect((await runStudyAgent([{ role: 'user', content: '保存一页。' }], { ...deps, onTextDelta: async d => { deltas1.push(d); }, tools: { workspace } }, true)).message).toBe('已保存。');
  expect(deltas1).toEqual(['已保存。']);

  const deltas2: string[] = [], phases: string[] = [], activities: TeachingActivity[] = [];
  const r2 = [
    sseResponse(responseFrame({ reasoning_content: '先核对讲义内容' }, providerModel) + responseFrame({ content: '我先查一下记录' }, providerModel) + toolFrame('牛顿定律')),
    sseResponse(responseFrame({ content: '最终回答。' }, providerModel, 'stop') + 'data: [DONE]\n\n'),
  ];
  watchFetch().mockImplementation(async () => r2.shift()!);
  const res = await runStudyAgent([{ role: 'user', content: '保存一页。' }], {
    ...deps, onProgress: async p => { phases.push(p.phase); }, onTextDelta: async d => { deltas2.push(d); }, onActivity: async a => { activities.push(a); }, tools: { workspace },
  }, true);
  expect([res.message, deltas2.at(-1)]).toEqual(['最终回答。', '最终回答。']);
  expect(phases).toContain('checking');
  expect(activities.some(a => a.kind === 'thinking' && a.delta.includes('先核对讲义内容'))).toBe(true);
  expect(activities.some(a => a.kind === 'tool' && a.step.name === 'save_page' && a.step.label === '整理学习讲义' && a.step.status === 'running')).toBe(true);
  expect(activities.some(a => a.kind === 'tool' && a.step.name === 'save_page' && a.step.summary === '牛顿定律' && a.step.status === 'done' && typeof a.step.durationMs === 'number')).toBe(true);
});

it('exposes mount_artifact as resident and suppresses prepare/guarded companion deltas', async () => {
  const artifact = { type: 'function', function: { name: 'mount_artifact', description: 'mount', parameters: { type: 'object', properties: {} } } };
  const turn = createLearningTurn({
    definitions: learningHostDefinitions(false, ['tutoring'], artifact), execute: async () => ({ ok: true, data: {} }),
    writeKeys: () => [], preparePython: async () => ({ ok: true, values: [] }), authorizeHandles: async () => ({ ok: true }), writes: () => [],
  }, studyToolResults(), deps.runEffect, model);
  expect(turn.resident.map(t => t.function.name)).toContain('mount_artifact');
  expect(turn.discoverable.map(t => t.function.name)).not.toContain('mount_artifact');

  const prepareDeltas: string[] = [];
  mockChat(() => JSON.stringify({ title: '主题', lesson: '讲义', questions: [{ prompt: '一？', answer: '一' }, { prompt: '二？', answer: '二' }] }));
  await runCompanionTurn('备一课。', [], '材料。', { ...deps, onTextDelta: async d => { prepareDeltas.push(d); } }, true);
  expect(prepareDeltas).toEqual([]);

  const base = { baseUrl: settings.baseUrl, model, caseId: 'companion', sessionId: 'session', parentId: null };
  for (const submission of [
    { ...base, answer: '开课', classroom: { mode: 'start' } },
    { ...base, answer: '继续', workspaceRevision: 'workspace' },
    { ...base, answer: teachCompanionMarker + '合力为零时速度不变', workspaceRevision: 'workspace' },
  ] satisfies readonly Turn[]) {
    const deltas: string[] = [];
    mockChat(body => {
      const system = body.messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
      if (submission.answer.startsWith(teachCompanionMarker)) {
        expect(system).toContain(teachCompanionPrompt);
        expect(system).toMatch(/绝不假装自己真的相信错误说法.*independent_check.*independent_transfer.*讲解本身不给掌握度记分/s);
      } else expect(system).not.toContain(teachCompanionPrompt);
      return 'classroom' in submission && submission.classroom ? JSON.stringify({ message: '开课正文。', steps: ['一', '二'] }) : '不能转发。';
    });
    await executeCompanionTurn({
      slotKey: 'slot', slotType: 'reply', submission, learningV1: false, settings, grants: [], mcpServers: [], memoryId: 'memory',
      ridingLesson: { title: '课', distanceKm: 1, movingMinutes: 1, stoppedMinutes: 1 }, averageSpeed: () => 1,
      onProgress: async () => {}, onTextDelta: async d => { deltas.push(d); }, runEffect: (step, invoke) => invoke(String(step.index)),
      ledger: createTurnWitnessLedger({ slotType: 'reply', toInput: w => ({ kind: 'fact', id: w.id, rev: w.rev, accessEpoch: w.epoch, mode: 'following' }), proofKey: w => w.id, canonicalKey: i => i.kind === 'fact' ? i.id : JSON.stringify(i) }),
    }, stubCompanionPorts() as never);
    expect(deltas).toEqual([]);
  }
});
