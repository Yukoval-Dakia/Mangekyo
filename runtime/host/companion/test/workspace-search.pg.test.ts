import { upsertRetrievalEmbeddings } from '@mangekyo/kernel';
import { expect, vi } from 'vitest';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openLearningTools } from '../learning-tools.ts';
import { openWorkspaceTools, type WorkspaceWitness } from '../workspace-agent.ts';
import { mutateFactAccess, studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('MAN-203 searches real workspace vectors through search_learning and rechecks cached grants', async db => {
  const turn = stableId('workspace vectors');
  const tracked: WorkspaceWitness[] = [];
  const track = (w: WorkspaceWitness, checkAtDispatch?: true) => {
    if (checkAtDispatch) tracked.push(w);
  };
  const authorize = async () => {};
  const maySend = () => true;
  const workspace = openWorkspaceTools({ db, turn, prior: [], authorize, track, maySend });
  const tools = openLearningTools({
    db, turn, workspace, authorize, track, maySend, manageBeliefs: false, trackRetention: () => {},
    authorizeRemote: async () => true, readContext: async () => undefined, saveBelief: async () => '', onDelivered: () => {},
  });
  const search = (query: string, step: number) => tools.execute('search_learning', { query, kind: 'concept' }, {
    step, handles: {}, receiveImage: () => {}, priorRead: Promise.resolve(),
  });
  const model = 'workspace-test';
  const embedding = Array<number>(512).fill(1);
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [{ embedding }] }));
  vi.stubEnv('MANGEKYO_EMBEDDING_URL', '');
  try {
    const title = '惯性定律';
    const { id, rev } = JSON.parse(await workspace.execute('save_workspace', {
      kind: 'concept', title, body: '保持原有运动状态。',
    }, 1));
    expect(await upsertRetrievalEmbeddings(db, studioLearner, [{ factId: id, rev, model, vec: embedding }])).toBe(1);
    const lexical = await search(title, 2);
    expect(lexical).toMatchObject({ ok: true, data: {
      results: [{ id, matched: expect.arrayContaining(['fts']) }],
      recall: {
        receipt: { version: 'recall@1', embedding: { status: 'degraded' } },
        degraded: [{ scene: 'workspace_search', cause: 'embedding_unconfigured' }],
        omissions: [{ reason: 'embedding_unconfigured' }],
      },
    } });
    expect(JSON.stringify(lexical)).not.toContain('semantic');
    vi.stubEnv('MANGEKYO_EMBEDDING_URL', 'http://127.0.0.1:9876');
    vi.stubEnv('MANGEKYO_EMBEDDING_MODEL', model);
    vi.stubEnv('MANGEKYO_EMBEDDING_DIM', '512');
    await search('', 3);
    expect(request).not.toHaveBeenCalled();

    const query = '牛顿第一法则';
    tracked.length = 0;
    const hit = await search(query, 4);
    expect(hit).toMatchObject({ ok: true, data: {
      results: [{ id, rev, title, matched: ['semantic'] }],
      recall: { receipt: { version: 'recall@1', embedding: { status: 'used', model } }, degraded: [] },
    } });
    expect(JSON.stringify(hit)).not.toMatch(/相关知识点|vectorMatches|witnesses|keypoints/u);
    expect(tracked).toContainEqual(expect.objectContaining({ id, rev, epoch: '0' }));
    expect(await search(query, 4)).toEqual(hit);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await search(title, 5)).toMatchObject({ ok: true, data: {
      results: [{ id, matched: expect.arrayContaining(['fts', 'semantic']) }],
    } });
    expect(request).toHaveBeenCalledTimes(2);
    vi.stubEnv('MANGEKYO_EMBEDDING_MODEL', 'other-model');
    const unmatched = await search(title, 7);
    expect(unmatched).toMatchObject({ ok: true, data: {
      results: [{ id, matched: expect.arrayContaining(['fts']) }],
      recall: { receipt: { embedding: { status: 'used', model: 'other-model' } } },
    } });
    expect(JSON.stringify(unmatched)).not.toContain('semantic');
    vi.stubEnv('MANGEKYO_EMBEDDING_MODEL', model);
    const denied = openWorkspaceTools({ db, turn: stableId('denied'), prior: [], authorize, track, maySend: fact => fact.ref.id !== id });
    const calls = request.mock.calls.length;
    const blocked = await denied.execute('search_workspace', { query: '未授权的关联搜索', related: id }, 8);
    expect(blocked).not.toContain(title);
    expect(request).toHaveBeenCalledTimes(calls);
    const hidden = await denied.execute('search_workspace', { query }, 1);
    expect(JSON.parse(hidden)).toMatchObject({ results: [] });
    expect(hidden).not.toContain(title);
    expect(hidden).not.toContain(id);
    await mutateFactAccess(db, id, { purpose: ['storage'], bumpEpoch: true });
    expect(await search(query, 4)).toMatchObject({ ok: false, code: 'basis_stale' });
    expect(await search(query, 6)).toMatchObject({ ok: true, data: { results: [] } });
  } finally {
    request.mockRestore();
    vi.unstubAllEnvs();
  }
});
