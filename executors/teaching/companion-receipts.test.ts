import { expect, it } from 'vitest';
import { factId, type Tick } from '@mangekyo/kernel';
import { learningHostDefinitions, toolFailure } from './learning-tools.ts';
import { executeCompanionTurn, runCompanionTurn } from './skills/companion-skill.ts';
import { deps, mockChat, mockSettings, responseFrame, sseResponse, stubCompanionPorts, toolCall, watchFetch } from './test/chat.ts';
import { createTurnWitnessLedger } from './turn-witness.ts';

const draft = 'propose_standing_directive';
const answer = '请记住我喜欢先画图，以后交卷也帮我复核。';
const claim = '草案已起草，等你确认。化学那条已记住。';
const noDraft = '本轮尚未生成嘱托草案。';
const noMemory = '化学那条尚未写入长期记忆。';

it.each([
  ['none', noDraft + noMemory],
  ['failed', noDraft + noMemory],
  ['draft', '草案已起草，等你确认。' + noMemory],
  ['memory', noDraft + '化学那条已记住。'],
  ['uncommitted', noDraft + noMemory],
  ['both', claim],
] as const)('MAN-287 分别核对本轮嘱托草案与记忆提交回执（%s）', async (mode, expected) => {
  const offer = mode !== 'none';
  const save = ['memory', 'both', 'uncommitted', 'failed'].includes(mode);
  const settings = mockSettings();
  const slotKey = factId('28C93C39D892857746F46BACEB');
  const slotType = 'activity.teachingFeedback';
  const ledger = createTurnWitnessLedger({
    slotType, proofKey: w => w.id, canonicalKey: JSON.stringify,
    toInput: w => ({ kind: 'fact', id: factId(w.id), rev: w.rev, accessEpoch: w.epoch as Tick, mode: 'following' }),
  });
  ledger.trackFact(slotKey, { ref: { id: slotKey, rev: 1 }, accessEpoch: '0' as Tick });
  mockChat((body, round) => {
    const list = body.messages.find(m => m.role === 'system' && m.content.includes('find_tools 都是本轮常驻工具'));
    expect(list?.content.includes(draft)).toBe(offer);
    expect(body.tools.some(t => t.function.name === draft)).toBe(offer);
    if (round || !offer) return claim;
    const calls = [];
    if (mode === 'draft' || mode === 'both' || mode === 'failed') {
      calls.push(toolCall('draft', draft, { kind: mode === 'failed' ? 'any_delta' : 'paper_returned', text: '复核错因' }));
    }
    if (save) calls.push(toolCall('save', 'save_belief', {
      category: 'directive', action: 'remember', kind: 'preference', quote_excerpt: '我喜欢先画图',
    }));
    return calls;
  });
  const ports = stubCompanionPorts();
  let pending = false;
  const feedback = await executeCompanionTurn({
    slotKey, slotType, ledger, memoryTurn: slotKey, learningV1: true, settings, grants: [], mcpServers: [], allowDirectiveDraft: offer,
    submission: {
      caseId: 'companion', agentVersion: 2, workspaceRevision: 'w', answer,
      sessionId: slotKey, model: settings.model, baseUrl: settings.baseUrl,
    },
    ridingLesson: { title: '', distanceKm: 0, movingMinutes: 0, stoppedMinutes: 0 }, averageSpeed: () => 0,
    onProgress: async () => {}, runEffect: deps.runEffect,
  }, {
    ...ports,
    assembleContext: async () => ({
      version: 1, surface: 'copilot', privacyProfile: 'standard', digest: 'c', totalEstimatedTokens: 0,
      omissions: [], watermark: [], staleFallbackUsed: false, blocks: [], witnesses: [],
    }),
    openWorkspace: () => ({
      ...ports.openWorkspace(), publishedFormalArtifact: () => false,
      basis: () => [{ id: slotKey, rev: 1, epoch: '0', type: 'activity.studyTurn', mode: 'following' as const }],
    }),
    openTurnMemory: () => ({
      execute: async () => '{}', onDelivered: () => {}, hasPending: () => pending, used: () => pending,
      commit: async () => pending && mode !== 'uncommitted' ? [{ id: 'memory' }] : [],
    }),
    openLearningTools: () => ({
      definitions: learningHostDefinitions(false, ['tutoring']),
      execute: async name => {
        expect(name).toBe('save_belief');
        if (mode === 'failed') return toolFailure('invalid_args', '缺少原话', { tool: 'save_belief', args: {} });
        pending = true;
        return { ok: true, data: { status: 'pending' } };
      },
      writeKeys: () => [], preparePython: async () => ({ ok: true, values: [] }),
      authorizeHandles: async () => ({ ok: true }), writes: () => [],
    }),
  });
  expect(feedback.message).toBe(expected);
  expect(feedback.workspaceBasis).toBeUndefined();
  expect(Boolean(feedback.standingDirectiveDraft)).toBe(mode === 'draft' || mode === 'both');
  expect(Boolean(feedback.writes?.length)).toBe(mode === 'memory' || mode === 'both');
});

it.each([
  ['已为你起草嘱托。已记住这条。', noDraft + '本轮尚未写入长期记忆。'],
  ['我已经帮你起草了长期嘱托。', noDraft],
  ['已保存嘱托。已保存偏好。', noDraft + '本轮尚未写入长期记忆。'],
  ['要不要起草嘱托？可以先讨论偏好。', undefined],
  ['你说的「已记住」指什么？我还没有保存。', undefined],
  ['已保存偏好？示例是 `已记住这条`。', undefined],
] as const)('MAN-287 普通讨论与写入状态分开处理（%s）', async (text, expected) => {
  const deltas: string[] = [];
  mockChat(() => text);
  const result = await runCompanionTurn(answer, [], undefined, { ...deps, onTextDelta: d => { deltas.push(d); } });
  expect(result.message).toBe(expected ?? text);
  expect(deltas.join('')).toBe(result.message);
});

it('MAN-287 分片到达的空回执承诺不会抢先显示', async () => {
  const deltas: string[] = [];
  const progress: string[] = [];
  const raw = '先检查系数。**草案已起草**，等你确认。化学那条已记住。';
  watchFetch().mockResolvedValue(sseResponse(
    Array.from(raw, content => responseFrame({ content })).join('') + responseFrame({}, undefined, 'stop') + 'data: [DONE]\n\n',
  ));
  const result = await runCompanionTurn(answer, [], undefined, {
    ...deps, onTextDelta: d => { deltas.push(d); },
    onProgress: async p => { if (p.phase === 'replying') progress.push(p.message); },
  });
  expect(result.message).toBe('先检查系数。' + noDraft + noMemory);
  expect(deltas.join('')).toBe(result.message);
  expect(progress.every(part => result.message.startsWith(part))).toBe(true);
});
