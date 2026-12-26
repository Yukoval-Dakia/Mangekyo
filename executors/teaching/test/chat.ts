import { onTestFinished, vi } from 'vitest';
import type { FactId, Tick } from '@mangekyo/kernel';
import type { GuardableTurn, HistoryReply } from '../turn-context.ts';
import { createTurnWitnessLedger, type TurnWorkspaceWitness } from '../turn-witness.ts';
import { teachingProfile, type FunctionCall } from '@mangekyo/executor-llm-transport';
import type { executeCompanionTurn } from '../skills/companion-skill.ts';
import type { TeachingDependencies } from '../index.ts';
import type { ToolDefinition } from '../learning-tools.ts';
export { toolCall } from '../../agent-platform/test/rounds.ts';

export const model = teachingProfile.model;
export const providerModel = `vendor/${model}-2026-01-01`;
export const deps = {
  provider: { baseUrl: 'https://example.test/v1' },
  runEffect: (step, invoke) => invoke(String(step.index)),
} satisfies Pick<TeachingDependencies, 'provider' | 'runEffect'>;

const emptyHistory = () => ({
  readPriorTurn: async () => undefined, readReply: async () => undefined,
  savedExternalWitnesses: async () => [], readAssessmentBasis: async () => undefined,
  readRetentionBasis: async () => undefined, confirmExternalSend: async () => {},
});

export type TestTurn = Omit<GuardableTurn, 'currentObject'>;
type Reply = HistoryReply<TurnWorkspaceWitness>;
export type ReplyValue = Partial<Reply['value']>;

export function conversation(sessionId: string, { baseUrl, model }: ReturnType<typeof mockSettings>) {
  const turns: Record<string, TestTurn> = {};
  const replies: Record<string, Reply> = {};
  const reader = {
    ...emptyHistory(), isAssessmentSlot: () => false, isRetentionSlot: () => false,
    readPriorTurn: async (id: string) => turns[id] && {
      ref: { id: id as FactId, rev: 1 }, accessEpoch: '0' as Tick, data: turns[id],
    },
    readReply: async (id: string) => replies[id], proofKey: (w: TurnWorkspaceWitness) => w.id,
    trackFact: vi.fn(), trackFeedback: vi.fn(),
    trackAssessment: vi.fn(), trackRetention: vi.fn(), trackExternal: vi.fn(),
  };
  let parentId: string | undefined;
  const ask = (id: string, answer: string, extra: Partial<TestTurn> = {}) => {
    const turn = { caseId: 'companion', sessionId, baseUrl, model, answer, parentId, ...extra };
    turns[id] = turn;
    parentId = id;
    return turn;
  };
  const reply = (turnId: string, id: string, message: string, extra: ReplyValue = {}) => {
    replies[turnId] = {
      id, manifest: { inputs: [] }, memoryBasis: { ids: new Set(), objects: [] },
      value: { action: 'companion_reply', message, reads: [], ...extra },
    };
  };
  return { ask, reply, turns, replies, reader };
}

export function chatReply(output: string | FunctionCall[], reportedModel = model) {
  const message = typeof output === 'string'
    ? { role: 'assistant', content: output }
    : { role: 'assistant', content: null, tool_calls: output };
  return Response.json({ model: reportedModel, choices: [{
    message, finish_reason: typeof output === 'string' ? 'stop' : 'tool_calls',
  }] });
}

export function responseFrame(delta: object, model = providerModel, finishReason: string | null = null) {
  return 'data: ' + JSON.stringify({model, choices: [{index: 0, delta, finish_reason: finishReason}]}) + '\r\n\r\n';
}

export const turnLedger = (slotType = 'reply') => createTurnWitnessLedger({
  slotType, toInput: () => { throw Error('unexpected workspace read'); },
  proofKey: witness => witness.id, canonicalKey: JSON.stringify,
});

export type ChatRequest = { model: string; reasoning_effort: string; tools: ToolDefinition[];
  messages: { role: string; content: string }[] };

export function mockChat(plan: (body: ChatRequest, round: number) => string | FunctionCall[]) {
  let round = 0;
  return watchFetch().mockImplementation(async (_url, init) => chatReply(plan(bodyOf(init), round++)));
}

export function watchFetch() {
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
  onTestFinished(() => { send.mockRestore(); });
  return send;
}

export const bodyOf = (init: RequestInit | undefined) => JSON.parse(String(init?.body));

export function sseResponse(body: string | ReadableStream<Uint8Array>) {
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

export const mockSettings = (o: Record<string, unknown> = {}) => ({
  baseUrl: 'http://127.0.0.1:3425/v1', model, protocol: 'openai' as const, reasoningEffort: 'high',
  apiKey: '', activeProviderId: 'test', providers: [], mcpServers: [], exaApiKey: '', allowSearch: false, ...o,
});

export const stubCompanionPorts = (published = true) => ({
  loadClassroomAdjust: async () => [], getJitCounter: () => undefined, prepareJit: async () => undefined,
  loadCurrentObject: async () => undefined, loadPreference: async () => undefined,
  loadLearningMemory: async () => undefined, expandLearningMemory: async () => undefined,
  withHistoryRead: <T>(fn: (reader: ReturnType<typeof emptyHistory>) => Promise<T>) => fn(emptyHistory()),
  isAssessmentSlot: () => false, isRetentionSlot: () => false, proofKey: (w: { id: string }) => w.id,
  readToolContract: async () => 'none' as const,
  openWorkspace: () => ({
    writes: () => [], execute: async () => '{}', basis: () => [], reads: () => [],
    publishedFormalArtifact: () => published,
  }),
  openTurnMemory: () => { throw Error('unused'); }, recordLearningTracking: async () => {},
  openLearningTools: () => { throw Error('unused'); },
  parseClassroomReply: (raw: string) => JSON.parse(raw), isMemoryConflict: () => false,
} satisfies Parameters<typeof executeCompanionTurn>[1]);
