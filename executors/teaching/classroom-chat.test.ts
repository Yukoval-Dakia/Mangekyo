import { expect, it, vi } from 'vitest';
import { factId, type Tick } from '@mangekyo/kernel';
import { learningHostDefinitions } from './learning-tools.ts';
import { presentationTool } from './workspace-tools.ts';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { createTurnWitnessLedger } from './turn-witness.ts';
import {
  bodyOf, deps, mockSettings, responseFrame, sseResponse, stubCompanionPorts, toolCall, watchFetch,
} from './test/chat.ts';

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
  const ledger = createTurnWitnessLedger({
    slotType: 's', toInput: () => { throw new Error('unexpected workspace read'); },
    proofKey: witness => witness.id, canonicalKey: JSON.stringify,
  });
  ledger.trackFact(slotKey, { ref: { id: slotKey, rev: 1 }, accessEpoch: '1' as Tick });
  const ports = stubCompanionPorts();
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
    ...ports, openLearningTools, editHandoutBlocks,
    openWorkspace: () => ({ ...ports.openWorkspace(), publishedFormalArtifact: () => false }),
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
