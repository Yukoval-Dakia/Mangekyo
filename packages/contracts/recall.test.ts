import { describe, expect, it } from 'vitest';
import {
  parseRecallRequest,
  RECALL_BUDGET_MAX_BYTES,
  RECALL_BUDGET_MIN_BYTES,
  RECALL_CONTRACT_VERSION,
  type RecallCandidate,
  type RecallRequest,
  toRecallPacket,
} from './recall.ts';

const request = (overrides: Partial<Record<keyof RecallRequest, unknown>> = {}): Record<string, unknown> => ({
  scene: 'companion_turn',
  query: '链式法则',
  anchors: ['fact-1'],
  budget: { bytes: 3200, tokens: 800 },
  recipient: 'learner',
  profile: 'tutoring',
  ...overrides,
});

const candidate: RecallCandidate = {
  point: {
    lane: 'soft',
    topic: 'misconception',
    text: '链式法则先外后内',
    state: 'tentative',
    why: '有授权作答作为依据，仍待复核。',
    sourceRefs: [{ id: 'fact-1', rev: 1 }],
    factRef: { id: 'fact-1', rev: 1 },
    priority: 0,
    truncated: false,
  },
  witnesses: [{ id: 'fact-1', rev: 1, epoch: 'epoch-1', type: 'companion.memoryAssertion', mode: 'following' }],
  concepts: ['chain-rule'],
  channels: ['R3'],
};

const digest = (text: string) => `digest:${text.length}`;

describe('@mangekyo/contracts/recall request parsing', () => {
  it('normalizes a valid request into the frozen recall@1 shape', () => {
    const parsed = parseRecallRequest(request({ scene: 'today_plan', profile: 'dialectic' }));
    expect(parsed).toEqual({
      scene: 'today_plan',
      query: '链式法则',
      anchors: ['fact-1'],
      budget: { bytes: 3200, tokens: 800 },
      recipient: 'learner',
      profile: 'dialectic',
    });
    expect(RECALL_CONTRACT_VERSION).toBe('recall@1');
  });

  it('rejects unknown scenes, malformed anchors, and out-of-range budgets', () => {
    expect(() => parseRecallRequest(request({ scene: 'chat' }))).toThrow('场景无效');
    expect(() => parseRecallRequest(request({ anchors: [''] }))).toThrow('锚点');
    expect(() => parseRecallRequest(request({ budget: { bytes: RECALL_BUDGET_MIN_BYTES - 1, tokens: 1 } }))).toThrow('字节预算');
    expect(() => parseRecallRequest(request({ budget: { bytes: RECALL_BUDGET_MAX_BYTES + 1, tokens: 1 } }))).toThrow('字节预算');
    expect(() => parseRecallRequest(request({ budget: { bytes: 3200, tokens: 0 } }))).toThrow('token 预算');
    expect(() => parseRecallRequest(request({ profile: 'chat' }))).toThrow('embedding profile');
    expect(() => parseRecallRequest(request({ recipient: 'friend' }))).toThrow('收件方');
    expect(() => parseRecallRequest(null)).toThrow('须为对象');
  });
});

describe('@mangekyo/contracts/recall packet canonicalization', () => {
  it('marks an unembedded non-empty query as an explicit degradation', () => {
    const packet = toRecallPacket(parseRecallRequest(request()), [candidate], undefined, digest);
    expect(packet.regions.keypoints).toHaveLength(1);
    expect(packet.regions.keypoints?.[0]).toMatchObject({
      factRef: { id: 'fact-1', rev: 1 },
      text: '链式法则先外后内',
      topic: 'misconception',
      channels: ['R3'],
    });
    expect(packet.degraded).toEqual([{ cause: 'embedding_unconfigured', scene: 'companion_turn', profile: 'tutoring' }]);
    expect(packet.receipt).toEqual({
      version: 'recall@1',
      digest: expect.stringMatching(/^digest:\d+$/),
      embedding: { status: 'degraded', profile: 'tutoring' },
    });
    expect(packet.omissions).toEqual([]);
  });

  it('records a used embedding profile and keeps an empty query skipped', () => {
    const used = toRecallPacket(parseRecallRequest(request()), [candidate], { model: 'stem-embed', dimensions: 512 }, digest);
    expect(used.degraded).toEqual([]);
    expect(used.receipt.embedding).toEqual({ status: 'used', profile: 'tutoring', model: 'stem-embed', dim: 512 });

    const empty = toRecallPacket(parseRecallRequest(request({ query: '' })), [], undefined, digest);
    expect(empty.regions).toEqual({});
    expect(empty.degraded).toEqual([]);
    expect(empty.receipt.embedding).toEqual({ status: 'skipped', profile: 'tutoring' });
  });

  it('is deterministic for identical input and changes when the packet changes', () => {
    const input = parseRecallRequest(request());
    const first = toRecallPacket(input, [candidate], undefined, digest);
    const second = toRecallPacket(input, [candidate], undefined, digest);
    const changed = toRecallPacket(input, [candidate, candidate], undefined, digest);
    expect(second.receipt.digest).toBe(first.receipt.digest);
    expect(changed.receipt.digest).not.toBe(first.receipt.digest);
  });

  it('marks a supplied but empty vector as embedding_empty_vector', () => {
    const packet = toRecallPacket(parseRecallRequest(request()), [candidate], { model: 'stem-embed', dimensions: 0 }, digest);
    expect(packet.degraded).toEqual([{ cause: 'embedding_empty_vector', scene: 'companion_turn', profile: 'tutoring' }]);
    expect(packet.receipt.embedding).toEqual({ status: 'degraded', profile: 'tutoring' });
  });
});
