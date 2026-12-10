import { parseRecallRequest, type RecallCandidate } from '@mangekyo/contracts/recall';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RetrievalPorts } from './retrieve.ts';
import type { RetrievalTransaction } from './types.ts';

const { recallStudyCandidates } = vi.hoisted(() => ({ recallStudyCandidates: vi.fn() }));
vi.mock('./retrieve.ts', () => ({ recallStudyCandidates }));

const { recall } = await import('./facade.ts');

const tx = {} as RetrievalTransaction;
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
const ports = (embedding?: RetrievalPorts['embedding']): RetrievalPorts => ({
  held: new Set<string>(),
  openNode: async () => undefined,
  openEdge: async () => undefined,
  openCandidate: async () => undefined,
  ...(embedding ? { embedding } : {}),
});
const request = (query = '链式法则') =>
  parseRecallRequest({
    scene: 'companion_turn',
    query,
    anchors: ['fact-1'],
    budget: { bytes: 3200, tokens: 800 },
    recipient: 'learner',
    profile: 'tutoring',
  });

beforeEach(() => recallStudyCandidates.mockReset());

describe('memory-engine recall facade (R0 pass-through)', () => {
  it('delegates to the existing lane stack and packs its candidates without changing behaviour', async () => {
    const lanePorts = ports();
    recallStudyCandidates.mockResolvedValue({ items: [candidate] });
    const packet = await recall(tx, request(), lanePorts);

    expect(recallStudyCandidates).toHaveBeenCalledWith(tx, { query: '链式法则', anchors: ['fact-1'] }, lanePorts);
    expect(packet.regions.keypoints).toHaveLength(1);
    expect(packet.regions.keypoints?.[0]?.text).toBe('链式法则先外后内');
    expect(packet.receipt.version).toBe('recall@1');
    expect(packet.receipt.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(packet.omissions).toEqual([]);
  });

  it('rejects an invalid request before touching retrieval', async () => {
    await expect(
      recall(
        tx,
        { scene: 'chat', query: '', anchors: [], budget: { bytes: 3200, tokens: 1 }, recipient: 'learner', profile: 'tutoring' } as never,
        ports(),
      ),
    ).rejects.toThrow('场景无效');
    expect(recallStudyCandidates).not.toHaveBeenCalled();
  });

  it('keeps the empty path honest: no regions, no degradations, skipped embedding', async () => {
    recallStudyCandidates.mockResolvedValue({ items: [] });
    const packet = await recall(tx, request(''), ports());
    expect(packet.regions).toEqual({});
    expect(packet.degraded).toEqual([]);
    expect(packet.receipt.embedding).toEqual({ status: 'skipped', profile: 'tutoring' });
  });

  it('records embedding_unconfigured instead of silently falling back to n-grams', async () => {
    recallStudyCandidates.mockResolvedValue({ items: [] });
    const packet = await recall(tx, request(), ports());
    expect(packet.degraded).toEqual([{ cause: 'embedding_unconfigured', scene: 'companion_turn', profile: 'tutoring' }]);
    expect(packet.receipt.embedding).toEqual({ status: 'degraded', profile: 'tutoring' });
  });

  it('traces a supplied embedding without re-embedding the query', async () => {
    recallStudyCandidates.mockResolvedValue({ items: [candidate] });
    const packet = await recall(tx, request(), ports({ model: 'stem-embed', vector: [0.1, 0.2] }));
    expect(packet.degraded).toEqual([]);
    expect(packet.receipt.embedding).toEqual({ status: 'used', profile: 'tutoring', model: 'stem-embed', dim: 2 });
  });

  it('treats a zero-length supplied vector as a degraded embedding', async () => {
    recallStudyCandidates.mockResolvedValue({ items: [] });
    const packet = await recall(tx, request(), ports({ model: 'stem-embed', vector: [] }));
    expect(packet.degraded).toEqual([{ cause: 'embedding_empty_vector', scene: 'companion_turn', profile: 'tutoring' }]);
  });
});
