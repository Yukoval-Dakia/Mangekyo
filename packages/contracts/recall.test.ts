import { expect, it } from 'vitest';
import {
  parseRecallRequest, RECALL_BUDGET_MAX_BYTES, RECALL_BUDGET_MIN_BYTES,
  type RecallCandidate, toRecallPacket,
} from './recall.ts';

const request = {
  scene: 'companion_turn', query: '链式法则', anchors: ['fact-1'],
  budget: { bytes: 3200, tokens: 800 }, recipient: 'learner', profile: 'tutoring',
};

const candidate: RecallCandidate = {
  point: {
    lane: 'soft', topic: 'misconception', text: '链式法则先外后内', state: 'tentative',
    why: '有授权作答作为依据，仍待复核。', sourceRefs: [{ id: 'fact-1', rev: 1 }],
    factRef: { id: 'fact-1', rev: 1 }, priority: 0, truncated: false,
  },
  witnesses: [{ id: 'fact-1', rev: 1, epoch: 'epoch-1', type: 'companion.memoryAssertion', mode: 'following' }],
  concepts: ['chain-rule'], channels: ['R3'],
};

it('normalizes a valid request into the frozen recall@1 shape', () => {
  const input = { ...request, scene: 'today_plan', profile: 'dialectic' };
  expect(parseRecallRequest(input)).toEqual(input);
});

it.each([
  [{ ...request, scene: 'chat' }, '场景无效'], [{ ...request, anchors: [''] }, '锚点'],
  ...[RECALL_BUDGET_MIN_BYTES - 1, RECALL_BUDGET_MAX_BYTES + 1]
    .map(bytes => [{ ...request, budget: { bytes, tokens: 1 } }, '字节预算'] as const),
  [{ ...request, budget: { bytes: 3200, tokens: 0 } }, 'token 预算'],
  [{ ...request, profile: 'chat' }, 'embedding profile'], [{ ...request, recipient: 'friend' }, '收件方'],
  [null, '须为对象'],
] as const)('rejects invalid recall request %j (%s)', (input, error) => {
  expect(() => parseRecallRequest(input)).toThrow(error);
});

const digest = (text: string) => `digest:${text.length}`;
const build = (candidates = [candidate], dimensions?: number, query = request.query) =>
  toRecallPacket(parseRecallRequest({ ...request, query }), candidates,
    dimensions === undefined ? undefined : { model: 'stem-embed', dimensions }, digest);

it('retains the recall witness and distinguishes a repeated candidate', () => {
  const first = build();
  expect(first.regions.keypoints).toMatchObject([{
    factRef: { id: 'fact-1', rev: 1 }, text: '链式法则先外后内', topic: 'misconception', channels: ['R3'],
  }]);
  expect(first.omissions).toEqual([]);
  expect(first.receipt).toMatchObject({ version: 'recall@1', digest: expect.stringMatching(/^digest:\d+$/) });
  expect(build().receipt.digest).toBe(first.receipt.digest);
  expect(build([candidate, candidate]).receipt.digest).not.toBe(first.receipt.digest);
});

it.each([
  [undefined, 'embedding_unconfigured'], [0, 'embedding_empty_vector'], [512, undefined],
] as const)('records embedding status for %s dimensions', (dimensions, cause) => {
  const { receipt, degraded } = build([candidate], dimensions);
  const { scene, profile } = request;
  expect(degraded).toEqual(cause ? [{ scene, profile, cause }] : []);
  expect(receipt.embedding).toMatchObject(cause
    ? { status: 'degraded', profile } : { status: 'used', profile, model: 'stem-embed', dim: 512 });
});

it('skips embedding and exposes no regions for an empty query without candidates', () => {
  const packet = build([], undefined, '');
  expect(packet.regions).toStrictEqual({});
  expect(packet.degraded).toEqual([]);
  expect(packet.receipt.embedding).toMatchObject({ status: 'skipped', profile: 'tutoring' });
});
