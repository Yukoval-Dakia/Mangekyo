import { describe, expect, it } from 'vitest';
import {
  parseRecallRequest, RECALL_BUDGET_MAX_BYTES, RECALL_BUDGET_MIN_BYTES,
  type RecallCandidate, type RecallRequest, toRecallPacket,
} from './recall.ts';

const request = (overrides: Partial<Record<keyof RecallRequest, unknown>> = {}): Record<string, unknown> => ({
  scene: 'companion_turn', query: '链式法则', anchors: ['fact-1'],
  budget: { bytes: 3200, tokens: 800 }, recipient: 'learner', profile: 'tutoring', ...overrides,
});

const candidate: RecallCandidate = {
  point: {
    lane: 'soft', topic: 'misconception', text: '链式法则先外后内', state: 'tentative',
    why: '有授权作答作为依据，仍待复核。', sourceRefs: [{ id: 'fact-1', rev: 1 }],
    factRef: { id: 'fact-1', rev: 1 }, priority: 0, truncated: false,
  },
  witnesses: [{ id: 'fact-1', rev: 1, epoch: 'epoch-1', type: 'companion.memoryAssertion', mode: 'following' }],
  concepts: ['chain-rule'], channels: ['R3'],
};

const digest = (text: string) => `digest:${text.length}`;
const buildPacket = (
  overrides: Partial<Record<keyof RecallRequest, unknown>> = {},
  candidates: readonly RecallCandidate[] = [candidate],
  embedding?: { model: string; dimensions: number },
) => toRecallPacket(parseRecallRequest(request(overrides)), candidates, embedding, digest);

describe('@mangekyo/contracts/recall request parsing', () => {
  it('normalizes a valid request into the frozen recall@1 shape', () => {
    const input = request({ scene: 'today_plan', profile: 'dialectic' });
    expect(parseRecallRequest(input)).toEqual(input);
  });

  it('rejects unknown scenes, malformed anchors, and out-of-range budgets', () => {
    for (const [input, error] of [
      [request({ scene: 'chat' }), '场景无效'], [request({ anchors: [''] }), '锚点'],
      [request({ budget: { bytes: RECALL_BUDGET_MIN_BYTES - 1, tokens: 1 } }), '字节预算'],
      [request({ budget: { bytes: RECALL_BUDGET_MAX_BYTES + 1, tokens: 1 } }), '字节预算'],
      [request({ budget: { bytes: 3200, tokens: 0 } }), 'token 预算'],
      [request({ profile: 'chat' }), 'embedding profile'], [request({ recipient: 'friend' }), '收件方'],
      [null, '须为对象'],
    ] as const) expect(() => parseRecallRequest(input)).toThrow(error);
  });
});

describe('@mangekyo/contracts/recall packet canonicalization', () => {
  it('canonicalizes degraded, used, skipped, deterministic, and empty-vector packets', () => {
    const first = buildPacket();
    expect([
      first, buildPacket({}, [candidate], { model: 'stem-embed', dimensions: 512 }), buildPacket({ query: '' }, []),
      buildPacket().receipt.digest, buildPacket({}, [candidate, candidate]).receipt.digest === first.receipt.digest,
      buildPacket({}, [candidate], { model: 'stem-embed', dimensions: 0 }),
    ]).toMatchObject([
      { regions: { keypoints: [{ factRef: { id: 'fact-1', rev: 1 }, text: '链式法则先外后内',
        topic: 'misconception', channels: ['R3'] }] },
        degraded: [{ cause: 'embedding_unconfigured', scene: 'companion_turn', profile: 'tutoring' }],
        receipt: { version: 'recall@1', digest: expect.stringMatching(/^digest:\d+$/),
          embedding: { status: 'degraded', profile: 'tutoring' } }, omissions: [] },
      { degraded: [], receipt: { embedding: { status: 'used', profile: 'tutoring', model: 'stem-embed', dim: 512 } } },
      { regions: {}, degraded: [], receipt: { embedding: { status: 'skipped', profile: 'tutoring' } } },
      first.receipt.digest, false,
      { degraded: [{ cause: 'embedding_empty_vector', scene: 'companion_turn', profile: 'tutoring' }],
        receipt: { embedding: { status: 'degraded', profile: 'tutoring' } } },
    ]);
  });
});
