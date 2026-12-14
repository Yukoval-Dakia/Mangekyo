import { beforeEach, expect, it, vi } from 'vitest';
import { factId, stableId, type Db, type Tick } from '@mangekyo/kernel/host-api';
import { openWorkspaceTools, type WorkspaceWitness } from '../workspace-agent.ts';

const turn = stableId('workspace-replay');
const id = factId(stableId(turn, 'answer'));
const answer = { id, rev: 1, epoch: '3', type: 'activity.studyRecord' };
const sourceRef = { v: 1, fact: { id, rev: 1, type: answer.type }, anchor: { kind: 'whole' } };
const replay = vi.fn<() => Promise<string>>();
const track = vi.fn();
const authorize = vi.fn(async () => {});
const reopen = vi.fn(async (w: { id: string; rev: number; accessEpoch: string; type?: string }) => ({
  ref: { id: w.id, rev: w.rev }, type: w.type ?? 'content.asset', accessEpoch: w.accessEpoch,
}));
const write = vi.fn(async ({ input }: { input: { id: string } }) => ({ state: 'done', wrote: [{ id: input.id, rev: 1 }] }));

const unedited = vi.fn(async () => true);
const propose = vi.fn(async ({ id }: { id: string }) => ({
  state: 'proposed', commandId: id, proposals: [id], wrote: [],
}));

vi.mock('@mangekyo/kernel/host-api', async load => ({
  ...await load<object>(), recordLocalRead: () => replay(), isUneditedCompanionDraft: () => unedited(),
}));
vi.mock('../../core/identity.ts', async load => ({
  ...await load<object>(), studioModule: async () => ({}),
  studioHost: () => ({
    snapshot: (read: (tx: object) => unknown) => read({}), trackingReader: () => ({}),
    commandHandler: () => write, boundHandler: () => Object.assign(write, { propose }),
  }),
}));
vi.mock('../../core/external-source-host.ts', async load => ({
  ...await load<object>(), createExternalSourceReader: () => ({ reopen }),
  confirmExternalSourceRead: (_db: Db, _learner: string, read: (tx: object) => unknown) => read({}),
}));

function tools(jitBasis: WorkspaceWitness[] = []) {
  return openWorkspaceTools({ db: {} as Db, turn, prior: [], jitBasis, track, authorize, maySend: () => true });
}

beforeEach(() => { vi.clearAllMocks(); });

it('waits for the preceding read and admits only the opened answer revision as observation evidence', async () => {
  const workspace = tools();
  const newer = { ...answer, rev: 2 };
  const text = JSON.stringify({ items: [{ id, sourceRef, content: '原答' }] });
  replay.mockResolvedValueOnce(JSON.stringify({ text, witnesses: [answer, newer], sourceProjection: 1 }));
  const prior = Promise.withResolvers<void>();
  const read = workspace.executeRead('open_learning', { refs: id }, 1, prior.promise);
  await Promise.resolve();
  expect(replay).toHaveBeenCalledOnce();
  expect(reopen).not.toHaveBeenCalled();
  prior.resolve();
  expect(await read).toBe(text);
  expect(track.mock.calls).toEqual([[answer, true], [newer, true]]);
  const observe = (rev: number) => workspace.execute('record_observation', {
    title: '推断', text: '观察', evidence_refs: [JSON.stringify({ ...sourceRef, fact: { ...sourceRef.fact, rev } })],
  }, 2);
  expect(JSON.parse(await observe(2))).toMatchObject({ code: 'evidence_not_opened' });
  expect(write).not.toHaveBeenCalled();
  expect(JSON.parse(await observe(1))).toMatchObject({ status: 'saved' });
  expect(write).toHaveBeenCalledWith(expect.objectContaining({
    input: expect.objectContaining({ basis: [{ id, rev: 1, epoch: '3' }] }),
  }));
});

it('rejects a conflicting access epoch before dispatching a write', async () => {
  const workspace = tools([{ ...answer, epoch: '4' }]);
  replay.mockResolvedValueOnce(JSON.stringify({ text: JSON.stringify({ id, sourceRef }), witnesses: [answer], sourceProjection: 1 }));
  await workspace.execute('read_workspace', { id }, 1);
  const result = await workspace.execute('save_workspace', { kind: 'page', body: '摘要', title: '教材' }, 2);
  expect(JSON.parse(result)).toMatchObject({ code: 'basis_stale', field: 'evidence_refs' });
  expect(write).not.toHaveBeenCalled();
});

it('rejects obsolete whole-note and workbook receipts before reopening or tracking any witness', async () => {
  const workspace = tools();
  for (const [type, message] of [
    ['activity.organizerNote', '笔记读取规则已变化'], ['activity.workbookAttempt', '作答依据已变化'],
  ] as const) {
    const text = JSON.stringify({ id, sourceRef: { ...sourceRef, fact: { ...sourceRef.fact, type } } });
    replay.mockResolvedValueOnce(JSON.stringify({ text, witnesses: [{ ...answer, type }] }));
    await expect(workspace.execute('read_workspace', { id }, 1)).rejects.toThrow(message);
  }
  expect(reopen).not.toHaveBeenCalled();
  expect(track).not.toHaveBeenCalled();
});

it('selects the exact pinned question revision and retains the primary command as the undo receipt', async () => {
  const workspace = openWorkspaceTools({
    db: {} as Db, turn, prior: [], track, authorize, maySend: () => true, narrowSaves: true,
    draftBasis: () => [1, 2].map(rev => ({ id, rev, epoch: '3' as Tick })),
  });
  const edit = (rev: number) => workspace.execute('save_question', { ref: id, expected_rev: rev, patch: { title: '修订' } }, rev);
  expect(JSON.parse(await edit(3))).toMatchObject({ code: 'version_conflict', field: 'expected_rev' });
  expect(write).not.toHaveBeenCalled();
  const result = JSON.parse(await edit(1));
  expect(reopen.mock.calls.map(([pin]) => pin.rev)).toEqual([2, 1]);
  expect(result).toMatchObject({ ok: true, data: { ref: id } });
  expect(workspace.writes()).toEqual([{
    id, rev: 1, title: '修订', question: { status: 'saved', undo_token: result.data.commandId },
  }]);
});

it('MAN-302 requests confirmation for learner-edited question blocks without writing the patch', async () => {
  unedited.mockResolvedValueOnce(false);
  const workspace = openWorkspaceTools({
    db: {} as Db, turn, prior: [], track, authorize, maySend: () => true, narrowSaves: true,
    draftBasis: () => [{ id, rev: 2, epoch: '3' as Tick }],
  });
  const patch = { title: '修订' };
  const result = JSON.parse(await workspace.execute('save_question', { ref: id, expected_rev: 2, patch }, 4));
  expect(result).toMatchObject({ ok: true, data: { ref: id, rev: 2, status: 'proposed', confirmationRequired: true } });
  expect(write).not.toHaveBeenCalled();
  expect(propose).toHaveBeenCalledWith(expect.objectContaining({
    type: 'content.correctQuestion', input: expect.objectContaining({ id, expectedRev: 2, patch }),
  }));
  expect(workspace.writes()).toMatchObject([{ question: { status: 'proposed', proposalId: result.data.proposalId } }]);
});
