import { expect, it, vi } from 'vitest';
import { factId, type Tick } from '@mangekyo/kernel';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { createTurnWitnessLedger } from './turn-witness.ts';
import { deps, mockSettings, responseFrame, sseResponse, stubCompanionPorts, watchFetch } from './test/chat.ts';

it('MAN-480 streams classroom explanations unchanged without opening general learning tools', async () => {
  const explanation = '我会在讲解中安排练习题来巩固。';
  watchFetch().mockResolvedValue(sseResponse(
    responseFrame({ content: explanation }) + responseFrame({}, undefined, 'stop') + 'data: [DONE]\n\n',
  ));
  const settings = mockSettings();
  const slotKey = factId('01ARZ3NDEKTSV4RRFFQ69G5FAW');
  const ledger = createTurnWitnessLedger({
    slotType: 's',
    toInput: () => { throw new Error('unexpected workspace read'); },
    proofKey: witness => witness.id,
    canonicalKey: JSON.stringify,
  });
  ledger.trackFact(slotKey, { ref: { id: slotKey, rev: 1 }, accessEpoch: '1' as Tick });
  const ports = stubCompanionPorts();
  const openLearningTools = vi.fn(ports.openLearningTools);
  const frames: string[] = [];
  const feedback = await executeCompanionTurn({
    slotKey, slotType: 's', ledger, settings, learningV1: true, memoryTurn: slotKey,
    grants: [], mcpServers: [], runEffect: deps.runEffect,
    onProgress: async () => {},
    onTextDelta: delta => { frames.push(delta); },
    submission: {
      caseId: 'companion', sessionId: 'session', model: settings.model, baseUrl: settings.baseUrl,
      learningToolsVersion: 1, classroom: { mode: 'chat' }, answer: '请讲讲这一步。',
    },
  }, {
    ...ports,
    openLearningTools,
    openWorkspace: () => ({ ...ports.openWorkspace(), publishedFormalArtifact: () => false }),
    assembleContext: async () => ({
      version: 1, surface: 'classroom', privacyProfile: 'standard', digest: 'ctx',
      blocks: [], witnesses: [], omissions: [], watermark: [], staleFallbackUsed: false, totalEstimatedTokens: 0,
    }),
    openTurnMemory: () => ({
      execute: async () => '{}',
      onDelivered: () => {},
      hasPending: () => false,
      used: () => false,
      commit: async () => [],
    }),
  });
  expect(openLearningTools).not.toHaveBeenCalled();
  expect(frames.join('')).toBe(explanation);
  expect(feedback.message).toBe(explanation);
});
