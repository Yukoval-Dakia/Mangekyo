import { expect } from 'vitest';
import { factId, listLiveFactRows, readAuthChangedTick, type Db } from '@mangekyo/kernel/host-api';
import {
  conceptAsset, holdSeed, knowledgeEdge, mutateFactAccess, questionAssessmentContract, seedMemoryHold,
  seedStudioFacts, simpleQuestionAsset, studioPgTest, type StudioFactSeed,
} from '../../companion/test/fixtures/studio-pg.ts';
import {
  readVerificationContext, readyVerification, seedVerification,
} from '../../companion/test/fixtures/question-verification.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openClassrooms } from '../../classroom-workbook/classroom.ts';
import { openWorkspaceAccess } from '../../companion/workspace-access.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, storageRead, studioHost, studioLearner } from '../../core/identity.ts';
import { backfillTeachingGraph, startTeachingBackfill } from '../teaching-cascade.ts';
import { openIqdb } from '../iqdb.ts';

const id = (key: string) => factId(stableId('cascade', key));
const STORE = ['storage'] as const;
const TEACH = ['storage', 'teaching'] as const;
const source = (key: string, type = 'activity.textMaterial') => ({ id: id(key), type, rev: 1, epoch: '0' });
const share = { expectedRev: 1, enabled: true };
const backfill = (db: Db) => backfillTeachingGraph(db, createStudioCommandHooks());
const rootQRow = (basisId: string): StudioFactSeed => [
  id('root'), 'activity.workspaceEntry', {
    kind: 'question', title: 'Q', body: 'Q', answer: 'A', tags: [], links: [],
    basis: [{ id: basisId, rev: 1, epoch: '0' }],
  }, STORE,
];
const lessonBlocks = () => ['a', 'b'].map(key => ({
  id: key, kind: 'question', title: key, status: 'unpresented',
  questionRef: { source: 'iqdb', id: id(key), rev: key === 'a' ? 2 : 1 },
  snapshot: { kind: 'short-answer', prompt: key, conceptId: id('hidden') },
}));

async function setup(db: Db, basis?: ReturnType<typeof source>[]) {
  const [content, activity, companion, capture, plan] = await loadStudioTestModules(
    'content', 'activity', 'companion', 'capture', 'plan',
  );
  const host = studioHost(db);
  const { send } = studioTestCommands(db, [content, companion, activity], 'grant', 'storage');
  for (const key of ['a', 'b']) {
    const asset = { ...simpleQuestionAsset(key), ...questionAssessmentContract(key) };
    await send('content.saveQuestion', key, { id: id(key), asset, purpose: 'storage' });
  }
  const rows: StudioFactSeed[] = [];
  for (const key of ['concept', 'held', 'hidden', 'gone']) {
    rows.push([id(key), 'content.asset', conceptAsset(key, key === 'concept' && basis ? { basis } : {}), STORE]);
    for (const q of key === 'concept' ? ['a', 'b'] : ['a']) {
      rows.push([
        id(q + key), 'content.knowledgeEdge',
        knowledgeEdge('targets_concept', 'question', id(q), 'concept', id(key)), STORE,
      ]);
    }
  }
  await seedStudioFacts(db, rows);
  await send('companion.setMemoryHold', 'held', { target: id('held'), held: true });
  await seedMemoryHold(db, id('hold-edge'), id('ahidden'));
  await mutateFactAccess(db, id('gone'), { retract: true });
  const visible = () => host.snapshot(async tx => (await listLiveFactRows(tx, {
    types: ['content.asset', 'content.knowledgeEdge'], purpose: 'teaching',
  })).map(row => row.id).sort());
  const expectVisible = async (...keys: string[]) => expect(await visible()).toEqual(keys.map(id).sort());
  const grantLegacy = (key = 'a', req = 'legacy') =>
    send('content.setQuestionTeaching', req, { id: id(key), expectedRev: 1, allowed: true });
  const iqdb = (fail = false) => openIqdb(db, false, async () => { throw Error(); }, content, createStudioCommandHooks({
    async afterFactsChanged(_tx, _tick, changes) {
      if (fail && changes.some(c => c.ref.id === id('aconcept'))) throw Error('rollback');
    },
  }));
  const read = (key: string) => host.snapshot(tx => storageRead(tx).fact(id(key), { mode: 'following' }));
  const workspace = openWorkspaceAccess(db, activity, content, capture, plan);
  const linkRoot = () => send('content.createKnowledgeEdge', 'link', {
    id: id('link'), edge: knowledgeEdge('targets_concept', 'question', id('root'), 'concept', id('concept')),
  });
  return {
    host, visible, expectVisible, grantLegacy, iqdb, grant: { requestId: 'grant', expectedRev: 1, allowed: true },
    send, workspace, activity, read, linkRoot,
  };
}

const seedLesson = (db: Db, purpose: string) => seedStudioFacts(db, [[
  id('lesson'), 'activity.classroom', {
    topic: 'lesson', minutes: 5, sessionId: id('session'), lastTurnId: id('turn'), status: 'active',
    steps: [], plans: [], handout: { version: 2, rev: 1, blocks: lessonBlocks() },
  }, [purpose],
]]);

async function saveTakeaway({ send }: Awaited<ReturnType<typeof setup>>) {
  const paperId = id('paper');
  const now = new Date().toISOString();
  const question = {
    id: 'q1', kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [id('concept')],
  };
  await send('activity.saveWorkbookPaper', 'paper', {
    id: paperId, data: { title: 'paper', materialId: null, savedAt: now, questions: [question] },
  });
  await send('activity.submitWorkbookAttempt', 'attempt', {
    id: id('attempt'), data: { paperId, requestId: id('attempt'), submittedAt: now, answers: { q1: '3' } },
  });
  await send('activity.saveOwnWordsTakeaway', 'claim', {
    id: id('claim'), concept: { id: id('concept'), rev: 1, accessEpoch: '0' },
    binding: { paperId, itemId: 'q1', requestId: id('save'), attempt: { id: id('attempt'), rev: 1 }, text: '验算' },
  });
  return paperId;
}

studioPgTest('MAN-679 · 单题原子授权与撤权隔离', async db => {
  const { iqdb, workspace, host, expectVisible, grant } = await setup(db);
  await expect(iqdb(true).setTeaching(id('a'), grant)).rejects.toThrow();
  await expectVisible();
  await iqdb().setTeaching(id('a'), grant);
  await expectVisible('a', 'aconcept', 'concept');
  await workspace.setTeaching(id('b'), share);
  const before = await host.snapshot(readAuthChangedTick);
  await iqdb().setTeaching(id('a'), { requestId: 'revoke', expectedRev: 2, allowed: false });
  expect(BigInt(await host.snapshot(readAuthChangedTick))).toBeGreaterThan(BigInt(before));
  await expectVisible('b', 'aconcept', 'bconcept', 'concept');
});

studioPgTest('MAN-672 · 存量教学题补齐授权，重放不改修订或权限代次', async db => {
  const { host, send, expectVisible, grantLegacy } = await setup(db);
  await grantLegacy();
  await backfill(db);
  await expectVisible('a', 'aconcept', 'concept');
  const state = () => host.snapshot(async tx => ({
    tick: await readAuthChangedTick(tx), rows: await listLiveFactRows(tx, { types: ['content.knowledgeEdge'] }),
  }));
  const first = await state();
  await backfill(db);
  expect(await state()).toEqual(first);
  await send('companion.setMemoryHold', 'resume', { target: id('held'), held: false });
  await backfill(db);
  await expectVisible('a', 'aconcept', 'concept', 'aheld', 'held');
});

studioPgTest('MAN-672 · 备课与讲义题授权同事务回滚，重试只展开已授权题版', async db => {
  const { activity, expectVisible, grantLegacy, read } = await setup(db);
  await grantLegacy();
  let fail = true;
  const rooms = openClassrooms(db, activity, createStudioCommandHooks({
    async afterFactsChanged(_tx, _tick, changes) {
      if (fail && changes.some(c => c.ref.id === id('aconcept'))) throw Error('rollback');
    },
  }));
  const prep = () => rooms.prepInBackground({
    requestId: 'cascade-prep', topic: 'lesson', minutes: 5, blocks: lessonBlocks(),
  });
  await expect(prep()).rejects.toThrow('rollback');
  expect((await rooms.list()).items).toHaveLength(0);
  fail = false;
  const room = await prep();
  await expectVisible('a', 'aconcept', 'concept');
  await grantLegacy('b', 'grant-b');
  const bFact = await read('b'), vc = await readVerificationContext(db, studioLearner, id('b'));
  const qRef = { id: id('b'), rev: bFact.ref.rev, accessEpoch: String(bFact.accessEpoch), recheck: vc.recheck };
  await seedVerification(
    db, studioLearner, qRef, vc.tick, 'content/question-verification', readyVerification(qRef, 'b'), true,
  );
  await rooms.patchHandout(room.id, {
    requestId: 'cascade-update',
    operations: [{ op: 'insert', afterBlockId: 'b', questionRef: { id: id('b'), rev: 2 } }],
  });
  await expectVisible('a', 'b', 'aconcept', 'bconcept', 'concept');
});

studioPgTest('MAN-672 · 启动扫描存量课堂，单项失败回滚后仍可由独立题补齐', async db => {
  const { expectVisible, grantLegacy } = await setup(db);
  await grantLegacy();
  await seedLesson(db, 'teaching');
  let attempts = 0;
  await startTeachingBackfill(db, createStudioCommandHooks({
    async afterFactsChanged(_tx, _tick, changes) {
      if (!changes.some(c => c.kind === 'set_purpose' && c.ref.id === id('aconcept'))) return;
      if (++attempts === 1) throw Error('rollback');
    },
  }));
  expect(attempts).toBe(2);
  await expectVisible('a', 'aconcept', 'concept');
});

studioPgTest('MAN-679 · 课堂只沿已获准的题版展开', async db => {
  const { expectVisible, grantLegacy, workspace } = await setup(db);
  await grantLegacy();
  await seedLesson(db, 'storage');
  await workspace.setTeaching(id('lesson'), share);
  await expectVisible('a', 'aconcept', 'concept');
});

studioPgTest('MAN-679 · 口诀只补授权所钉概念，作答和整卷仍私有', async db => {
  const ctx = await setup(db);
  const paperId = await saveTakeaway(ctx);
  await ctx.workspace.setTeaching(id('claim'), share);
  await ctx.expectVisible('concept');
  expect(await ctx.host.snapshot(tx => listLiveFactRows(tx, {
    ids: [paperId, id('attempt')], purpose: 'teaching',
  }))).toEqual([]);
});

studioPgTest('MAN-672 · 普通概念只重绑本题纯授权见证，其他私有依据保持关闭', async db => {
  const { send, expectVisible, iqdb, grant } = await setup(db);
  for (const key of ['a', 'b']) {
    const cid = id('based-' + key);
    await send('content.createKnowledgeEntity', 'entity-' + key, {
      id: cid, entity: { kind: 'concept', canonicalName: key, aliases: [] },
      resolution: {
        decision: 'no-match', reason: key, candidates: [], sourceUses: [{ id: id(key), rev: 1, accessEpoch: '0' }],
      },
    });
    await send('content.createKnowledgeEdge', 'edge-' + key, {
      id: id('edge-' + key),
      edge: knowledgeEdge('targets_concept', 'question', id('a'), 'concept', cid, { scope: key }),
    });
  }
  await iqdb().setTeaching(id('a'), grant);
  await expectVisible('a', 'aconcept', 'concept', 'based-a', 'edge-a');
});

studioPgTest('MAN-672 · 无边题及多依据题回填刷新旧材料见证，再跑不增版', async db => {
  const { send, workspace, read, grantLegacy } = await setup(db);
  const material = source('m');
  const diagram = source('d', 'activity.intakeDocument');
  await seedStudioFacts(db, [
    [material.id, material.type, { title: 'M', text: 'M' }, STORE],
    [diagram.id, diagram.type, {}, TEACH],
  ]);
  const cases = [['single', [material]], ['multi', [diagram, material]]] as const;
  for (const [key, basis] of cases) {
    await send('content.saveQuestion', key, {
      id: id(key), asset: { ...simpleQuestionAsset(key), basis }, purpose: 'storage',
    });
  }
  await workspace.setTeaching(material.id, share);
  for (const [key] of cases) await grantLegacy(key, 'legacy-' + key);
  for (let i = 0; i < 2; i++) await backfill(db);
  for (const [key, basis] of cases) {
    expect(await read(key)).toMatchObject({
      ref: { rev: 3 }, value: { basis: [...basis.slice(0, -1), { ...material, rev: 2, epoch: '1' }] },
    });
  }
});

studioPgTest('MAN-672 · 教材页、资产和工作区依据纯扩权后同步题版、概念和边', async db => {
  const { send, workspace, iqdb, grant, read, linkRoot } = await setup(db);
  const page = source('page', 'content.textbookPage');
  const entry = source('entry', 'activity.workspaceEntry');
  const asset = source('origin', 'content.asset');
  await seedStudioFacts(db, [
    [page.id, page.type, { title: 'P', blocks: [], basis: [] }, STORE],
    [entry.id, entry.type, { kind: 'page', title: 'E', body: 'E', tags: [], links: [], basis: [] }, STORE],
  ]);
  await send('content.saveQuestion', 'origin', { id: asset.id, asset: simpleQuestionAsset('Q'), purpose: 'storage' });
  await workspace.setTeaching(page.id, { ...share, purpose: 'background-research' });
  const question = simpleQuestionAsset('root');
  const body = {
    kind: 'reference', role: 'citation',
    target: { fact: { learner: studioLearner, id: page.id, rev: 1 }, type: page.type, anchor: { kind: 'whole' } },
  };
  await send('content.saveQuestion', 'root', {
    id: id('root'), purpose: 'storage',
    asset: {
      ...question, basis: [page, { ...page, rev: 2, epoch: '1' }, asset, entry],
      blocks: [...question.blocks, { id: 'cite', parentId: null, body }],
    },
  });
  await linkRoot();
  await workspace.setTeaching(page.id, { ...share, expectedRev: 2 });
  for (const witness of [asset, entry]) await workspace.setTeaching(witness.id, share);
  const receipt = await iqdb().setTeaching(id('root'), grant);
  expect([receipt, await read('root'), (await read('concept')).purpose, await read('link')]).toMatchObject([
    { rev: 3, changed: true },
    {
      ref: { rev: 3 }, value: {
        basis: [{ ...page, rev: 3, epoch: '2' }, ...[asset, entry].map(w => ({ ...w, rev: 2, epoch: '1' }))],
        blocks: [expect.anything(), { body: { target: { fact: { id: page.id, rev: 3 } } } }],
      },
    },
    expect.arrayContaining(['teaching']),
    { purpose: TEACH, value: { from: { sourceUse: { id: id('root'), rev: 3, accessEpoch: '1' } } } },
  ]);
});

for (const mode of ['storage', 'held', 'teaching'] as const) {
  studioPgTest('MAN-679 · 工作区题目级联递归检查教材页的材料授权 · ' + mode, async db => {
    const { workspace, read, linkRoot } = await setup(db);
    const material = source('text');
    const page = source('page', 'content.textbookPage');
    await seedStudioFacts(db, [
      [material.id, material.type, { title: 'M', text: 'M' }, mode === 'storage' ? STORE : TEACH],
      [page.id, page.type, { title: 'P', blocks: [], basis: [material] }, TEACH],
      rootQRow(page.id),
      ...(mode === 'held' ? [holdSeed(id('hold-text'), material.id)] : []),
    ]);
    await linkRoot();
    await workspace.setTeaching(id('root'), share);
    const expected = mode === 'teaching' ? TEACH : STORE;
    expect([
      (await read('root')).purpose, (await read('concept')).purpose, (await read('link')).purpose,
      await backfill(db), (await read('concept')).purpose, (await read('link')).purpose,
    ]).toEqual([TEACH, expected, expected, { failed: 0 }, expected, expected]);
  });
}

studioPgTest('MAN-672 · 口诀补授之前重绑拍卷概念的纯扩权材料', async db => {
  const material = source('m');
  const ctx = await setup(db, [material]);
  await seedStudioFacts(db, [[material.id, material.type, { title: 'M', text: 'M' }, STORE]]);
  await saveTakeaway(ctx);
  await ctx.workspace.setTeaching(material.id, share);
  await ctx.workspace.setTeaching(id('claim'), share);
  expect(await ctx.read('concept')).toMatchObject({
    purpose: TEACH, value: { basis: [{ ...material, rev: 2, epoch: '1' }] },
  });
});

studioPgTest('MAN-672 · 口诀不得穿透题目依据的嵌套暂缓标记', async db => {
  const material = source('m');
  const question = source('q', 'content.asset');
  const ctx = await setup(db, [question]);
  await seedStudioFacts(db, [
    [material.id, material.type, { title: 'M', text: 'M' }, TEACH],
    [question.id, question.type, { ...simpleQuestionAsset('Q'), basis: [material] }, TEACH],
    holdSeed(id('hold-m'), material.id),
  ]);
  await saveTakeaway(ctx);
  await ctx.workspace.setTeaching(id('claim'), share);
  expect((await ctx.read('claim')).purpose).toContain('teaching');
  await backfill(db);
  expect((await ctx.read('concept')).purpose).toEqual(STORE);
});

for (const mode of ['storage', 'deleted', 'held'] as const) {
  studioPgTest('MAN-679 · 批注上游材料授权反例 · ' + mode, async db => {
    const { workspace, read, linkRoot } = await setup(db);
    const material = source('material');
    const annotation = source('annotation', 'activity.passageAnnotation');
    await seedStudioFacts(db, [
      [material.id, material.type, { title: 'M', text: 'M' }, STORE],
      [annotation.id, annotation.type, {
        annotationId: id('annotation'), sourceId: material.id, kind: 'note',
        basis: [{ id: material.id, rev: 1, epoch: '0' }], ...(mode === 'deleted' ? { deleted: true } : {}),
      }, TEACH],
      rootQRow(annotation.id),
      ...(mode === 'held' ? [holdSeed(id('hold-annotation'), annotation.id)] : []),
    ]);
    await linkRoot();
    await workspace.setTeaching(id('root'), share);
    expect([await backfill(db), (await read('concept')).purpose, (await read('link')).purpose])
      .toEqual([{ failed: 0 }, STORE, STORE]);
  });
}

for (const mode of ['storage', 'withdrawn'] as const) {
  studioPgTest('MAN-679 · 错因模式底层材料仅 storage 或已撤回时拒绝教学授权 · ' + mode, async db => {
    const { workspace, read, linkRoot } = await setup(db);
    const material = source('material');
    const check = source('check', 'activity.interactiveCheck');
    const pattern = source('pattern', 'learner.misconceptionPattern');
    const concept = source('pattern-concept', 'content.asset');
    await seedStudioFacts(db, [
      [material.id, material.type, { title: 'M', text: 'M' }, STORE],
      [check.id, check.type, {}, TEACH],
      [concept.id, concept.type, conceptAsset('PC', { aliases: [], basis: [material] }), TEACH],
      [pattern.id, pattern.type, {
        conceptId: concept.id, patternKey: 'tag:slip', mergedIntoId: null, withdrawn: mode === 'withdrawn',
        sourceRefs: [{ id: check.id, rev: 1, accessEpoch: '0', origin: check.type, itemId: 'q1' }],
      }, TEACH],
      rootQRow(pattern.id),
    ]);
    await linkRoot();
    await workspace.setTeaching(id('root'), share);
    expect([await backfill(db), (await read('concept')).purpose, (await read('link')).purpose])
      .toEqual([{ failed: 0 }, STORE, STORE]);
  });
}

studioPgTest('MAN-672 · 两次纯扩权后题源多次重绑、概念就绪与 teach_edges 均不再卡死', async db => {
  const page = source('page', 'content.textbookPage');
  const { send, workspace, iqdb, grant, read, linkRoot } = await setup(db, [page]);
  await seedStudioFacts(db, [[page.id, page.type, { title: 'P', blocks: [], basis: [] }, STORE]]);
  await send('content.saveQuestion', 'root', {
    id: id('root'), purpose: 'storage', asset: { ...simpleQuestionAsset('root'), basis: [page] },
  });
  await linkRoot();
  await workspace.setTeaching(page.id, share);
  await iqdb().setTeaching(id('root'), grant);
  expect([await read('root'), await read('concept')]).toMatchObject([
    { ref: { rev: 3 } }, { ref: { rev: 3 }, purpose: TEACH, value: { basis: [{ ...page, rev: 2, epoch: '1' }] } },
  ]);
  await seedStudioFacts(db, [[
    id('old-edge'), 'content.knowledgeEdge',
    knowledgeEdge('targets_concept', 'question', id('root'), 'concept', id('concept'), { scope: 'legacy' }), STORE,
  ]]);
  await workspace.setTeaching(page.id, { ...share, expectedRev: 2, purpose: 'background-research' });
  expect([
    await backfill(db), await read('root'), await read('concept'),
    (await read('old-edge')).purpose, (await read('link')).purpose,
  ]).toMatchObject([
    { failed: 0 }, { ref: { rev: 4 }, value: { basis: [{ ...page, rev: 3, epoch: '2' }] } },
    { ref: { rev: 3 }, purpose: TEACH, value: { basis: [{ ...page, rev: 2, epoch: '1' }] } }, TEACH, TEACH,
  ]);
});
