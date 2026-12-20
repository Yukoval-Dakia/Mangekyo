import { expect } from 'vitest';
import { factId, listLiveFactRows, readAuthChangedTick, type Db } from '@mangekyo/kernel/host-api';
import {
  mutateFactAccess, questionAssessmentContract, seedStudioFact, simpleQuestionAsset, studioPgTest,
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

const source = (key: string, type = 'activity.textMaterial') => ({ id: id(key), type, rev: 1, epoch: '0' });
const share = { expectedRev: 1, enabled: true };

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
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const key of ['concept', 'held', 'hidden', 'gone']) {
      const concept = {
        kind: 'concept', title: key, blocks: [], ...(key === 'concept' && basis && { basis }),
      };
      await seedStudioFact(tx, tick, id(key), 'content.asset', concept, ['storage']);
      for (const q of key === 'concept' ? ['a', 'b'] : ['a']) {
        const from = { id: id(q), rev: 1, accessEpoch: '0' };
        const to = { id: id(key), rev: 1, accessEpoch: '0' };
        await seedStudioFact(tx, tick, id(q + key), 'content.knowledgeEdge', {
          kind: 'targets_concept', scope: 'test', sourceUses: [from, to],
          from: { kind: 'question', sourceUse: from }, to: { kind: 'concept', sourceUse: to },
        }, ['storage']);
      }
    }
  }));
  await send('companion.setMemoryHold', 'held', { target: id('held'), held: true });
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(
    tx, tick, id('hold-edge'), 'companion.memoryHold', { target: id('ahidden'), held: true }, ['storage'],
  )));
  await mutateFactAccess(db, id('gone'), { retract: true });
  const visible = () => host.snapshot(async tx => (await listLiveFactRows(tx, {
    types: ['content.asset', 'content.knowledgeEdge'], purpose: 'teaching',
  })).map(row => row.id).sort());
  const iqdb = (fail = false) => openIqdb(db, false, async () => { throw Error(); }, content, createStudioCommandHooks({
    async afterFactsChanged(_tx, _tick, changes) {
      if (fail && changes.some(c => c.ref.id === id('aconcept'))) throw Error('rollback');
    },
  }));
  const grant = { requestId: 'grant', expectedRev: 1, allowed: true };
  const read = (key: string) => host.snapshot(tx => storageRead(tx).fact(id(key), { mode: 'following' }));
  const workspace = openWorkspaceAccess(db, activity, content, capture, plan);
  return { host, visible, iqdb, grant, send, workspace, activity, read };
}

studioPgTest('MAN-679 · 单题原子授权与撤权隔离', async db => {
  const { iqdb, workspace, host, visible, grant } = await setup(db);
  await expect(iqdb(true).setTeaching(id('a'), grant)).rejects.toThrow();
  expect(await visible()).toEqual([]);
  await iqdb().setTeaching(id('a'), grant);
  expect(await visible()).toEqual(['a', 'aconcept', 'concept'].map(id).sort());
  await workspace.setTeaching(id('b'), { expectedRev: 1, enabled: true });
  const before = await host.snapshot(readAuthChangedTick);
  await iqdb().setTeaching(id('a'), { requestId: 'revoke', expectedRev: 2, allowed: false });
  expect(BigInt(await host.snapshot(readAuthChangedTick))).toBeGreaterThan(BigInt(before));
  expect(await visible()).toEqual(['b', 'aconcept', 'bconcept', 'concept'].map(id).sort());
});

studioPgTest('MAN-672 · 存量教学题补齐授权，重放不改修订或权限代次', async db => {
  const { host, send, visible, grant } = await setup(db);
  await send('content.setQuestionTeaching', 'legacy', { id: id('a'), expectedRev: grant.expectedRev, allowed: true });
  const run = () => backfillTeachingGraph(db, createStudioCommandHooks());
  await run();
  expect(await visible()).toEqual(['a', 'aconcept', 'concept'].map(id).sort());
  const state = () => host.snapshot(async tx => ({
    tick: await readAuthChangedTick(tx), rows: await listLiveFactRows(tx, { types: ['content.knowledgeEdge'] }),
  }));
  const first = await state();
  await run();
  expect(await state()).toEqual(first);
  await send('companion.setMemoryHold', 'resume', { target: id('held'), held: false });
  await run();
  expect(await visible()).toEqual(['a', 'aconcept', 'concept', 'aheld', 'held'].map(id).sort());
});

function lessonBlocks() {
  return ['a', 'b'].map(key => ({
    id: key, kind: 'question', title: key, status: 'unpresented',
    questionRef: { source: 'iqdb', id: id(key), rev: key === 'a' ? 2 : 1 },
    snapshot: { kind: 'short-answer', prompt: key, conceptId: id('hidden') },
  }));
}

studioPgTest('MAN-672 · 备课与讲义题授权同事务回滚，重试只展开已授权题版', async db => {
  const { activity, send, visible, read } = await setup(db);
  await send('content.setQuestionTeaching', 'legacy', { id: id('a'), expectedRev: 1, allowed: true });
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
  expect(await visible()).toEqual(['a', 'aconcept', 'concept'].map(id).sort());
  await send('content.setQuestionTeaching', 'grant-b', { id: id('b'), expectedRev: 1, allowed: true });
  const bFact = await read('b'), vc = await readVerificationContext(db, studioLearner, id('b'));
  const qRef = { id: id('b'), rev: bFact.ref.rev, accessEpoch: String(bFact.accessEpoch), recheck: vc.recheck };
  await seedVerification(
    db, studioLearner, qRef, vc.tick, 'content/question-verification', readyVerification(qRef, 'b'), true,
  );
  await rooms.patchHandout(room.id, {
    requestId: 'cascade-update',
    operations: [{ op: 'insert', afterBlockId: 'b', questionRef: { id: id('b'), rev: 2 } }],
  });
  expect(await visible()).toEqual(['a', 'b', 'aconcept', 'bconcept', 'concept'].map(id).sort());
});

async function seedLesson({ host }: Awaited<ReturnType<typeof setup>>, purpose: string) {
  const blocks = lessonBlocks();
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('lesson'), 'activity.classroom', {
    topic: 'lesson', minutes: 5, sessionId: id('session'), lastTurnId: id('turn'), status: 'active',
    steps: [], plans: [], handout: { version: 2, rev: 1, blocks },
  }, [purpose])));
}

studioPgTest('MAN-672 · 启动扫描存量课堂，单项失败回滚后仍可由独立题补齐', async db => {
  const context = await setup(db);
  const { send, visible } = context;
  await send('content.setQuestionTeaching', 'legacy', { id: id('a'), expectedRev: 1, allowed: true });
  await seedLesson(context, 'teaching');
  let attempts = 0;
  await startTeachingBackfill(db, createStudioCommandHooks({
    async afterFactsChanged(_tx, _tick, changes) {
      if (!changes.some(c => c.kind === 'set_purpose' && c.ref.id === id('aconcept'))) return;
      if (++attempts === 1) throw Error('rollback');
    },
  }));
  expect(attempts).toBe(2);
  expect(await visible()).toEqual(['a', 'aconcept', 'concept'].map(id).sort());
});

studioPgTest('MAN-679 · 课堂只沿已获准的题版展开', async db => {
  const context = await setup(db);
  const { send, visible, workspace } = context;
  await send('content.setQuestionTeaching', 'legacy', { id: id('a'), expectedRev: 1, allowed: true });
  await seedLesson(context, 'storage');
  await workspace.setTeaching(id('lesson'), { expectedRev: 1, enabled: true });
  expect(await visible()).toEqual(['a', 'aconcept', 'concept'].map(id).sort());
});

async function saveTakeaway({ send }: Awaited<ReturnType<typeof setup>>) {
  const paperId = id('paper');
  const question = {
    id: 'q1', kind: 'exact', prompt: '1+1', answers: ['2'], selfCheck: false, conceptIds: [id('concept')],
  };
  const now = new Date().toISOString();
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

studioPgTest('MAN-679 · 口诀只补授权所钉概念，作答和整卷仍私有', async db => {
  const context = await setup(db);
  const { workspace, visible, host } = context;
  const paperId = await saveTakeaway(context);
  await workspace.setTeaching(id('claim'), share);
  expect(await visible()).toEqual([id('concept')]);
  expect(await host.snapshot(tx => listLiveFactRows(tx, {
    ids: [paperId, id('attempt')], purpose: 'teaching',
  }))).toEqual([]);
});

studioPgTest('MAN-672 · 普通概念只重绑本题纯授权见证，其他私有依据保持关闭', async db => {
  const { send, visible, iqdb, grant } = await setup(db);
  const from = { id: id('a'), rev: 1, accessEpoch: '0' };
  for (const key of ['a', 'b']) {
    const to = { id: id('based-' + key), rev: 1, accessEpoch: '0' };
    await send('content.createKnowledgeEntity', 'entity-' + key, {
      id: to.id, entity: { kind: 'concept', canonicalName: key, aliases: [] },
      resolution: { decision: 'no-match', reason: key, candidates: [], sourceUses: [{ ...from, id: id(key) }] },
    });
    await send('content.createKnowledgeEdge', 'edge-' + key, {
      id: id('edge-' + key), edge: {
        kind: 'targets_concept', scope: key, sourceUses: [from, to],
        from: { kind: 'question', sourceUse: from }, to: { kind: 'concept', sourceUse: to },
      },
    });
  }
  await iqdb().setTeaching(id('a'), grant);
  expect(await visible()).toEqual(['a', 'aconcept', 'concept', 'based-a', 'edge-a'].map(id).sort());
});

studioPgTest('MAN-672 · 无边题及多依据题回填刷新旧材料见证，再跑不增版', async db => {
  const { host, send, workspace, read } = await setup(db);
  const material = source('m');
  const diagram = source('d', 'activity.intakeDocument');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, material.id, material.type, { title: 'M', text: 'M' }, ['storage']);
    await seedStudioFact(tx, tick, diagram.id, diagram.type, {}, ['storage', 'teaching']);
  }));
  const cases = [['single', [material]], ['multi', [diagram, material]]] as const;
  for (const [key, basis] of cases) {
    const asset = { ...simpleQuestionAsset(key), basis };
    await send('content.saveQuestion', key, { id: id(key), asset, purpose: 'storage' });
  }
  await workspace.setTeaching(material.id, share);
  for (const [key] of cases) {
    await send('content.setQuestionTeaching', 'legacy-' + key, { id: id(key), expectedRev: 1, allowed: true });
  }
  for (let i = 0; i < 2; i++) await backfillTeachingGraph(db, createStudioCommandHooks());
  for (const [key, basis] of cases) {
    expect(await read(key)).toMatchObject({
      ref: { rev: 3 }, value: { basis: [...basis.slice(0, -1), { ...material, rev: 2, epoch: '1' }] },
    });
  }
});

async function linkQuestion(send: Awaited<ReturnType<typeof setup>>['send']) {
  const from = { id: id('root'), rev: 1, accessEpoch: '0' };
  const to = { ...from, id: id('concept') };
  await send('content.createKnowledgeEdge', 'link', {
    id: id('link'), edge: {
      kind: 'targets_concept', scope: 'test', sourceUses: [from, to],
      from: { kind: 'question', sourceUse: from }, to: { kind: 'concept', sourceUse: to },
    },
  });
}

studioPgTest('MAN-672 · 教材页、资产和工作区依据纯扩权后同步题版、概念和边', async db => {
  const { host, send, workspace, iqdb, grant, read } = await setup(db);
  const page = source('page', 'content.textbookPage');
  const entry = source('entry', 'activity.workspaceEntry');
  const asset = source('origin', 'content.asset');
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, page.id, page.type, { title: 'P', blocks: [], basis: [] }, ['storage']);
    await seedStudioFact(tx, tick, entry.id, entry.type, {
      kind: 'page', title: 'E', body: 'E', tags: [], links: [], basis: [],
    }, ['storage']);
  }));
  await send('content.saveQuestion', 'origin', { id: asset.id, asset: simpleQuestionAsset('Q'), purpose: 'storage' });
  await workspace.setTeaching(page.id, { ...share, purpose: 'background-research' });
  const basis = [page, { ...page, rev: 2, epoch: '1' }, asset, entry];
  const question = simpleQuestionAsset('root');
  const target = { fact: { learner: studioLearner, id: page.id, rev: 1 }, type: page.type };
  const body = { kind: 'reference', role: 'citation', target: { ...target, anchor: { kind: 'whole' } } };
  await send('content.saveQuestion', 'root', {
    id: id('root'), purpose: 'storage',
    asset: { ...question, basis, blocks: [...question.blocks, { id: 'cite', parentId: null, body }] },
  });
  await linkQuestion(send);
  await workspace.setTeaching(page.id, { ...share, expectedRev: 2 });
  for (const witness of [asset, entry]) await workspace.setTeaching(witness.id, share);
  const receipt = await iqdb().setTeaching(id('root'), grant);
  expect(await read('root')).toMatchObject({
    ref: { rev: 3 }, value: {
      basis: [{ ...page, rev: 3, epoch: '2' }, ...[asset, entry].map(w => ({ ...w, rev: 2, epoch: '1' }))],
      blocks: [expect.anything(), { body: { target: { fact: { id: page.id, rev: 3 } } } }],
    },
  });
  expect(receipt).toMatchObject({ rev: 3, changed: true });
  expect((await read('concept')).purpose).toContain('teaching');
  expect(await read('link')).toMatchObject({
    purpose: ['storage', 'teaching'], value: { from: { sourceUse: { id: id('root'), rev: 3, accessEpoch: '1' } } },
  });
});

for (const mode of ['storage', 'held', 'teaching']) {
  studioPgTest('MAN-679 · 工作区题目级联递归检查教材页的材料授权 · ' + mode, async db => {
    const { host, send, workspace, read } = await setup(db);
    const material = source('text');
    const page = source('page', 'content.textbookPage');
    const teaching = ['storage', 'teaching'];
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, material.id, material.type, { title: 'M', text: 'M' },
        mode === 'storage' ? ['storage'] : teaching);
      if (mode === 'held') await seedStudioFact(tx, tick, id('hold-text'), 'companion.memoryHold', {
        target: material.id, held: true,
      }, ['storage']);
      await seedStudioFact(tx, tick, page.id, page.type, { title: 'P', blocks: [], basis: [material] }, teaching);
      await seedStudioFact(tx, tick, id('root'), 'activity.workspaceEntry', {
        kind: 'question', title: 'Q', body: 'Q', answer: 'A', tags: [], links: [],
        basis: [{ id: page.id, rev: 1, epoch: '0' }],
      }, ['storage']);
    }));
    await linkQuestion(send);
    await workspace.setTeaching(id('root'), share);
    expect((await read('root')).purpose).toEqual(teaching);
    const expected = mode === 'teaching' ? teaching : ['storage'];
    expect((await read('concept')).purpose).toEqual(expected);
    expect((await read('link')).purpose).toEqual(expected);
    expect(await backfillTeachingGraph(db, createStudioCommandHooks())).toEqual({ failed: 0 });
    expect((await read('concept')).purpose).toEqual(expected);
    expect((await read('link')).purpose).toEqual(expected);
  });
}

studioPgTest('MAN-672 · 口诀补授之前重绑拍卷概念的纯扩权材料', async db => {
  const material = source('m');
  const context = await setup(db, [material]);
  const { host, workspace, read } = context;
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, material.id, material.type, { title: 'M', text: 'M' }, ['storage'])));
  await saveTakeaway(context);
  await workspace.setTeaching(material.id, share);
  await workspace.setTeaching(id('claim'), share);
  expect(await read('concept')).toMatchObject({
    purpose: ['storage', 'teaching'], value: { basis: [{ ...material, rev: 2, epoch: '1' }] },
  });
});

studioPgTest('MAN-672 · 口诀不得穿透题目依据的嵌套暂缓标记', async db => {
  const material = source('m');
  const question = source('q', 'content.asset');
  const context = await setup(db, [question]);
  const { host, workspace, read } = context;
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const purpose = ['storage', 'teaching'];
    await seedStudioFact(tx, tick, material.id, material.type, { title: 'M', text: 'M' }, purpose);
    await seedStudioFact(tx, tick, question.id, question.type, {
      ...simpleQuestionAsset('Q'), basis: [material],
    }, purpose);
    await seedStudioFact(tx, tick, id('hold-m'), 'companion.memoryHold', {
      target: material.id, held: true,
    }, ['storage']);
  }));
  await saveTakeaway(context);
  await workspace.setTeaching(id('claim'), share);
  expect((await read('claim')).purpose).toContain('teaching');
  await backfillTeachingGraph(db, createStudioCommandHooks());
  expect((await read('concept')).purpose).toEqual(['storage']);
});

for (const mode of ['storage', 'deleted', 'held'] as const) {
  studioPgTest('MAN-679 · 批注上游材料授权反例 · ' + mode, async db => {
    const { host, send, workspace, read } = await setup(db);
    const material = source('material');
    const annotation = source('annotation', 'activity.passageAnnotation');
    const basis = [{ id: material.id, rev: 1, epoch: '0' }];
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, material.id, material.type, { title: 'M', text: 'M' }, ['storage']);
      await seedStudioFact(tx, tick, annotation.id, annotation.type, {
        annotationId: id('annotation'), sourceId: material.id, kind: 'note', basis,
        ...(mode === 'deleted' ? { deleted: true } : {}),
      }, ['storage', 'teaching']);
      if (mode === 'held') await seedStudioFact(tx, tick, id('hold-annotation'), 'companion.memoryHold', {
        target: annotation.id, held: true,
      }, ['storage']);
      await seedStudioFact(tx, tick, id('root'), 'activity.workspaceEntry', {
        kind: 'question', title: 'Q', body: 'Q', answer: 'A', tags: [], links: [],
        basis: [{ id: annotation.id, rev: 1, epoch: '0' }],
      }, ['storage']);
    }));
    await linkQuestion(send);
    await workspace.setTeaching(id('root'), share);
    expect(await backfillTeachingGraph(db, createStudioCommandHooks())).toEqual({ failed: 0 });
    expect((await read('concept')).purpose).toEqual(['storage']);
    expect((await read('link')).purpose).toEqual(['storage']);
  });
}

function seedPatternGraph() {
  const material = source('material');
  const check = source('check', 'activity.interactiveCheck');
  const pattern = source('pattern', 'learner.misconceptionPattern');
  const concept = source('pattern-concept', 'content.asset');
  return { material, check, pattern, concept };
}

async function seedPattern(
  host: Awaited<ReturnType<typeof setup>>['host'],
  graph: ReturnType<typeof seedPatternGraph>, withdrawn: boolean,
) {
  const { material, check, pattern, concept } = graph;
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    await seedStudioFact(tx, tick, material.id, material.type, { title: 'M', text: 'M' }, ['storage']);
    await seedStudioFact(tx, tick, check.id, check.type, {}, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, concept.id, concept.type, {
      kind: 'concept', title: 'PC', aliases: [], blocks: [],
      basis: [{ id: material.id, rev: 1, epoch: '0', type: material.type }],
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, pattern.id, pattern.type, {
      conceptId: concept.id, patternKey: 'tag:slip', mergedIntoId: null, withdrawn,
      sourceRefs: [{ id: check.id, rev: 1, accessEpoch: '0', origin: check.type, itemId: 'q1' }],
    }, ['storage', 'teaching']);
    await seedStudioFact(tx, tick, id('root'), 'activity.workspaceEntry', {
      kind: 'question', title: 'Q', body: 'Q', answer: 'A', tags: [], links: [],
      basis: [{ id: pattern.id, rev: 1, epoch: '0' }],
    }, ['storage']);
  }));
}

for (const mode of ['storage', 'withdrawn'] as const) {
  studioPgTest('MAN-679 · 错因模式底层材料仅 storage 或已撤回时拒绝教学授权 · ' + mode, async db => {
    const { host, send, workspace, read } = await setup(db);
    await seedPattern(host, seedPatternGraph(), mode === 'withdrawn');
    await linkQuestion(send);
    await workspace.setTeaching(id('root'), share);
    expect(await backfillTeachingGraph(db, createStudioCommandHooks())).toEqual({ failed: 0 });
    expect((await read('concept')).purpose).toEqual(['storage']);
    expect((await read('link')).purpose).toEqual(['storage']);
  });
}

studioPgTest('MAN-672 · 两次纯扩权后题源多次重绑、概念就绪与 teach_edges 均不再卡死', async db => {
  const page = source('page', 'content.textbookPage');
  const { host, send, workspace, iqdb, grant, read } = await setup(db, [page]);
  await host.lockedTx(tx => tx.withLearnerWrite(tick =>
    seedStudioFact(tx, tick, page.id, page.type, { title: 'P', blocks: [], basis: [] }, ['storage'])));
  const question = simpleQuestionAsset('root');
  await send('content.saveQuestion', 'root', {
    id: id('root'), purpose: 'storage', asset: { ...question, basis: [page] },
  });
  await linkQuestion(send);
  await workspace.setTeaching(page.id, share);
  await iqdb().setTeaching(id('root'), grant);
  expect(await read('root')).toMatchObject({ ref: { rev: 3 } });
  expect(await read('concept')).toMatchObject({
    ref: { rev: 3 }, purpose: ['storage', 'teaching'], value: { basis: [{ ...page, rev: 2, epoch: '1' }] },
  });
  const from = { id: id('root'), rev: 1, accessEpoch: '0' };
  const to = { id: id('concept'), rev: 1, accessEpoch: '0' };
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('old-edge'), 'content.knowledgeEdge', {
    kind: 'targets_concept', scope: 'legacy', sourceUses: [from, to],
    from: { kind: 'question', sourceUse: from }, to: { kind: 'concept', sourceUse: to },
  }, ['storage'])));
  await workspace.setTeaching(page.id, { ...share, expectedRev: 2, purpose: 'background-research' });
  expect(await backfillTeachingGraph(db, createStudioCommandHooks())).toEqual({ failed: 0 });
  expect(await read('root')).toMatchObject({
    ref: { rev: 4 }, value: { basis: [{ ...page, rev: 3, epoch: '2' }] },
  });
  expect(await read('concept')).toMatchObject({
    ref: { rev: 3 }, purpose: ['storage', 'teaching'], value: { basis: [{ ...page, rev: 2, epoch: '1' }] },
  });
  expect((await read('old-edge')).purpose).toEqual(['storage', 'teaching']);
  expect((await read('link')).purpose).toEqual(['storage', 'teaching']);
});
