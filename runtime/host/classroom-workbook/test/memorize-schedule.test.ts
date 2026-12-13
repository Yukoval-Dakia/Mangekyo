import { afterEach, expect, it, vi } from 'vitest';
import type { Db } from '@mangekyo/kernel/host-api';
import type { PythonDeriverHost } from '@mangekyo/python-deriver';
import { vocabDeckChunkId, vocabDeckType } from '@mangekyo/module-content/views/vocab-deck';
import { vocabEncounterId, vocabEncounterType, type VocabEncounter } from '@mangekyo/module-learner/views/vocab-encounter';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { openMemorize } from '../memorize.ts';

const authorizedFlow = vi.hoisted(() => vi.fn());
vi.mock('../../core/index.ts', async original => ({
  ...await original<object>(),
  loadAuthorizedRecordFlowSnapshot: authorizedFlow,
  studioHost: (host: unknown) => host,
  studioModule: async () => ({}),
  openIntakeObjects: () => ({}),
}));
vi.mock('@mangekyo/executor-document-extraction/anki', () => ({ scheduleVocabStagingSweep: vi.fn(), vocabMediaMetadata: vi.fn() }));

const now = '2026-12-11T09:00:00.000Z';
const deck = 'A'.repeat(26);
const params = new URLSearchParams({ deck, timeZone: 'UTC' });
const answer = {
  key: 'ant', lang: 'en', requestId: 'vocab-answer-1', day: '2026-12-11',
  signal: { outcome: 'correct', hintUsed: false, latencyMs: 1200, taskMode: 'recognize', sourceOrigin: 'imported' },
};
const stopping = { stop_recommended: true, reason: 'done', due_count: 0, high_uncertainty_count: 0, exam_urgent_count: 0 };
afterEach(() => { vi.useRealTimers(); });

function practice() {
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(now);
  const trace: string[] = [];
  const history: { id: string; data: VocabEncounter }[] = [];
  const tx = {
    learner: 'learner',
    query: async (_sql: string, values: unknown[]) => {
      const types = values.find(Array.isArray);
      if (types?.includes(vocabDeckType)) return { rows: [{ id: deck }] };
      if (!types?.includes(vocabEncounterType)) return { rows: [] };
      trace.push('evidence');
      return { rows: history };
    },
  };
  const fact = async (id: string) => {
    if (id === deck) return {
      ref: { id, rev: 1 }, type: vocabDeckType,
      value: { title: '词书', lang: 'en', entryCount: 1, mediaCount: 0, mediaManifest: [], importedAt: now, enabled: true },
    };
    if (id === vocabDeckChunkId(deck, 0)) return {
      value: { entries: [{ head: 'ant', lang: 'en', gloss: '蚂蚁', example: 'an ant', mediaKeys: [] }] },
    };
    return undefined;
  };
  const host = {
    read: () => ({ fact }),
    snapshot: (run: (inner: typeof tx) => unknown) => run(tx),
    lockedTx: async (run: (inner: typeof tx) => unknown) => {
      trace.push('lock');
      const receipt = await run(tx);
      trace.push('unlock');
      return receipt;
    },
    boundHandler: () => async ({ input }: { input: VocabEncounter & { requestKey: string } }) => {
      const id = vocabEncounterId(input.requestKey);
      trace.push('write');
      history.push({ id, data: input });
      return { wrote: [{ learner: tx.learner, id, rev: 1 }] };
    },
  };
  const derive = vi.fn<PythonDeriverHost['derive']>(async () => {
    trace.push('derive');
    const belief = {
      kc_id: 'vocab:en:ant', state: 'observed', probability: 0.8, control_state: { s_long: 8, r_long: 0.5, r_mrr: 0.7 },
    };
    return { kind: 'ok', outcome: { kind: 'value', value: { beliefs_v2: [belief], stopping_signal: stopping } } };
  });
  const engine = { derive, warmup: vi.fn(), close: async () => {} };
  const api = openMemorize(host as unknown as Db, { onFactsChanged: async () => {} }, engine);
  return { api, derive, trace };
}

it('无历史时总览不调用引擎，个人队列及不存在的词书不读取排程', async () => {
  const { api, derive, trace } = practice();
  await expect(api.overview(params)).resolves.toMatchObject({ decks: [{ learned: 0, dueCount: 1 }] });
  await expect(api.queue(params)).resolves.toMatchObject({ decks: [] });
  await expect(api.session(new URLSearchParams({ deck: 'missing' }))).rejects.toMatchObject({ status: 404 });
  expect(trace).toEqual(['evidence']);
  expect(derive).not.toHaveBeenCalled();
});

it('作答在锁内读回并计算一次，会话复用当次排程的停时信号，失败时按作答降级', async () => {
  const { api, derive, trace } = practice();
  await expect(api.encounter(answer)).resolves.toMatchObject({ level: 3, dueDay: '2026-12-11', stabilityDays: 8 });
  expect(trace).toEqual(['lock', 'write', 'evidence', 'derive', 'unlock']);
  expect(derive).toHaveBeenCalledWith('learner/cognition@6.1', expect.objectContaining({ as_of_at: now }), { priorBundle: 'shipped' });
  trace.length = 0;
  await expect(api.session(params)).resolves.toMatchObject({ cards: [{ key: 'ant', mode: 'cloze' }], stoppingSignal: stopping });
  derive.mockRejectedValueOnce(new Error('offline'));
  await expect(api.overview(params)).resolves.toMatchObject({ decks: [{ learned: 1, dueCount: 0 }] });
  expect(trace).toEqual(['evidence', 'derive', 'evidence']);
  expect(derive).toHaveBeenCalledTimes(3);
});

it('引擎返回不可用时作答回执沿用次日复习', async () => {
  const { api, derive, trace } = practice();
  derive.mockResolvedValueOnce({ kind: 'failed', reason: 'unavailable' });
  await expect(api.encounter(answer)).resolves.toMatchObject({ level: 1, dueDay: '2026-12-12' });
  expect(trace).toEqual(['lock', 'write', 'evidence', 'unlock']);
  expect(derive).toHaveBeenCalledTimes(1);
});

it('MAN-124 只按教学快照内已验证且到期的先修点回执，受助时拆回最弱点，授权错误阻断提交', async () => {
  const { api, trace } = practice();
  const ids = ['adv', 'one', 'two', 'three', 'fresh'];
  const meta = { rev: 2, author: 'learner', createdTick: '5' };
  const flow = indexRecordFlowSnapshot([
    { ...meta, id: 'attempt', type: 'activity.workbookAttempt', data: { submittedAt: '2026-12-04T09:00:00Z' } },
    ...ids.map(id => ({ ...meta, id, type: 'content.asset', data: { kind: 'concept', title: id } })),
    ...ids.slice(1).map(id => ({
      ...meta, id: 'edge-' + id, type: 'content.knowledgeEdge',
      data: { kind: 'prereq_of', verified: true, from: { sourceUse: { id } }, to: { sourceUse: { id: 'adv' } } },
    })),
  ], []);
  const masteryByConcept = new Map(ids.map((id, i) => [id, {
    level: 'developing' as const, retrievability: [0.6, 0.3, 0.1, 0.4, 0.95][i]!, score: null, evidenceCount: 2,
  }]));
  const snap = { ...flow, masteryByConcept };
  authorizedFlow.mockResolvedValueOnce({ snap }).mockResolvedValueOnce({ snap });
  const result = await api.encounter({ ...answer, conceptId: 'adv' });
  expect(authorizedFlow).toHaveBeenCalledWith(expect.anything(), { purpose: 'teaching' });
  expect(result).toMatchObject({
    compressionReceipt: {
      priorBeliefOnly: true, promotesToObserved: false, stabilizedCount: 3,
      points: [{ label: 'one' }, { label: 'three' }, { label: 'two' }],
    },
  });
  const helped = await api.encounter({
    ...answer, conceptId: 'adv', requestId: 'hinted-answer', signal: { ...answer.signal, hintUsed: true },
  });
  expect(helped).not.toHaveProperty('compressionReceipt');
  expect(helped).toMatchObject({ compressionFallback: { fallbackPrereqId: 'two', zeroPenalty: true } });
  authorizedFlow.mockRejectedValueOnce(new Error('授权失效'));
  trace.length = 0;
  await expect(api.encounter({ ...answer, conceptId: 'adv', requestId: 'denied-answer' })).rejects.toThrow('授权失效');
  expect(trace).toEqual(['lock']);
});
