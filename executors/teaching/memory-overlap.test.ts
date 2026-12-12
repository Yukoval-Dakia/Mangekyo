import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJsonString, factId, type AssembledLearnerContext, type Json, type Tick } from '@mangekyo/kernel';
import { providerEndpoint } from '@mangekyo/executor-llm-transport';
import { firstTurnJitMessages } from './first-turn-jit.ts';
import { learningHostDefinitions } from './learning-tools.ts';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { mockChat, mockSettings, stubCompanionPorts, type ChatRequest } from './test/chat.ts';
import { createTeachingModelEffect } from './turn-effect.ts';
import { ChangedEvidence } from './turn-errors.ts';
import { createTurnWitnessLedger } from './turn-witness.ts';

// MAN-203 D4. Replay disjoint host outputs. Selection and deduplication belong to the host.
const preference = '列式前先画两格线段图';
const answer = '分数相加时为什么要先通分？';
const pref = { id: '01M7WXCJFCDRQA3J4WW4HKBB2W', rev: 1, epoch: '3', type: 'learner.preference', mode: 'following' } as const;
const slotKey = factId('01M7WXCJFCDRQA3J4WW4HKBB2X');
const persona = { ...pref, id: '01M7WXCJFCDRQA3J4WW4HKBB2Z', type: 'companion.persona' };
const voice = '温和克制导师(仅调表达,不改防剧透与安全红线)';
const c5: AssembledLearnerContext = {
  version: 1, surface: 'copilot', privacyProfile: 'standard',
  blocks: [{
    id: 'B1', cache: 'static', provenance: 'learner_declared', estimatedTokens: 49,
    items: [{
      factId: persona.id, rev: persona.rev, text: voice, sourceLabel: '同伴人格', conclusionTier: 'explicit',
      surfacesVisible: ['copilot', 'classroom', 'classroom_start', 'classroom_advance', 'classroom_adjust',
        'textbook', 'textbook_full', 'textbook_cheatsheet', 'textbook_patch'],
    }],
    renderedText: `[B1:companion_persona_voice]\n- (同伴人格) ${voice}`,
  }],
  witnesses: [persona], omissions: [], staleFallbackUsed: false,
  watermark: [{ scopeKey: 'learner_memory', consolidatedTick: '0', latestRawTick: '0', stale: false }],
  digest: '2e60f977c52f167817935e85d6bbf8ca8995cbe929a5bf45b3b2c8095fa58100',
  totalEstimatedTokens: 49,
};

// Original readMemoryGateway(tutoring, 8192) and prepareFirstTurnJit outputs at 0cd15530.
// One teaching-authorized preference, empty scope and index, no holds or embedding.
const factRef = { id: pref.id, rev: pref.rev };
const keypoints = [{
  state: 'active', text: preference, truncated: false, sourceRefs: [factRef], factRef,
  lane: 'hard', topic: 'preference', why: '学习者本人声明的核心学习偏好。', channelBadge: 'directive',
}];
const unknownRegion = (region: string) => ({ region, reason: 'unknown' });
const bundle = {
  intent: 'tutoring',
  data: {
    keypoints: [{
      keypoints, graph: { nodeCount: 0, edgeCount: 0, capped: false },
      stats: { hardCount: 1, softCount: 0, bytes: 321 },
    }],
  },
  omitted: [
    ...['learner_model', 'experience', 'current_answer'].map(unknownRegion),
    {
      region: 'preferences', reason: 'budget',
      expand: { region: 'preferences', start: 0, basisDigest: 'f40593a57610ec7a12480998dc9f78f81f9d8183dedbd0a2b8f35b111748a48c' },
    },
    ...['claims', 'memory', 'course_knowledge', 'verified_playbooks'].map(unknownRegion),
    { ...unknownRegion('keypoints'), cause: 'embedding_unconfigured', count: 1 },
  ],
};
const packet = {
  context: JSON.stringify(bundle), bundle,
  receipt: {
    digest: '37140d5cb2e01c199335b9b7c032f5b6e2414ada4c2593336d39423f203b927f',
    basis: [pref], sent: [pref], expiresAt: null,
  },
};

const jitDigest = '0cf40c878f20d565e03eba4a585509878e1f894263e25bb24a19e12e3d0849c7';
const jitReceipt = JSON.stringify({ digest: jitDigest, basis: [pref] });
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const unused = (): never => { throw new Error('No tools expected'); };

function runTurn(jit: boolean, revoke?: 'before' | 'after') {
  const base = mockSettings();
  const profile = { ...base, id: base.activeProviderId, label: 'test', credentialRevision: 'account' };
  const settings = { ...base, providers: [profile] };
  const counter = { id: 'test', model: settings.model, endpoint: providerEndpoint(settings) };
  const submission = {
    caseId: 'companion', sessionId: slotKey, parentId: null, answer,
    model: settings.model, baseUrl: settings.baseUrl, providerId: profile.id,
    agentVersion: 2, workspaceRevision: 'workspace', accountRevision: profile.credentialRevision,
    accountConfirmation: 1, learningToolsVersion: 1, memoryVersion: 1,
    ...(jit ? { jitContextVersion: 1, jitCounterId: counter.id } : {}),
  };
  const slotType = 'activity.teachingFeedback';
  const ledger = createTurnWitnessLedger({
    slotType, proofKey: canonicalJsonString, canonicalKey: canonicalJsonString,
    toInput: w => ({ kind: 'fact', id: factId(w.id), rev: w.rev, accessEpoch: w.epoch as Tick, mode: 'following' }),
  });
  ledger.trackFact(slotKey, { ref: { id: slotKey, rev: 1 }, accessEpoch: '0' as Tick });
  const requests: ChatRequest[] = [];
  const checks: string[] = [];
  const effects: { input: Json; result: Json }[] = [];
  mockChat(body => {
    checks.push('send');
    requests.push(body);
    return '先找一个共同的单位。';
  });
  const shared = { settings, submission, ledger, learningV1: true, grants: [] };
  const runEffect = createTeachingModelEffect({
    ...shared, purpose: 'teaching', recipientId: () => profile.id,
    getJit: () => jit ? { receipt: jitReceipt } : undefined,
    getLearningMemoryContext: () => jit ? undefined : packet.context,
    loadSelected: unused, confirmResources: unused,
    validWorkInputs: async () => ({ manifest: { inputs: [...ledger.inputs.values()] }, resources: [] }),
    bindSources: async () => {},
    loadSettings: async () => settings,
    jitCounterFor: () => counter,
    checkWorkspaceRoute: async () => { checks.push('workspace'); },
    checkProviderAccount: async () => {
      checks.push('account');
      return revoke === 'before' ? undefined : settings;
    },
    runEffect: async ({ input, label }, execute, authorize) => {
      await authorize({});
      const result = await execute('local', async () => {});
      if (label === 'teaching-model') effects.push({ input, result });
      return { kind: 'done', result };
    },
    runDispatchTx: fn => fn({}),
    checkFreshEvidence: async () => {
      checks.push('fresh');
      if (revoke === 'after' && requests.length) throw new ChangedEvidence();
    },
    isLifecycleError: () => false,
  });
  const context = {
    version: 1 as const,
    slots: { rules: { rule: { ref: pref.id, rev: pref.rev, text: preference } } },
    tokenizer: {
      countTextTokens: (t: string) => t.length,
      countInputTokens: (frame: readonly { content: string }[]) => frame.reduce((n, m) => n + m.content.length, 0),
    },
  };
  const ports = stubCompanionPorts();
  const feedback = executeCompanionTurn({
    ...shared, slotKey, slotType, runEffect, mcpServers: [], memoryTurn: slotKey,
    ridingLesson: { title: '', distanceKm: 0, movingMinutes: 0, stoppedMinutes: 0 },
    averageSpeed: unused, onProgress: async () => {},
  }, {
    ...ports,
    getJitCounter: () => counter,
    prepareJit: async () => ({ basis: [pref], context }),
    loadLearningMemory: async () => {
      if (jit) return undefined;
      ledger.trackMemory(packet);
      return packet;
    },
    assembleContext: async () => c5,
    openWorkspace: () => ({ ...ports.openWorkspace(), publishedFormalArtifact: () => false }),
    openTurnMemory: () => ({
      execute: unused, onDelivered: unused, commit: async () => [], hasPending: () => false, used: () => false,
    }),
    openLearningTools: () => ({
      freezeDiscoveredTools: true, definitions: learningHostDefinitions(true, ['tutoring']),
      execute: unused, writeKeys: unused, preparePython: unused, authorizeHandles: unused, writes: () => [],
    }),
  });
  return { feedback, requests, checks, effects, ledger, context, settings };
}

it.each([false, true])('preserves independent C5 and memory content with original receipts (JIT %s)', async jit => {
  const { feedback, requests, checks, effects, ledger, context, settings } = runTurn(jit);
  const reply = await feedback;
  expect(requests).toHaveLength(1);
  expect(effects).toHaveLength(1);
  const { messages } = requests[0]!;
  const text = messages.map(m => m.content).join('\n');
  expect(text).toContain(c5.blocks[0]!.renderedText);
  expect(text.split(voice).length - 1).toBe(1);
  expect(text.split(preference).length - 1).toBe(1);
  expect(messages).toContainEqual({ role: 'user', content: answer });
  expect(checks.slice(0, 5)).toEqual(['workspace', 'account', 'workspace', 'send', 'fresh']);
  expect([...ledger.inputs.values()]).toContainEqual({
    kind: 'fact', id: pref.id, rev: pref.rev, accessEpoch: pref.epoch, mode: 'following',
  });
  if (jit) {
    const original = firstTurnJitMessages(context, settings);
    const sent = messages.filter(m => original.some(part => part.content === m.content));
    expect(sha256(canonicalJsonString(sent))).toBe(jitDigest);
    expect(effects[0]?.input).toMatchObject({ jitBasis: jitReceipt });
    expect(reply).not.toHaveProperty('learningMemoryDigest');
  } else {
    expect(messages.some(m => m.role === 'user' && m.content.endsWith(packet.context))).toBe(true);
    expect(sha256(packet.context)).toBe(packet.receipt.digest);
    expect(reply).toMatchObject({ learningMemoryDigest: packet.receipt.digest });
    expect(effects[0]).toMatchObject({
      input: { memoryBasis: [pref] },
      result: { sent: { purpose: 'teaching', fragments: [pref], recipient: { workspaceRevision: 'workspace' } } },
    });
  }
});

it.each([
  [true, 'before'], [true, 'after'], [false, 'before'], [false, 'after'],
] as const)('rejects feedback (JIT %s) on authorization change %s dispatch', async (jit, when) => {
  const { feedback, requests, checks } = runTurn(jit, when);
  await expect(feedback).rejects.toThrow();
  expect(checks.at(-1)).toBe(when === 'before' ? 'account' : 'fresh');
  expect(requests).toHaveLength(when === 'before' ? 0 : 1);
});
