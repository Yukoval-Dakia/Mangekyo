import { expect, it } from 'vitest';
import { readLearnerClock, type Db, type FactId, type Revision } from '@mangekyo/kernel/host-api';
import { locateQuoteInBlocks } from '@mangekyo/module-capture/views/passage-location';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { openWorkbook } from '../../classroom-workbook/workbook.ts';
import { displayPaperItems, mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { intakeIdFor, studioLearner } from '../../core/identity.ts';
import { encodePassageRef, passagePayloadFromProjection } from '../bus-surface.ts';
import {
  concept, daysAgo, edge, id, note, openActivityCommands, openAmbientBacklinks, openNoteAccess, scope,
  seedPrerequisiteGraph, teaching, text, tiers,
} from './man119-ambient-backlinks-fixture.ts';

const analogy = '类比：速度就像水流。';

async function setup(db: Db) {
  const { api, close } = await openAmbientBacklinks(db);
  const read = async (ref?: string, blockId = 'b') => {
    const params = new URLSearchParams({
      sourceId: id('book'), rev: '1', blockId, ...(ref !== undefined ? { mode: 'ambient', ref } : {}),
    });
    const response = await api('GET', '/api/bus/reading-aids?' + params);
    expect(response.status).toBe(200);
    return response.body;
  };
  const hidden = async (ref: string) => {
    for (const result of [await read(), await read(ref)]) {
      expect([result.ambientBacklinks, result.ambientPassage]).toEqual([[], undefined]);
      expect(JSON.stringify(result)).not.toContain('水流');
    }
  };
  const expectBacklink = async (relationLabel: string, excerpt: string, ageDays: number, quote = text) => {
    const links = (await read()).ambientBacklinks;
    expect(links).toMatchObject([{ relationLabel, excerpt, ageDays }]);
    const ref = links[0]!.ref;
    expect((await read(ref)).ambientPassage?.quote).toBe(quote);
    return ref;
  };
  return { read, hidden, expectBacklink, api, close };
}

function backlinkTest(name: string, run: (db: Db, context: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  it(name, async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const context = await setup(db);
      try { await run(db, context); } finally { await context.close(); }
    }, { postgres: false });
  }, 30_000);
}

async function saveNoteAnnotation(
  send: Awaited<ReturnType<typeof openNoteAccess>>['send'],
  opts: { key: string; digest: string; annotationId: FactId; sourceId: FactId; requestId: string;
    ref: string; blockId: string; days: number; basis: { id: FactId; rev: number; epoch: string }[] },
) {
  const createdAt = daysAgo(opts.days);
  await send('activity.savePassageAnnotation', opts.key, {
    digest: opts.digest.repeat(64), expectedRev: null,
    data: { annotationId: opts.annotationId, sourceId: opts.sourceId, requestId: opts.requestId, kind: 'note',
      ref: opts.ref, rev: 1, anchor: { blockId: opts.blockId }, note: analogy, createdAt, updatedAt: createdAt,
      basis: opts.basis },
  });
}

backlinkTest('只显示聚焦块关联的个人原注，满 21 天才可见，超过两条时截断', async (db, { read }) => {
  const hiddenCases: Parameters<typeof note>[] = [
    [db, 'recent', analogy, 20], [db, 'edited', analogy, 60, 'old', 'b', { updatedAt: daysAgo(2) }],
    [db, 'plain', '记得再看一下边界。'], [db, 'different', analogy, 90, 'old', 'other'],
    [db, 'uncertain', analogy, 90, 'weak'], [db, 'stale-rev', analogy, 90, 'old', 'b', { rev: 2 }],
    [db, 'stale-epoch', analogy, 90, 'old', 'b', { basis: [{ id: id('old'), rev: 1, epoch: '1' }] }],
    [db, 'external-note', analogy, 90, 'old', 'b',
      { basis: [{ id: id('old'), rev: 1, epoch: '0' }, { id: id('external'), rev: 1, epoch: '0' }] }],
    [db, 'deleted', analogy, 40, 'old', 'b', { deleted: true }], [db, 'agent', analogy, 40, 'old', 'b', {}, 'agent'],
    [db, 'broken', analogy, 40, 'old', 'b', { ref: 'mkref1.invalid' }],
    ...tiers.flatMap(tier => [
      [db, 'source-' + tier, analogy, 40, tier] as Parameters<typeof note>,
      [db, 'preset-' + tier, analogy, 40, 'old', 'b', { purposePreset: tier }] as Parameters<typeof note>,
    ]),
  ];
  for (const args of hiddenCases) await note(...args);
  expect((await read()).ambientBacklinks).toEqual([]);
  await note(db, 'exact', '反例：折返时位移为零。后句不展示。', 21);
  await note(db, 'analogy', analogy, 90);
  const before = await db.snapshot(scope, readLearnerClock);
  const links = await read();
  expect([links.ambientPassage, links.ambientBacklinks.length]).toEqual([undefined, 2]);
  for (const expected of [
    { ref: expect.any(String), ageDays: 21, relationLabel: '构成边界反例', excerpt: '反例：折返时位移为零。' },
    { ref: expect.any(String), ageDays: 90, relationLabel: '你 3 个月前的类比', excerpt: analogy },
  ]) expect(links.ambientBacklinks).toContainEqual(expected);
  for (const { ref } of links.ambientBacklinks) {
    const detail = await read(ref);
    expect([detail.ambientBacklinks.length, detail.ambientPassage?.quote, (await read(ref + 'x')).ambientBacklinks,
      (await read(ref, 'other')).ambientPassage]).toEqual([1, text, [], undefined]);
  }
  expect(await db.snapshot(scope, readLearnerClock)).toBe(before);
  await note(db, 'third', '反例：绕圈时速度方向改变。');
  expect((await read()).ambientBacklinks).toHaveLength(2);
});

backlinkTest('列表与固定预览同时隔离受限用途、撤权、代次变化、撤回与墓碑', async (db, { read, hidden }) => {
  await note(db, 'mine', analogy);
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
  await note(db, 'next', analogy);
  const next = (await read()).ambientBacklinks[0]!.ref;
  await db.tx(scope, tx => tx.insert('tombstones', { learner_id: studioLearner, id: id('old'), kind: 'fact', generation: '1' }));
  await hidden(next);
});

backlinkTest('获准的独立作答经核验的先修边浮现，撤销原卷教学用途即消失', async (db, { read, hidden, expectBacklink, api }) => {
  const { send, activity } = await openActivityCommands(db, 'man119-commands');
  await seedPrerequisiteGraph(db);
  const answer = '先选定正方向，再用末位置减去初位置。';
  await send('activity.saveWorkbookPaper', 'paper', { id: id('paper'), data: {
    title: '位移', savedAt: daysAgo(50), questions: [{
      id: 'q', kind: 'exact', prompt: '计算位移', answers: [answer], selfCheck: false, explanation: null,
      sourceQuestionRef: { id: id('question'), rev: 1 },
    }],
  } });
  const grant = (key: string) =>
    send('activity.setWorkspaceTeaching', key + '-grant', { id: id(key), expectedRev: 1, enabled: true });
  await grant('paper');
  await displayPaperItems(openWorkbook(db, activity), id('paper'), 2, ['q']);
  await send('activity.submitWorkbookAttempt', 'attempt', { id: id('attempt'), data: {
    paperId: id('paper'), requestId: 'man119-attempt', submittedAt: daysAgo(42), answers: { q: answer },
  } });
  expect((await read()).ambientBacklinks).toEqual([]);
  await grant('attempt');
  const ref = await expectBacklink('先修根源', answer, 42, answer);
  const cmpParams = new URLSearchParams({ sourceId: id('book'), rev: '1', blockId: 'b', mode: 'comparison' });
  for (const [source, quote] of [['book', '匀速运动'], ['old', text]] as const) {
    const proj = locateQuoteInBlocks([{ id: 'b', text: quote }], { blockId: 'b', quote })!;
    cmpParams.append('ref', encodePassageRef(passagePayloadFromProjection(id(source), 1 as Revision, proj)));
  }
  expect(await api('GET', '/api/bus/reading-aids?' + cmpParams)).toMatchObject({
    status: 200, body: { ambientBacklinks: [{ relationLabel: '先修根源', excerpt: answer, ageDays: 42 }] },
  });
  await mutateFactAccess(db, id('paper'), { purpose: ['storage'] });
  await hidden(ref);
});

backlinkTest('经真实批注命令创建后默认私密，显式授予教学用途后浮现历史回响，撤权即隐藏', async (db, { read, hidden, expectBacklink, api }) => {
  const { send, access } = await openNoteAccess(db, 'man119-note-auth');
  const projection = locateQuoteInBlocks([{ id: 'b', text }], { blockId: 'b', quote: text })!;
  const annId = id('real-note');
  await saveNoteAnnotation(send, {
    key: 'create-note', digest: 'a', annotationId: annId, sourceId: id('old'), requestId: 'req-real-note',
    ref: encodePassageRef(passagePayloadFromProjection(id('old'), 1 as Revision, projection)),
    blockId: 'b', days: 30, basis: [{ id: id('old'), rev: 1, epoch: '0' }],
  });
  const list = () => api('GET', '/api/bus/annotations?sourceId=' + id('old'));
  expect((await read()).ambientBacklinks).toEqual([]);
  expect(await list())
    .toMatchObject({ status: 200, body: { items: [{ annotationId: annId, factRev: 1, teaching: false }] } });
  await expect(access.setTeaching(annId, { expectedRev: 1, enabled: true, purpose: 'background-research' }))
    .rejects.toMatchObject({ status: 404 });
  expect(await access.setTeaching(annId, { expectedRev: 1, enabled: true }))
    .toMatchObject({ id: annId, rev: 2, teaching: true, changed: true });
  expect(await list()).toMatchObject({ body: { items: [{ annotationId: annId, factRev: 2, teaching: true }] } });
  const ref = await expectBacklink('你 1 个月前的类比', analogy, 30);
  expect(await access.setTeaching(annId, { expectedRev: 2, enabled: false }))
    .toMatchObject({ id: annId, rev: 3, teaching: false, changed: true });
  await hidden(ref);
});

backlinkTest('材料阅读页 own: 前缀批注经显式授教学权后浮现历史回响，撤掉交入原件授权即隐藏', async (db, { read, hidden, expectBacklink, api }) => {
  const { send, access } = await openNoteAccess(db, 'man119-own-anchor');
  const [matId, intakeId] = [id('mat-own'), intakeIdFor(id('mat-own'))];
  await db.tx(scope, tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(
      tx, tick, matId, 'activity.textMaterial', { title: '物理笔记材料', text: '旧文本', kind: 'text' }, teaching,
    );
    await seedStudioFact(tx, tick, intakeId, 'activity.intakeDocument', {
      materialId: matId, title: '物理笔记材料',
      original: { name: 'note.txt', mediaType: 'text/plain', size: 12, sha256: 'b'.repeat(64) },
      extraction: { status: 'ok', method: 'utf8', text, error: null, warnings: [], pages: null,
        truncated: false, characterCount: text.length },
    }, teaching);
    await seedStudioFact(tx, tick, id('edge-mat-own'), 'content.knowledgeEdge',
      edge('explains', { kind: 'source', sourceUse: { id: intakeId, rev: 1, accessEpoch: '0' } }, concept), teaching);
  }));
  const issued = await api('POST', '/api/bus/own-anchors', { id: matId, quote: text, start: 0, end: text.length });
  const ownRef = (issued.body as unknown as { ref: string }).ref;
  expect([issued.status, ownRef.startsWith('own:')]).toEqual([201, true]);
  const annId = id('mat-own-note');
  await saveNoteAnnotation(send, {
    key: 'create-own-note', digest: 'c', annotationId: annId, sourceId: matId, requestId: 'req-own-note',
    ref: ownRef, blockId: 'text', days: 35,
    basis: [{ id: matId, rev: 1, epoch: '0' }, { id: intakeId, rev: 1, epoch: '0' }],
  });
  expect((await read()).ambientBacklinks).toEqual([]);
  await access.setTeaching(annId, { expectedRev: 1, enabled: true });
  const ref = await expectBacklink('你 1 个月前的类比', analogy, 35);
  await mutateFactAccess(db, intakeId, { purpose: ['storage'] });
  await hidden(ref);
});
