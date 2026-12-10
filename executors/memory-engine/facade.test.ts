import { parseRecallRequest, type RecallCandidate } from '@mangekyo/contracts/recall';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

beforeEach(() => {
  recallStudyCandidates.mockReset();
  vi.stubEnv('MANGEKYO_EMBEDDING_URL', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('memory-engine recall facade', () => {
  it('packs an authorized candidate from the lane stack', async () => {
    const lanePorts = ports();
    recallStudyCandidates.mockResolvedValue({ items: [candidate] });
    const packet = await recall(tx, request(''), lanePorts);

    expect(recallStudyCandidates).toHaveBeenCalledWith(tx, { query: '', anchors: ['fact-1'] }, lanePorts);
    expect(packet.regions.keypoints).toHaveLength(1);
    expect(packet.regions.keypoints?.[0]?.text).toBe('链式法则先外后内');
    expect(packet.receipt.version).toBe('recall@1');
    expect(packet.receipt.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(packet.omissions).toEqual([]);
  });

  it('keeps distinct graph relations that share a start witness', async () => {
    const shared = { id: 'concept-a', rev: 1, epoch: 'e1', type: 'content.knowledgeEntity', mode: 'following' as const };
    const graph = (text: string, target: string): RecallCandidate => ({
      point: {
        lane: 'soft', topic: 'confusion', text, state: 'context', why: '15 步认知 PPR 关联的知识关系。',
        sourceRefs: [{ id: 'concept-a', rev: 1 }, { id: target, rev: 1 }], priority: 1, truncated: false,
      },
      witnesses: [shared, { id: target, rev: 1, epoch: 'e1', type: 'content.knowledgeEntity', mode: 'following' }],
      concepts: ['concept-a', target], channels: ['R1'],
    });
    recallStudyCandidates.mockResolvedValue({ items: [graph('前置概念提示', 'concept-b'), graph('易混淆提示', 'concept-c')] });
    const packet = await recall(tx, request(''), ports());
    expect(packet.regions.keypoints).toHaveLength(2);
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
    expect(packet.omissions).toEqual([{ region: 'keypoints', cause: 'unknown', count: 1, reason: 'embedding_unconfigured' }]);
  });

  it('uses the organizer query once and records a configured dimension mismatch', async () => {
    vi.stubEnv('MANGEKYO_EMBEDDING_URL', 'http://localhost:4391');
    vi.stubEnv('MANGEKYO_EMBEDDING_DIM', '32');
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
      model: 'stem-embed', data: [{ embedding: [1, 0] }],
    }));
    vi.stubGlobal('fetch', fetch);
    recallStudyCandidates.mockResolvedValue({ items: [candidate] });

    const packet = await recall(tx, { ...request(), scene: 'today_plan' }, ports());

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1].body)).input).toContain('Query: 链式法则');
    expect(packet.regions.keypoints).toHaveLength(1);
    expect(packet.degraded).toEqual([{ cause: 'embedding_dim_mismatch', scene: 'today_plan', profile: 'tutoring' }]);
    expect(recallStudyCandidates.mock.calls[0]?.[2].embedding).toBeUndefined();
  });

  it('enforces the token cap and omits held or stale sources before placement', async () => {
    const heldPoint = { ...candidate.point, factRef: { id: 'held', rev: 1 }, sourceRefs: [{ id: 'held', rev: 1 }] };
    const held = { ...candidate, point: heldPoint, witnesses: [{ ...candidate.witnesses[0]!, id: 'held' }] };
    recallStudyCandidates.mockResolvedValue({ items: [held, { ...candidate, witnesses: [] }, candidate] });
    const input = request('');
    const packet = await recall(tx, { ...input, budget: { ...input.budget, tokens: 1 } }, { ...ports(), held: new Set(['held']) });

    expect(packet.regions).toEqual({});
    expect(packet.omissions).toEqual([
      { region: 'keypoints', cause: 'held', count: 1 },
      { region: 'keypoints', cause: 'basis_stale', count: 1 },
      { region: 'keypoints', cause: 'budget', count: 1 },
    ]);
  });

  it('absorbs an assertion only when a crystal shares its reopened concept and attempt', async () => {
    const attempt = { id: 'attempt', rev: 1, epoch: '1', type: 'activity.workbookAttempt' };
    const assertion = { ...candidate, witnesses: [...candidate.witnesses, attempt] };
    const crystalRef = { id: 'crystal', rev: 1 };
    const crystal = {
      ...candidate,
      point: { ...candidate.point, factRef: crystalRef, sourceRefs: [crystalRef] },
      witnesses: [{ ...crystalRef, epoch: '1', type: 'companion.mistakeCrystal' }, attempt],
    };
    recallStudyCandidates.mockResolvedValue({ items: [assertion, crystal] });
    const packet = await recall(tx, request(''), ports());

    expect(packet.regions.keypoints?.map(item => item.factRef)).toEqual([crystalRef]);
    expect(packet.regions.keypoints?.[0]?.witnesses).toContainEqual(candidate.witnesses[0]);
    expect(packet.omissions).toContainEqual({ region: 'keypoints', cause: 'superseded_by_crystal', count: 1 });

    recallStudyCandidates.mockResolvedValue({
      items: [assertion, { ...crystal, point: { ...crystal.point, text: '漏掉内层复合关系。' } }],
    });
    const separate = await recall(tx, request(''), ports());
    expect(separate.regions.keypoints?.map(item => item.factRef)).toEqual([candidate.point.factRef, crystalRef]);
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
