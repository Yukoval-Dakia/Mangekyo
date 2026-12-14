import { expect, it } from 'vitest';
import { factId, listLiveFactRows, type Db } from '@mangekyo/kernel/host-api';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { mockProviderSettings } from '../../companion/test/fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { intakeIdFor, stableId, studioLearner } from '../../core/identity.ts';
import { openKnowledgeMaintenance } from '../research-maintenance.ts';
import { openOvernightDigest } from '../overnight-digest.ts';
import { openTransparency } from '../transparency.ts';

const id = (key: string) => factId(stableId('man129', key));
const scope = { learner: studioLearner };
const grant = ['storage', 'teaching'];
const type = 'activity.textMaterial';
const conceptId = id('speed');
const captured = [id('early'), id('later')];
async function seed(db: Db) {
  const now = Date.now();
  await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, conceptId, 'content.asset', { kind: 'concept', title: '速度', blocks: [] }, grant);
    const add = (name: string, title: string, age: number, purpose = grant, extra = {}) => seedStudioFact(tx, tick, id(name), type, {
      title, text: title + '的正文', savedAt: new Date(now - age).toISOString(), ...extra,
    }, purpose);
    await add('later', '速度手记', 1000);
    await add('early', '黑板照片', 3000);
    const document = intakeIdFor(id('early'));
    await seedStudioFact(tx, tick, document, 'activity.intakeDocument', {
      materialId: id('early'), title: '黑板照片', purposePreset: 'learning', original: { kind: 'photo' },
    }, grant);
    const from = { id: document, rev: 1, accessEpoch: '0' };
    const to = { id: conceptId, rev: 1, accessEpoch: '0' };
    await seedStudioFact(tx, tick, id('edge'), 'content.knowledgeEdge', {
      kind: 'related_to', scope: '力学', sourceUses: [from, to],
      from: { kind: 'source', sourceUse: from }, to: { kind: 'concept', sourceUse: to },
    }, grant);
    await add('held', '速度私密暂缓', 1000);
    await seedStudioFact(tx, tick, id('hold'), memoryHoldType, { target: id('held'), held: true }, ['storage']);
    await add('storage', '速度私密存档', 1000, ['storage']);
    for (const purposePreset of ['save_only', 'turn_only', 'ephemeral_24h', 'turn-only:abc']) {
      await add(purposePreset, '速度私密' + purposePreset, 1000, grant, { purposePreset });
    }
    await add('paired', '速度私密原件', 2000);
    await seedStudioFact(tx, tick, intakeIdFor(id('paired')), 'activity.intakeDocument', {
      materialId: id('paired'), title: '私密凭据', purposePreset: 'save_only',
    }, ['storage']);
    const privateUse = { ...from, id: intakeIdFor(id('paired')) };
    await seedStudioFact(tx, tick, id('private-link'), 'content.knowledgeEdge', {
      kind: 'related_to', scope: '力学', sourceUses: [privateUse, to],
      from: { kind: 'source', sourceUse: privateUse }, to: { kind: 'concept', sourceUse: to },
    }, ['storage']);
  }));
}

it('MAN-129 图谱 HTTP 只归束获准学习的同主题碎片，撤权后不足两处即收起', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await seed(db);
    const { origin, close } = await startStudioHttp(db, { transparency: openTransparency(db) });
    const api = studioJsonApi<Awaited<ReturnType<ReturnType<typeof openTransparency>['knowledgeGraph']>>>(origin);
    try {
      const result = await api('GET', '/api/knowledge/graph');
      expect(result.status).toBe(200);
      const group = result.body.nodes[0]?.recentHomedFragments;
      expect(group?.items.map(item => item.id)).toEqual(captured);
      expect(JSON.stringify(result.body)).not.toContain('私密');
      await mutateFactAccess(db, id('early'), { purpose: ['storage'] });
      expect((await api('GET', '/api/knowledge/graph')).body.nodes[0]?.recentHomedFragments).toBeUndefined();
    } finally { await close(); }
  }, { postgres: false });
}, 20_000);

it('MAN-129 备课与编写优先采用新碎片，实际引用才进轻札，撤权后不再显示标题', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    await seed(db);
    const [activity, content] = await loadStudioTestModules('activity', 'content');
    const usage = { model: 'fixture-model', durationMs: 1 };
    const calls: unknown[] = [];
    const maintenance = openKnowledgeMaintenance(db, {
      activity, content, carePause: { paused: async () => false },
      loadProvider: async () => mockProviderSettings({ baseUrl: 'https://api.example.com/v1' }),
      agent: async context => {
        calls.push(context);
        const pageId = context.textbookTarget?.pageId;
        if (pageId) return { usage, proposal: {
          shouldAct: true, rationale: '补充新例题', suggestedEdges: [], suggestedSummaryUpdates: [],
          suggestedTextbookUpdates: [{ pageId, changeSummary: '补充图像', rationale: '新材料', suggestedAddition: '区分两种速度。' }],
        } };
        const page = { mode: 'full' as const, title: '速度', conceptIds: [conceptId], sourceIds: captured, basis: '学习记录' };
        return { usage, proposal: {
          shouldAct: true, rationale: '根据交入整理', suggestedEdges: [], suggestedSummaryUpdates: [], suggestedTextbookPages: [page],
        } };
      },
      authorTextbook: async context => {
        calls.push(context);
        return { usage, draft: {
          mode: 'full', title: '速度', summary: '速度的方向', tags: [], sourceIds: [id('early')],
          sections: [
            { kind: 'overview', heading: '要点', body: '先看方向。' },
            { kind: 'pitfall', heading: '易错点', body: '再比较大小。' },
          ],
        } };
      },
    });
    const result = await maintenance.run();
    expect(calls[0]).toMatchObject({ textbookTarget: { sourceIds: captured } });
    expect(calls[1]).toMatchObject({ sourceSnippets: captured.map(id => ({ id })) });
    expect(JSON.stringify(calls)).not.toContain('私密');
    expect(result).toMatchObject({ authoredTextbookPages: 1 });
    const [page] = await db.snapshot(scope, tx => listLiveFactRows(tx, { types: ['content.textbookPage'] }));
    expect(page?.data).toMatchObject({ basis: expect.arrayContaining(captured.map(id => expect.objectContaining({ id }))) });
    expect((await openTransparency(db).knowledgeGraph()).nodes[0]?.recentHomedFragments).toBeUndefined();
    const digest = openOvernightDigest({ db, learner: studioLearner });
    const basis = async () => (await digest.read()).outcomes[0]?.basis;
    expect(await basis()).toContain('结合你近三天交入的《黑板照片》');
    expect(await basis()).not.toContain('速度手记');
    await mutateFactAccess(db, id('early'), { purpose: ['storage'] });
    expect(await basis()).toBe('依据你近期的学习记录与已授权资料整理');
    await mutateFactAccess(db, id('early'), { purpose: grant });
    const future = Date.now() + 10 * 60_000;
    await db.tx(scope, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('new'), type, {
      title: '速度图像', text: '区分两种速度', savedAt: new Date().toISOString(),
    }, grant)));
    const revision = await maintenance.run({ now: () => new Date(future) });
    expect(calls[2]).toMatchObject({ textbookTarget: { pageId: page?.id, sourceIds: [id('new')] } });
    expect(revision).toMatchObject({ proposedTextbookUpdates: 1 });
    const next = openOvernightDigest({ db, learner: studioLearner, now: () => future });
    const outcomes = (await next.read()).outcomes;
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ did: '补充了一章活教材', rev: 2, basis: expect.stringContaining('《速度图像》') });
    expect(await next.undo({ requestId: 'undo-revision', undo_token: outcomes[0]!.undoToken })).toMatchObject({ status: 'undone' });
  }, { postgres: false });
}, 20_000);
