import { expect, it } from 'vitest';
import { factId, readLearnerClock, type Db, type Revision } from '@mangekyo/kernel/host-api';
import { locateQuoteInBlocks } from '@mangekyo/module-capture/views/passage-location';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { displayPaperItems, mutateFactAccess, seedStudioFact, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { createBusSurfaceRoutePack, encodePassageRef, passagePayloadFromProjection } from '../bus-surface.ts';

const id = (key: string) => factId(stableId('man119', key));
const scope = { learner: studioLearner };
const endpoint = (kind: string, key: string, blockId?: string) => ({
  kind, sourceUse: { id: id(key), rev: 1, accessEpoch: '0' }, ...(blockId ? { blockId } : {}),
});
const edge = (kind: string, from: ReturnType<typeof endpoint>, to: ReturnType<typeof endpoint>) =>
  ({ kind, from, to, scope: '运动', sourceUses: [from.sourceUse, to.sourceUse] });
const concept = endpoint('concept', 'speed');
const text = '速度是位移对时间的变化率。';
const block = (id: string, text: string) => ({ id, parentId: null, body: { kind: 'text', text } });
const teaching = ['storage', 'teaching'];
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const tiers = ['save_only', 'turn_only', 'ephemeral_24h'];

async function seed(db: Db) {
  await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    const put = (key: string, type: string, data: object) => seedStudioFact(tx, tick, id(key), type, data, teaching);
    await put('speed', 'content.asset', { kind: 'concept', title: '速度', blocks: [] });
    await put('external', 'capture.source', { kind: 'external', connectorId: 'missing', sourceSelectionId: id('missing') });
    for (const key of ['book', 'old', 'weak', ...tiers]) {
      await put(key, 'content.textbookPage', {
        title: key === 'book' ? '运动' : '速度笔记',
        blocks: [block('b', key === 'book' ? '匀速运动' : text), block('other', text)],
        ...(tiers.includes(key) ? { purposePreset: key } : {}),
      });
      await put('edge-' + key, 'content.knowledgeEdge', {
        ...edge('explains', endpoint('chapter', key, 'b'), concept), ...(key === 'weak' ? { confidence: 0.1 } : {}),
      });
    }
  }));
}

async function note(db: Db, key: string, note: string, days = 40, source = 'old', blockId = 'b', extra = {}, author = 'learner') {
  const createdAt = daysAgo(days);
  const projection = locateQuoteInBlocks([{ id: blockId, text }], { blockId, quote: text })!;
  const ref = encodePassageRef(passagePayloadFromProjection(id(source), 1 as Revision, projection));
  await db.tx(scope, tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id(key), 'activity.passageAnnotation', {
    annotationId: id(key), sourceId: id(source), kind: 'note', requestId: key, createdAt, updatedAt: createdAt, note,
    ref, rev: 1, anchor: { blockId }, basis: [{ id: id(source), rev: 1, epoch: '0' }], ...extra,
  }, teaching, { author })));
}

type ResponseBody = {
  ambientBacklinks: { ref: string; ageDays: number; relationLabel: string; excerpt: string }[];
  ambientPassage?: { quote: string; href: string };
};
async function setup(db: Db) {
  await seed(db);
  const http = await startStudioHttp(db, { routePacks: [createBusSurfaceRoutePack(db)] });
  const api = studioJsonApi<ResponseBody>(http.origin, { strict: true });
  const read = async (ref?: string, blockId = 'b') => {
    const params = new URLSearchParams({ sourceId: id('book'), rev: '1', blockId });
    if (ref !== undefined) {
      params.set('mode', 'ambient');
      params.set('ref', ref);
    }
    const response = await api('GET', '/api/bus/reading-aids?' + params);
    expect(response.status).toBe(200);
    return response.body;
  };
  const hidden = async (ref: string) => {
    for (const result of [await read(), await read(ref)]) {
      expect(result.ambientBacklinks).toEqual([]);
      expect(result.ambientPassage).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('水流');
    }
  };
  return { read, hidden, close: http.close };
}

it('只显示聚焦块关联的个人原注，满 21 天才可见，超过两条时截断', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const { read, close } = await setup(db);
    try {
      const secret = '类比：速度就像水流。';
      await note(db, 'recent', secret, 20);
      await note(db, 'edited', secret, 60, 'old', 'b', { updatedAt: daysAgo(2) });
      await note(db, 'plain', '记得再看一下边界。');
      await note(db, 'different', secret, 90, 'old', 'other');
      await note(db, 'uncertain', secret, 90, 'weak');
      await note(db, 'stale-rev', secret, 90, 'old', 'b', { rev: 2 });
      await note(db, 'stale-epoch', secret, 90, 'old', 'b', { basis: [{ id: id('old'), rev: 1, epoch: '1' }] });
      await note(db, 'external-note', secret, 90, 'old', 'b', {
        basis: [{ id: id('old'), rev: 1, epoch: '0' }, { id: id('external'), rev: 1, epoch: '0' }],
      });
      await note(db, 'deleted', secret, 40, 'old', 'b', { deleted: true });
      await note(db, 'agent', secret, 40, 'old', 'b', {}, 'agent');
      await note(db, 'broken', secret, 40, 'old', 'b', { ref: 'mkref1.invalid' });
      for (const tier of tiers) {
        await note(db, 'source-' + tier, secret, 40, tier);
        await note(db, 'preset-' + tier, secret, 40, 'old', 'b', { purposePreset: tier });
      }
      expect((await read()).ambientBacklinks).toEqual([]);
      await note(db, 'exact', '反例：折返时位移为零。后句不展示。', 21);
      await note(db, 'analogy', secret, 90);
      const before = await db.snapshot(scope, readLearnerClock);
      const links = await read();
      expect(links.ambientPassage).toBeUndefined();
      expect(links.ambientBacklinks).toHaveLength(2);
      expect(links.ambientBacklinks).toContainEqual({
        ref: expect.any(String), ageDays: 21, relationLabel: '构成边界反例', excerpt: '反例：折返时位移为零。',
      });
      expect(links.ambientBacklinks).toContainEqual({
        ref: expect.any(String), ageDays: 90, relationLabel: '你 3 个月前的类比', excerpt: secret,
      });
      for (const { ref } of links.ambientBacklinks) {
        const detail = await read(ref);
        expect(detail.ambientBacklinks).toHaveLength(1);
        expect(detail.ambientPassage?.quote).toBe(text);
        expect((await read(ref + 'x')).ambientBacklinks).toEqual([]);
        expect((await read(ref, 'other')).ambientPassage).toBeUndefined();
      }
      expect(await db.snapshot(scope, readLearnerClock)).toBe(before);
      await note(db, 'third', '反例：绕圈时速度方向改变。');
      expect((await read()).ambientBacklinks).toHaveLength(2);
    } finally {
      await close();
    }
  }, { postgres: false });
}, 30_000);

it('列表与固定预览同时隔离受限用途、撤权、代次变化、撤回与墓碑', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const { read, hidden, close } = await setup(db);
    try {
      await note(db, 'mine', '类比：速度就像水流。');
      const ref = (await read()).ambientBacklinks[0]!.ref;
      for (const key of ['book', 'old', 'mine', 'edge-old', 'speed']) {
        for (const purpose of [['storage'], ...tiers.map(tier => [...teaching, tier])]) {
          await mutateFactAccess(db, id(key), { purpose });
          await hidden(ref);
          await mutateFactAccess(db, id(key), { purpose: teaching });
        }
      }
      await mutateFactAccess(db, id('mine'), { bumpEpoch: true });
      expect((await read(ref)).ambientBacklinks).toEqual([]);
      const renewed = (await read()).ambientBacklinks[0]!.ref;
      expect(renewed).not.toBe(ref);
      await mutateFactAccess(db, id('mine'), { retract: true });
      await hidden(renewed);
      await note(db, 'next', '类比：速度就像水流。');
      const next = (await read()).ambientBacklinks[0]!.ref;
      await db.tx(scope, tx => tx.insert('tombstones', { learner_id: studioLearner, id: id('old'), kind: 'fact', generation: '1' }));
      await hidden(next);
    } finally {
      await close();
    }
  }, { postgres: false });
}, 30_000);

it('获准的独立作答经核验的先修边浮现，撤销原卷教学用途即消失', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const { read, hidden, close } = await setup(db);
    try {
      const [activity] = await loadStudioTestModules('activity');
      const { send } = studioTestCommands(db, [activity], 'man119-commands', 'storage');
      const prior = endpoint('concept', 'prior');
      const dependency = edge('prereq_of', prior, concept);
      await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
        const put = (key: string, type: string, data: object) => seedStudioFact(tx, tick, id(key), type, data, teaching);
        await put('prior', 'content.asset', { kind: 'concept', title: '位移', blocks: [] });
        await put('question', 'content.asset', simpleQuestionAsset('计算位移'));
        await put('proof', 'content.knowledgeEdgeEvidence', { method: 'independent_check', edge: dependency });
        await put('dependency', 'content.knowledgeEdge', { ...dependency, verification: endpoint('concept', 'proof').sourceUse });
        await put('targets', 'content.knowledgeEdge', edge('targets_concept', endpoint('question', 'question'), prior));
      }));
      const answer = '先选定正方向，再用末位置减去初位置。';
      await send('activity.saveWorkbookPaper', 'paper', {
        id: id('paper'), data: { title: '位移', savedAt: daysAgo(50), questions: [{
          id: 'q', kind: 'exact', prompt: '计算位移', answers: [answer], selfCheck: false, explanation: null,
          sourceQuestionRef: { id: id('question'), rev: 1 },
        }] },
      });
      const grant = (key: string) =>
        send('activity.setWorkspaceTeaching', key + '-grant', { id: id(key), expectedRev: 1, enabled: true });
      await grant('paper');
      await displayPaperItems(openWorkbook(db, activity), id('paper'), 2, ['q']);
      await send('activity.submitWorkbookAttempt', 'attempt', {
        id: id('attempt'), data: { paperId: id('paper'), requestId: 'man119-attempt', submittedAt: daysAgo(42), answers: { q: answer } },
      });
      expect((await read()).ambientBacklinks).toEqual([]);
      await grant('attempt');
      const links = (await read()).ambientBacklinks;
      expect(links).toMatchObject([{ relationLabel: '先修根源', excerpt: answer, ageDays: 42 }]);
      const ref = links[0]!.ref;
      expect((await read(ref)).ambientPassage?.quote).toBe(answer);
      await mutateFactAccess(db, id('paper'), { purpose: ['storage'] });
      await hidden(ref);
    } finally {
      await close();
    }
  }, { postgres: false });
}, 30_000);
