import { expect, it } from 'vitest';
import { factId, readLearnerClock, type Db, type Revision } from '@mangekyo/kernel/host-api';
import { locateQuoteInBlocks } from '@mangekyo/module-capture/views/passage-location';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { openWorkspaceAccess } from '../../companion/workspace-access.ts';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { displayPaperItems, mutateFactAccess, seedStudioFact, simpleQuestionAsset } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { intakeIdFor, stableId, studioLearner } from '../../core/identity.ts';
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
  return { read, hidden, api, close: http.close };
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
    const { read, hidden, api, close } = await setup(db);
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
      const bookProj = locateQuoteInBlocks([{ id: 'b', text: '匀速运动' }], { blockId: 'b', quote: '匀速运动' })!;
      const oldProj = locateQuoteInBlocks([{ id: 'b', text }], { blockId: 'b', quote: text })!;
      const cmpParams = new URLSearchParams({ sourceId: id('book'), rev: '1', blockId: 'b', mode: 'comparison' });
      cmpParams.append('ref', encodePassageRef(passagePayloadFromProjection(id('book'), 1 as Revision, bookProj)));
      cmpParams.append('ref', encodePassageRef(passagePayloadFromProjection(id('old'), 1 as Revision, oldProj)));
      const cmpDetail = await api('GET', '/api/bus/reading-aids?' + cmpParams);
      expect(cmpDetail.status).toBe(200);
      expect(cmpDetail.body.ambientBacklinks).toMatchObject([{ relationLabel: '先修根源', excerpt: answer, ageDays: 42 }]);
      await mutateFactAccess(db, id('paper'), { purpose: ['storage'] });
      await hidden(ref);
    } finally {
      await close();
    }
  }, { postgres: false });
}, 30_000);

it('经真实批注命令创建后默认私密，显式授予教学用途后浮现历史回响，撤权即隐藏', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const { read, hidden, api, close } = await setup(db);
    try {
      const [activity, content, capture, plan] = await loadStudioTestModules('activity', 'content', 'capture', 'plan');
      const { send } = studioTestCommands(db, [activity], 'man119-note-auth', 'storage');
      const access = openWorkspaceAccess(db, activity, content, capture, plan);
      const createdAt = daysAgo(30);
      const projection = locateQuoteInBlocks([{ id: 'b', text }], { blockId: 'b', quote: text })!;
      const passageRef = encodePassageRef(passagePayloadFromProjection(id('old'), 1 as Revision, projection));
      const annId = id('real-note');
      await send('activity.savePassageAnnotation', 'create-note', {
        digest: 'a'.repeat(64), expectedRev: null,
        data: {
          annotationId: annId, sourceId: id('old'), requestId: 'req-real-note', kind: 'note',
          ref: passageRef, rev: 1, anchor: { blockId: 'b' }, note: '类比：速度就像水流。',
          createdAt, updatedAt: createdAt, basis: [{ id: id('old'), rev: 1, epoch: '0' }],
        },
      });
      expect((await read()).ambientBacklinks).toEqual([]);
      const listedBefore = await api('GET', '/api/bus/annotations?sourceId=' + id('old'));
      expect(listedBefore.status).toBe(200);
      expect((listedBefore.body as unknown as { items: unknown[] }).items).toMatchObject([
        { annotationId: annId, factRev: 1, teaching: false },
      ]);
      await expect(access.setTeaching(annId, {
        expectedRev: 1, enabled: true, purpose: 'background-research',
      })).rejects.toMatchObject({ status: 404 });
      const granted = await access.setTeaching(annId, { expectedRev: 1, enabled: true });
      expect(granted).toMatchObject({ id: annId, rev: 2, teaching: true, changed: true });
      const listedAfter = await api('GET', '/api/bus/annotations?sourceId=' + id('old'));
      expect((listedAfter.body as unknown as { items: unknown[] }).items).toMatchObject([
        { annotationId: annId, factRev: 2, teaching: true },
      ]);
      const links = (await read()).ambientBacklinks;
      expect(links).toMatchObject([{ relationLabel: '你 1 个月前的类比', excerpt: '类比：速度就像水流。', ageDays: 30 }]);
      const ref = links[0]!.ref;
      expect((await read(ref)).ambientPassage?.quote).toBe(text);
      const revoked = await access.setTeaching(annId, { expectedRev: 2, enabled: false });
      expect(revoked).toMatchObject({ id: annId, rev: 3, teaching: false, changed: true });
      await hidden(ref);
    } finally {
      await close();
    }
  }, { postgres: false });
}, 30_000);

it('积累超过 256 条无关来源批注后仍能按关联来源命中并预览历史回响', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const { read, close } = await setup(db);
    try {
      const createdAt = daysAgo(40);
      const otherSource = id('unrelated-source');
      const otherProj = locateQuoteInBlocks([{ id: 'b', text }], { blockId: 'b', quote: text })!;
      const otherRef = encodePassageRef(passagePayloadFromProjection(otherSource, 1 as Revision, otherProj));
      const targetId = factId('Z'.repeat(26));
      await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, otherSource, 'content.textbookPage', {
          title: '无关章节', blocks: [block('b', text)],
        }, teaching);
        for (let i = 0; i < 260; i++) {
          const fillerId = factId('0'.repeat(22) + String(i).padStart(4, '0'));
          await seedStudioFact(tx, tick, fillerId, 'activity.passageAnnotation', {
            annotationId: fillerId, sourceId: otherSource, kind: 'note', requestId: 'fill-' + i,
            createdAt, updatedAt: createdAt, note: '类比：无关批注内容。', ref: otherRef, rev: 1,
            anchor: { blockId: 'b' }, basis: [{ id: otherSource, rev: 1, epoch: '0' }],
          }, teaching, { author: 'learner' });
        }
        const targetRef = encodePassageRef(passagePayloadFromProjection(id('old'), 1 as Revision, otherProj));
        await seedStudioFact(tx, tick, targetId, 'activity.passageAnnotation', {
          annotationId: targetId, sourceId: id('old'), kind: 'note', requestId: 'late-target',
          createdAt, updatedAt: createdAt, note: '类比：速度就像水流。', ref: targetRef, rev: 1,
          anchor: { blockId: 'b' }, basis: [{ id: id('old'), rev: 1, epoch: '0' }],
        }, teaching, { author: 'learner' });
      }));
      const links = (await read()).ambientBacklinks;
      expect(links).toMatchObject([{ relationLabel: '你 1 个月前的类比', excerpt: '类比：速度就像水流。', ageDays: 40 }]);
      expect((await read(links[0]!.ref)).ambientPassage?.quote).toBe(text);
    } finally {
      await close();
    }
  }, { postgres: false });
}, 30_000);

it('材料阅读页 own: 前缀批注经显式授教学权后浮现历史回响，撤掉交入原件授权即隐藏', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const { read, hidden, api, close } = await setup(db);
    try {
      const [activity, content, capture, plan] = await loadStudioTestModules('activity', 'content', 'capture', 'plan');
      const { send } = studioTestCommands(db, [activity], 'man119-own-anchor', 'storage');
      const access = openWorkspaceAccess(db, activity, content, capture, plan);
      const matId = id('mat-own');
      const intakeId = intakeIdFor(matId);
      await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
        await seedStudioFact(tx, tick, matId, 'activity.textMaterial', {
          title: '物理笔记材料', text: '旧文本', kind: 'text',
        }, teaching);
        await seedStudioFact(tx, tick, intakeId, 'activity.intakeDocument', {
          materialId: matId, title: '物理笔记材料',
          original: { name: 'note.txt', mediaType: 'text/plain', size: 12, sha256: 'b'.repeat(64) },
          extraction: {
            status: 'ok', method: 'utf8', text, error: null, warnings: [], pages: null, truncated: false, characterCount: text.length,
          },
        }, teaching);
        await seedStudioFact(tx, tick, id('edge-mat-own'), 'content.knowledgeEdge', {
          ...edge('explains', { kind: 'source', sourceUse: { id: intakeId, rev: 1, accessEpoch: '0' } }, concept),
        }, teaching);
      }));
      const issued = await api('POST', '/api/bus/own-anchors', {
        id: matId, quote: text, start: 0, end: text.length,
      });
      expect(issued.status).toBe(201);
      const ownRef = (issued.body as unknown as { ref: string; anchor: Record<string, unknown> }).ref;
      expect(ownRef.startsWith('own:')).toBe(true);
      const annId = id('mat-own-note');
      const createdAt = daysAgo(35);
      await send('activity.savePassageAnnotation', 'create-own-note', {
        digest: 'c'.repeat(64), expectedRev: null,
        data: {
          annotationId: annId, sourceId: matId, requestId: 'req-own-note', kind: 'note',
          ref: ownRef, rev: 1, anchor: { blockId: 'text' }, note: '类比：速度就像水流。',
          createdAt, updatedAt: createdAt,
          basis: [{ id: matId, rev: 1, epoch: '0' }, { id: intakeId, rev: 1, epoch: '0' }],
        },
      });
      expect((await read()).ambientBacklinks).toEqual([]);
      await access.setTeaching(annId, { expectedRev: 1, enabled: true });
      const links = (await read()).ambientBacklinks;
      expect(links).toMatchObject([{ relationLabel: '你 1 个月前的类比', excerpt: '类比：速度就像水流。', ageDays: 35 }]);
      const ref = links[0]!.ref;
      expect((await read(ref)).ambientPassage?.quote).toBe(text);
      await mutateFactAccess(db, intakeId, { purpose: ['storage'] });
      await hidden(ref);
    } finally {
      await close();
    }
  }, { postgres: false });
}, 30_000);
