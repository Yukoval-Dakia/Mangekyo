import { beforeEach, expect, it, vi } from 'vitest';
import type { ExternalSourceCheck, ReadTransaction } from '@mangekyo/kernel/host-api';
import { readAiActivity } from '../ai-activity.ts';

const mocks = vi.hoisted(() => ({
  ids: vi.fn(), preload: vi.fn(), gate: vi.fn(),
  work: vi.fn(), completed: vi.fn(), effects: vi.fn(), proposals: vi.fn(), inspect: vi.fn(),
  fact: vi.fn(), verify: vi.fn(), feedback: vi.fn(), inputs: vi.fn(), witnesses: vi.fn(),
}));
vi.mock('@mangekyo/kernel/host-api', () => ({
  factId: (id: string) => id,
  stableId: () => 'settings',
  FactNotFoundError: class extends Error {},
  isFactUnavailable: () => false,
  readable: async (read: () => Promise<unknown>) => read(),
  snapshotFactReaders: () => () => ({ fact: mocks.fact }),
  createCommandReadContext: () => ({ fact: mocks.fact }),
  listWorkByFamily: mocks.completed,
  listPendingProposals: mocks.proposals,
  listFactIds: mocks.ids,
  listLiveFactRows: () => [],
  effectBudgetUsage: () => ({ settled: '7' }),
  parseManifest: (raw: unknown) => raw,
  revalidateManifest: () => ({ kind: 'valid' }),
  manifestFactInputs: mocks.inputs,
}));
vi.mock('../../core/identity.ts', () => ({ purpose: 'teaching', slotType: 'activity.studyFeedback' }));
vi.mock('../../core/external-source-host.ts', () => ({
  createExternalSourceReader: (_tx: unknown, { purpose }: { purpose: string }) => ({
    fact: (key: string, options: unknown) => mocks.gate(purpose, key, options),
    preloadFollowing: mocks.preload,
  }),
  verifyExternalSourceFact: mocks.verify,
  savedExternalSourceWitnesses: mocks.witnesses,
}));
vi.mock('../../knowledge/iqdb.ts', () => ({ readCurrentQuestionVerification: vi.fn() }));
vi.mock('../../knowledge/source-read.ts', () => ({ createKnowledgeGraphAccess: vi.fn() }));
vi.mock('../../knowledge/learner-radar.ts', () => ({
  readAuthorizedRetention: () => ({ forecasts: [], reconciliations: [] }),
}));
vi.mock('../research-reads.ts', () => ({
  listAiActivityEffects: mocks.effects, listAiActivityWork: mocks.work, listAiActivityFeedback: mocks.feedback,
}));
vi.mock('../research-shared.ts', () => ({
  isRecord: (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value),
  trySync: (read: () => unknown) => {
    try { return read(); } catch { return undefined; }
  },
}));
vi.mock('@mangekyo/module-capture/views/intake-document', () => ({
  intakeFactType: 'activity.intakeDocument', materialType: 'material', intakeDocument: (value: unknown) => value,
}));
vi.mock('../research-sources.ts', () => ({ readWorksheetById: vi.fn() }));
vi.mock('@mangekyo/module-activity/views/foreground-digest', () => ({
  readAuthorizedForegroundDigests: () => ({ digests: [] }),
}));
vi.mock('@mangekyo/module-activity/views/iqdb-selection', () => ({ inspectBankQuestion: mocks.inspect }));
vi.mock('@mangekyo/module-activity/views/turn-values', () => ({ studyTurn: (v: unknown) => v }));
vi.mock('@mangekyo/module-companion/views/research', () => ({
  researchPurpose: 'background-research', researchSettings: (value: unknown) => value,
}));
vi.mock('@mangekyo/module-content/views/knowledge-graph-overview', () => ({
  graphProposalCommands: [], readAuthorizedKnowledgeGraph: () => ({ pendingProposals: [] }),
}));

const load = () => readAiActivity({ learner: 'person' } as unknown as ReadTransaction, 'now', vi.fn() as ExternalSourceCheck);
const id = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
beforeEach(() => {
  vi.resetAllMocks();
  mocks.ids.mockResolvedValue([]);
  mocks.gate.mockImplementation((_purpose, key, options) => mocks.fact(key, options));
  for (const read of [mocks.work, mocks.completed, mocks.effects, mocks.proposals, mocks.feedback]) read.mockResolvedValue({ rows: [] });
});

it('checks each running and completed task even when they share the same source revision', async () => {
  const spec = {
    goal: '复习', workerProfile: 'deep_analyst', settingsRevision: 2,
    sourceFactRev: { id, revision: 1, accessEpoch: '1' },
  };
  mocks.fact.mockImplementation(async key => key === 'settings'
    ? { ref: { rev: 2 }, value: { enabled: true } } : { ref: { rev: 1 }, accessEpoch: '1' });
  mocks.verify.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  mocks.work.mockResolvedValue({ rows: [{ id: 'a', slot_type: 'working.todo', spec, state: 'blocked', pending: 'waiting' }] });
  mocks.completed.mockResolvedValue({ rows: [{ id: 'b', spec, registered_tick: '10' }] });
  expect(await load()).toMatchObject({ running: [{ id: 'a', title: '复习', state: 'blocked' }], handoffs: [] });
  expect(mocks.verify).toHaveBeenCalledTimes(2);
});

it('keeps the last visible maintenance receipt per note, including receipts outside the twenty calls', async () => {
  mocks.fact.mockResolvedValue({ type: 'activity.workspaceEntry', value: { title: '代数' } });
  const row = { label: 'knowledge-maintenance-v1', state: 'done', result: JSON.stringify({ prepNoteId: id }), started_tick: '20' };
  mocks.effects.mockResolvedValue({ rows: [
    row, ...Array(19).fill({ label: 'teaching-model', result: 'bad json' }),
    { ...row, ended_tick: '9' }, { ...row, fact_erased: true }, { ...row, fact_retracted: true },
  ] });
  const result = await load();
  expect(result.usage.recentCalls).toHaveLength(20);
  expect(result.handoffs).toMatchObject([{ id, tick: '9', title: '整理好了《代数》' }]);
  expect(mocks.fact).toHaveBeenCalledTimes(2);
});

it('filters unpublished or outdated changes, orders ticks numerically and propagates unexpected loading errors', async () => {
  const proposal = (key: string, tick: string) => ({
    type: 'content.correctQuestion', id: key, created_tick: tick, input: { id, expectedRev: 2, patch: { response_schema: {} } },
  });
  mocks.proposals.mockResolvedValue({ rows: [
    proposal('old', '11'), proposal('draft', '12'), proposal('a', '9'), proposal('b', '10'), proposal('c', '10'),
  ] });
  mocks.inspect.mockResolvedValueOnce({ public: { status: 'release_ready', rev: 1 } })
    .mockResolvedValueOnce({ public: { status: 'draft', rev: 2 } })
    .mockResolvedValue({ public: { status: 'release_ready', rev: 2, title: '代数' } });
  expect((await load()).pendingProposals.map(item => item.id)).toEqual(['c', 'b', 'a']);
  mocks.inspect.mockRejectedValueOnce(new Error('load failed'));
  await expect(load()).rejects.toThrow('load failed');
});

it('checks pinned external epochs for each turn and keeps the expanded fact basis', async () => {
  mocks.feedback.mockResolvedValue({ rows: ['9', '8'].map(effective_tick => ({
    effective_tick, slot_key: id, manifest: { inputs: [{ kind: 'slot' }] }, value: { trace: [], evidenceIds: ['other'] },
  })) });
  mocks.inputs.mockResolvedValue([{ id: 'external', kind: 'fact', rev: 3, accessEpoch: '5' }]);
  mocks.witnesses.mockResolvedValue([{ id: 'external', rev: 3, epoch: '5' }]);
  mocks.fact.mockResolvedValueOnce({ accessEpoch: '6' }).mockResolvedValueOnce({ accessEpoch: '5' })
    .mockResolvedValueOnce({ type: 'activity.studyTurn', value: { caseId: 'case', sessionId: id, classroom: true } });
  expect((await load()).recentTools).toMatchObject([{ tick: '8', basisCount: 2, href: `/classroom/${id}` }]);
  expect(mocks.witnesses).toHaveBeenCalledWith(expect.anything(), [{ id: 'external', kind: 'fact', rev: 3, accessEpoch: '5' }]);
  expect(mocks.fact).toHaveBeenNthCalledWith(1, 'external', { mode: 'pinned', rev: 3 });
  expect(mocks.fact).toHaveBeenNthCalledWith(2, 'external', { mode: 'pinned', rev: 3 });
});

it('preloads intake rows together but still checks each document and its linked material', async () => {
  mocks.ids.mockResolvedValue(['hidden', 'visible']);
  mocks.fact.mockResolvedValueOnce(undefined).mockResolvedValueOnce({
    ref: { rev: 3 },
    value: {
      title: '原件', original: { mediaType: 'application/pdf' }, purposePreset: 'learning',
      extraction: { status: 'failed' }, materialId: id,
    },
  }).mockResolvedValueOnce({ type: 'material', ref: { id } });
  expect((await load()).intakeDecisions).toMatchObject([{ id, revision: 3, title: '核对《原件》' }]);
  expect(mocks.preload).toHaveBeenCalledWith(['hidden', 'visible']);
  expect(mocks.gate.mock.calls.map(([purpose, key]) => [purpose, key])).toEqual([
    ['storage', 'hidden'], ['storage', 'visible'], ['storage', id],
  ]);
});

it('checks teaching first for feedback, storage first for scopes, and storage only for cloud intake', async () => {
  mocks.work.mockResolvedValue({ rows: [
    { id: 'a', slot_type: 'activity.studyFeedback', slot_key: id },
    { id: 'b', slot_type: 'other', scope_keys: { paperId: id } },
    { id: 'c', slot_type: 'capture.cloudIntake', slot_key: id },
  ] });
  mocks.gate.mockResolvedValueOnce(undefined).mockResolvedValueOnce({})
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce({}).mockResolvedValueOnce(undefined);
  expect((await load()).running.map(item => item.id)).toEqual(['a', 'b']);
  expect(mocks.gate.mock.calls.map(([purpose]) => purpose)).toEqual(['teaching', 'storage', 'storage', 'teaching', 'storage']);
});
