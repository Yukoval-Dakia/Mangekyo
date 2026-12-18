import { describe, expect, it } from 'vitest';
import {
  parseRecallRequest,
  RECALL_BUDGET_MAX_BYTES,
  RECALL_BUDGET_MIN_BYTES,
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

const digest = (text: string) => `digest:${text.length}`;

describe('@mangekyo/contracts/recall request parsing', () => {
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

it.each([
  ['链式法则', undefined, 'degraded', 'embedding_unconfigured'],
  ['链式法则', 0, 'degraded', 'embedding_empty_vector'],
  ['链式法则', 512, 'used', undefined],
  ['', undefined, 'skipped', undefined],
] as const)('recall query %s with dimensions %s reports %s', (query, dimensions, status, cause) => {
  const vector = dimensions === undefined ? undefined : { model: 'stem-embed', dimensions };
  const packet = toRecallPacket(parseRecallRequest(request({ query })), [], vector, digest);
  expect(packet.receipt.embedding).toMatchObject({ status, profile: 'tutoring' });
  expect(packet.degraded).toEqual(cause ? [{ cause, scene: 'companion_turn', profile: 'tutoring' }] : []);
});
