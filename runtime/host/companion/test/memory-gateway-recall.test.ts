import { beforeEach, expect, it, vi } from 'vitest';
import { FactReadDeniedError, factId, type Db, type ReadTransaction } from '@mangekyo/kernel/host-api';
import { retrieveStudyContext, type HardStudyPoint, type RetrievalInput } from '@mangekyo/module-companion/views/study-context';
import { stableId } from '../../core/identity.ts';
import { readMemoryGateway, type MemoryIntent } from '../memory-gateway.ts';

const id = (name: string) => factId(stableId('gateway-recall', name));
const facts = new Map<string, { type: string; value: unknown }>();
const held = new Set<string>();
const denied = new Map<string, Error>();
const rows = (type: string) => [...facts].flatMap(([id, fact]) =>
  fact.type === type ? [{ id, type, data: fact.value, createdTick: '1', changedTick: '1', tick: '1' }] : [],
);
const read = vi.fn(async (id: string) => {
  if (denied.has(id)) throw denied.get(id);
  return { ...facts.get(id), ref: { id, rev: 1 }, accessEpoch: '0' };
});
const liveRows = vi.fn(async (_tx: object, { types }: { types: string[] }) => types.flatMap(rows));
const citations = vi.fn();
const preloadFollowing = vi.fn(async (_ids: string[]) => {});
const signals = vi.fn((): { name: string; witnessFactIds: string[] }[] => []);
const snapshots = new Map<string, Awaited<ReturnType<typeof read>>>();
const reader = vi.fn((_purpose: string, _recipient: unknown) => ({ fact: read, preloadFollowing }));
const retrieve = vi.fn(async (
  tx: ReadTransaction, input: RetrievalInput, _recipient: unknown, _driver: unknown, hard: HardStudyPoint[],
) => ({
  ...await retrieveStudyContext(tx, input, async () => hard.map(item => ({ ...item, channels: ['hard'] })), held, hard),
  graph: { nodeCount: 0, edgeCount: 0, capped: false },
}));

vi.mock('@mangekyo/kernel/host-api', async original => ({
  ...await original<object>(),
  snapshotFactReaders: () => reader,
  listLiveFactRows: (...args: Parameters<typeof liveRows>) => liveRows(...args),
  recordLocalRead: (_db: Db, _opts: unknown, load: (tx: object) => unknown) => load({}),
  readFactOrigin: async () => ({ author: 'learner' }),
}));
vi.mock('@mangekyo/kernel', async original => ({
  ...await original<object>(),
  createCommandReadContext: () => ({ fact: read }),
  listFactIds: async () => rows('activity.studyGoal').map(r => r.id),
  listLiveFactRows: (...args: Parameters<typeof liveRows>) => liveRows(...args),
}));
vi.mock('../../core/identity.ts', async original => ({
  ...await original<object>(), purposeReader: () => ({ fact: read }), teachingRead: () => ({ fact: read }),
}));
vi.mock('../../knowledge/memory-holds.ts', () => ({ listMemoryHolds: async () => held }));
vi.mock('../../knowledge/understanding-read.ts', () => ({ openUnderstandingCitations: (...args: unknown[]) => citations(...args) }));
vi.mock('../../knowledge/studio-retrieval.ts', () => ({
  retrieveStudioContext: (...args: Parameters<typeof retrieve>) => retrieve(...args),
}));
vi.mock('../../research/memory-overview.ts', () => ({ queryCurrentMemoryClaims: async () => rows('companion.claim') }));
vi.mock('../../research/research-reads.ts', async original => ({
  ...await original<object>(),
  listScopedUnderstandingIds: async () => ({ rows: rows('companion.memoryAssertion') }),
}));
vi.mock('../../core/record-flow.ts', () => ({
  loadAuthorizedRecordFlowSnapshot: async () => ({ snap: {}, snapshots }),
}));
vi.mock('@mangekyo/module-learner/views/record-flow', async original => ({
  ...await original<object>(), projectLearnerModelFlowSignals: () => signals(),
}));

const recall = (intent: MemoryIntent, maxBytes = 16384, blocked?: string) => readMemoryGateway({
  db: {} as Db, owner: { kind: 'session', id: id('session'), step: 'recall' },
  scope: { preference: {}, links: [] }, intent, maxBytes, maySend: fact => fact.ref.id !== blocked, authorize: async () => {},
});
const seed = (name: string, type: string, value: unknown) => facts.set(id(name), { type, value });
const future = '2099-01-01T00:00:00.000Z';
const past = '2001-01-01T00:00:00.000Z';
const ref = { id: id('turn'), rev: 1, accessEpoch: '0' };
const preference = (name: string) => seed(name, 'learner.preference', { text: name, scope: {}, tags: [] });
function refusal(at: string) {
  seed('turn', 'activity.studyTurn', { answer: '先别追问', caseId: 'companion', memoryVersion: 1, workspaceRevision: 'w1' });
  seed('rule', 'companion.claim', {
    action: 'remember', version: 1, origin: 'turn', category: 'refusal', authority: 'directive', text: '别追问',
    refusal: { goal: '复习', intent_key: 'followup', reopen_condition: { kind: 'at', at } },
    scope: { kind: 'general' }, valid_until: null, supersedes: null, evidence_refs: [{ ...ref, excerpt: '别追问', start: 1 }],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  facts.clear();
  held.clear();
  denied.clear();
  snapshots.clear();
});

it('keeps goal, refusal and declared preference in source order with distinct support and deadline', async () => {
  seed('goal', 'activity.studyGoal', { text: '复习' });
  refusal(future);
  preference('字大一些');
  const result = await recall('tutoring');
  expect(liveRows.mock.calls.flatMap(([, request]) => request.types)).not.toContain('activity.organizerTask');
  expect(signals).not.toHaveBeenCalled();
  expect(reader).toHaveBeenCalledWith('teaching', expect.any(Function));
  const hard = retrieve.mock.calls[0]![4];
  expect(hard.map(h => [h.point.topic, h.witnesses.map(w => w.id), h.expiresAt])).toEqual([
    ['goal', [id('goal')], undefined], ['refusal', [id('rule'), id('turn')], future], ['preference', [id('字大一些')], undefined],
  ]);
  expect(result?.receipt.expiresAt).toBe(future);
  expect(result?.sentPreferences).toEqual([expect.objectContaining({ id: id('字大一些'), text: '字大一些' })]);
  expect((await recall('tutoring', 1024))?.sentPreferences).toEqual([]);
});

it('honors refusal reopening, recipient denial, memory holds and original quote fragments', async () => {
  refusal(past);
  expect((await recall('conversation'))?.bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'expired', count: 1 }));
  expect((await recall('management'))?.receipt.sent[1]).toMatchObject({
    id: ref.id, epoch: '0', fragment: { field: 'answer', start: 1, end: 4 },
  });
  refusal(future);
  expect((await recall('conversation', 16384, ref.id))?.receipt.sent).toEqual([]);
  held.add(ref.id);
  expect((await recall('conversation'))?.bundle.omitted).toContainEqual(expect.objectContaining({ cause: 'held', count: 1 }));
});

it('distinguishes purpose, recipient and unexpected failures and excludes withheld preferences', async () => {
  for (const name of ['purpose', 'recipient', 'held', 'ok']) preference(name);
  denied.set(id('purpose'), new FactReadDeniedError('purpose', 'storage only'));
  denied.set(id('recipient'), new FactReadDeniedError('recipient', 'revoked'));
  held.add(id('held'));
  const result = await recall('conversation');
  expect(result?.bundle.data.preferences).toEqual([expect.objectContaining({ id: id('ok') })]);
  const causes = result?.bundle.omitted.flatMap(item => 'cause' in item ? [item.cause] : []);
  const sorted = ['purpose', 'recipient', 'held', 'ok'].map(id).sort();
  const failures = new Map([[id('purpose'), 'save_only'], [id('recipient'), 'revoked'], [id('held'), 'held']]);
  expect(causes).toEqual(sorted.flatMap(key => failures.get(key) ?? []));
  denied.set(id('ok'), new Error('unavailable service'));
  await expect(recall('conversation')).rejects.toThrow('unavailable service');
});

it('distinguishes an unreadable claim, a skipped understanding and a storage-only declared preference', async () => {
  refusal(future);
  seed('unreadable', 'companion.memoryAssertion', { version: 2, kind: 'preference', text: '不应外发' });
  preference('private');
  for (const name of ['rule', 'unreadable', 'private']) denied.set(id(name), new FactReadDeniedError('purpose', 'private'));
  const result = await recall('conversation');
  expect(result?.receipt.sent).toEqual([]);
  expect(result?.bundle.omitted.flatMap(item => 'cause' in item ? [item.cause] : [])).toEqual(['revoked', 'save_only']);
  expect(citations).not.toHaveBeenCalled();
});

it('rejects expired, incomplete or held citations and packs root plus supporting witnesses for complete evidence', async () => {
  const extracted = (name: string, ttl: string) => seed(name, 'companion.memoryAssertion', {
    version: 2, text: name, kind: 'preference', scope: { kind: 'general' }, ttl, sticky: true, undo_token: id('undo'),
    evidence_refs: [{ ...ref, anchor: 'answer', excerpt: '慢点', direction: 'support' }],
  });
  extracted('expired', past);
  extracted('missing', future);
  extracted('blocked', future);
  extracted('visible', future);
  const citation = (support: string) => [{
    kind: 'conversation', basis: ['turn', support].map(key => ({ id: id(key), rev: 1, epoch: '0', type: 'activity.studyTurn' })),
  }];
  held.add(id('hidden'));
  citations.mockResolvedValueOnce([]).mockResolvedValueOnce(citation('hidden')).mockResolvedValueOnce(citation('paper'));
  const result = await recall('conversation');
  expect(citations).toHaveBeenCalledTimes(3);
  expect(result?.bundle.data.preferences).toEqual([expect.objectContaining({ id: id('visible') })]);
  expect(retrieve.mock.calls[0]![4].map(p => p.witnesses.map(w => w.id))).toEqual([['visible', 'turn', 'paper'].map(id)]);
  expect(result?.receipt.expiresAt).toBe(future);
  const causes = result?.bundle.omitted.flatMap(item => 'cause' in item ? [item.cause] : []);
  expect(causes).toEqual(['expired', 'revoked', 'held']);
});

it('keeps paused planning goals and task ordering with matching witnesses', async () => {
  seed('goal', 'activity.studyGoal', { text: '计划', status: 'paused' });
  seed('later', 'activity.organizerTask', { title: 'later', date: '2026-04-02', done: false });
  seed('earlier', 'activity.organizerTask', { title: 'earlier', date: '2026-04-01', done: false });
  const result = await recall('planning');
  expect(result?.receipt.sent.map(w => w.id)).toEqual(['goal', 'earlier', 'later'].map(id));
  expect(result?.bundle.data.scheduled_tasks).toMatchObject([{ title: 'earlier' }, { title: 'later' }]);
});

it('preloads only the per-type window in query order and still opens each candidate for authorization', async () => {
  const names = Array.from({ length: 26 }, (_, i) => 'preference-' + i);
  names.forEach(preference);
  const selected = names.slice(0, 24).map(id).sort();
  denied.set(selected[0]!, new FactReadDeniedError('recipient', 'revoked'));
  const result = await recall('planning');
  expect(preloadFollowing).toHaveBeenCalledWith(selected);
  expect(read.mock.calls.map(([key]) => key)).toEqual(selected);
  expect(result?.receipt.sent.map(w => w.id)).toEqual(selected.slice(1));
});

it('requires all learner-model witnesses and preserves their projection order', async () => {
  for (const name of ['first', 'second']) {
    seed(name, 'content.asset', {});
    snapshots.set(id(name), await read(id(name)));
  }
  signals.mockReturnValueOnce([
    { name: 'empty', witnessFactIds: [] },
    { name: 'missing', witnessFactIds: ['first', 'denied'].map(id) },
    { name: 'complete', witnessFactIds: ['second', 'first'].map(id) },
  ]);
  const result = await recall('planning');
  expect(result?.bundle.data.learner_model).toEqual([{ name: 'complete' }]);
  expect(result?.receipt.sent.map(w => w.id)).toEqual(['second', 'first'].map(id));
});
