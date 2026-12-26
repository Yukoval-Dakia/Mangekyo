import { expect, it, vi } from 'vitest';
import { factId, type Tick } from '@mangekyo/kernel';
import { learningHostDefinitions } from './learning-tools.ts';
import { presentationTool } from './workspace-tools.ts';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { buildFallbackMasterFirst30s } from './skills/master-teacher-craft.ts';
import {
  bodyOf, deps, mockChat, mockSettings, responseFrame, sseResponse,
  stubCompanionPorts, toolCall, turnLedger, watchFetch,
} from './test/chat.ts';

it('MAN-409 requires both the problem and its explanation and preserves the full comparison', () => {
  const prompt = '沿负方向移动 6 米，历时 2 秒。';
  const explanation = '位移为 −6 米。'.repeat(60) + '速度为 −3 米每秒。';
  for (const input of [{ prompt }, { prompt, rubric: '写出方向', explanation: ' ' }, { prompt: ' ', explanation }]) {
    expect(buildFallbackMasterFirst30s(input), JSON.stringify(input)).toBeUndefined();
  }
  expect(buildFallbackMasterFirst30s({ prompt, explanation })).toEqual({ source: 'explanation', prompt, explanation });
});

it('MAN-669 sends both blind choices in order with their original revisions', async () => {
  const settings = mockSettings();
  const blindEvidence = JSON.stringify({ discrimination: [
    { questionId: 'q1', questionRev: 3, conceptId: 'c1', prompt: '甲' },
    { questionId: 'q2', questionRev: 7, conceptId: 'c2', prompt: '乙' },
  ] });
  const request = mockChat(() => 'ok');
  await executeCompanionTurn({
    slotKey: 't', slotType: 'reply', ledger: turnLedger(), settings, blindEvidence,
    learningV1: false, grants: [], mcpServers: [], onProgress: async () => {}, runEffect: deps.runEffect,
    submission: { caseId: 'companion', sessionId: 's', model: settings.model, baseUrl: settings.baseUrl, answer: '盲选' },
  }, stubCompanionPorts(false));
  expect(request).toHaveBeenCalledOnce();
  expect(bodyOf(request.mock.calls[0]![1]).messages).toContainEqual({ role: 'user', content: blindEvidence });
});

it('MAN-480/630 classroom chat uses scoped learning tools, slim mount_artifact, native edit & MKX', async () => {
  const explanation = '<Card>我会在讲解中安排练习题来巩固。</Card>';
  const seenTools: { function: { name: string } }[][] = [];
  const toolReplies: Record<string, string> = {};
  let round = 0;
  watchFetch().mockImplementation(async (_url, init) => {
    const req = bodyOf(init);
    seenTools.push(req.tools ?? []);
    for (const m of req.messages) if (m.role === 'tool') toolReplies[m.tool_call_id] = m.content;
    if (round++ === 0) {
      return sseResponse(responseFrame({ tool_calls: [
        { index: 0, ...toolCall('c1', 'find_tools', { query: 'mount_artifact' }) },
        { index: 1, ...toolCall('c2', 'mount_artifact', { bad: true }) },
        { index: 2, ...toolCall('c3', 'edit_handout_blocks', {
          operations: [{ op: 'move', targetBlockId: 'b3', afterBlockId: 'b1' }],
        }) },
        { index: 3, ...toolCall('c4', 'run_sandbox', { code: 'print(6*7)' }) },
      ] }, undefined, 'tool_calls') + 'data: [DONE]\n\n');
    }
    return sseResponse(
      responseFrame({ content: explanation }) + responseFrame({}, undefined, 'stop') + 'data: [DONE]\n\n',
    );
  });
  const settings = mockSettings();
  const slotKey = factId('01ARZ3NDEKTSV4RRFFQ69G5FAW');
  const ledger = turnLedger('s');
  ledger.trackFact(slotKey, { ref: { id: slotKey, rev: 1 }, accessEpoch: '1' as Tick });
  const editHandoutBlocks = vi.fn(async () => JSON.stringify({ ok: true, changedBlockIds: ['b3'] }));
  const mountDef = presentationTool({
    type: 'object', additionalProperties: false, required: ['version', 'sections'],
    properties: {
      version: { type: 'integer', const: 1 }, drawingId: { type: 'string' },
      sections: { type: 'array', items: { type: 'object', properties: {
        nodes: { type: 'array', items: { oneOf: Array.from({ length: 12 }, (_, i) => ({
          type: 'object',
          properties: { kind: { const: `n${i}` }, payload: { type: 'string', description: 'd'.repeat(120) } },
        })) } },
      } } },
    },
  }, 'bindings');
  const openLearningTools = vi.fn(() => ({
    scope: 'classroom' as const,
    definitions: learningHostDefinitions(false, ['tutoring'], mountDef, undefined, false, ['preferences'], true),
    execute: async () => ({ ok: true as const, data: {} }),
    preparePython: async () => ({ ok: true as const, values: [] }),
    authorizeHandles: async () => ({ ok: true as const }),
    writeKeys: () => [], writes: () => [],
  }));
  const frames: string[] = [];
  const feedback = await executeCompanionTurn({
    slotKey, slotType: 's', ledger, settings, learningV1: true, memoryTurn: slotKey,
    grants: [], mcpServers: [],
    runEffect: (step, invoke) => step.provider === 'tool:run_sandbox'
      ? Promise.resolve(JSON.stringify({ ok: true, text: '42', artifacts: [{ name: 'out.txt', value: 'x' }] }))
      : deps.runEffect(step, invoke),
    onProgress: async () => {}, onTextDelta: delta => { frames.push(delta); },
    submission: {
      caseId: 'companion', sessionId: 'session', model: settings.model, baseUrl: settings.baseUrl,
      learningToolsVersion: 1, classroom: { mode: 'chat' }, answer: '请讲讲这一步。',
    },
  }, {
    ...stubCompanionPorts(false), openLearningTools, editHandoutBlocks,
    assembleContext: async () => ({
      version: 1, surface: 'classroom', privacyProfile: 'standard', digest: 'ctx',
      blocks: [], witnesses: [], omissions: [], watermark: [], staleFallbackUsed: false, totalEstimatedTokens: 0,
    }),
  });
  expect(openLearningTools).toHaveBeenCalledWith(expect.objectContaining({
    classroom: true, allowMount: true, manageBeliefs: false, methodTemplates: false,
  }));
  const names = seenTools[0]!.map(t => t.function.name);
  expect(names).toEqual(expect.arrayContaining([
    'search_learning', 'open_learning', 'read_context', 'run_sandbox',
    'find_tools', 'mount_artifact', 'edit_handout_blocks',
  ]));
  for (const forbidden of [
    'call_discovered_tool', 'save_page', 'save_belief', 'save_question', 'save_edge',
    'manage_activity', 'save_method_template', 'query_learner_model', 'external_source_read',
  ]) expect(names).not.toContain(forbidden);
  const fullBytes = Buffer.byteLength(JSON.stringify(mountDef));
  const slimBytes = Buffer.byteLength(JSON.stringify(seenTools[0]!.find(t => t.function.name === 'mount_artifact')));
  expect(fullBytes).toBeGreaterThan(2_500);
  expect(slimBytes).toBeLessThan(fullBytes / 2);
  expect(JSON.parse(toolReplies.c1!)).toMatchObject({
    ok: true, data: { invoke: 'direct', tool: 'mount_artifact', parameters: mountDef.function.parameters },
  });
  expect(JSON.parse(toolReplies.c2!)).toMatchObject({ ok: false, code: 'invalid_args' });
  expect(JSON.parse(toolReplies.c4!)).toMatchObject({ ok: true, data: { text: '42' } });
  expect(JSON.parse(toolReplies.c4!).data).not.toHaveProperty('calcArtifacts');
  expect(editHandoutBlocks).toHaveBeenCalledTimes(1);
  expect(frames.join('')).toBe(explanation);
  expect(feedback.message).toBe(explanation);
});
