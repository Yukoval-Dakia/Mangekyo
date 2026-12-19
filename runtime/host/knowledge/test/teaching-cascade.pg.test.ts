import { expect } from 'vitest';
import { factId, listLiveFactRows, readAuthChangedTick, type Db } from '@mangekyo/kernel/host-api';
import {
  mutateFactAccess, seedStudioFact, simpleQuestionAsset, studioPgTest,
} from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { openWorkspaceAccess } from '../../companion/workspace-access.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { stableId, studioHost } from '../../core/identity.ts';
import { backfillTeachingGraph } from '../teaching-cascade.ts';
import { openIqdb } from '../iqdb.ts';

const id = (key: string) => factId(stableId('cascade', key));

async function setup(db: Db) {
  const [content, activity, companion, capture, plan] = await loadStudioTestModules(
    'content', 'activity', 'companion', 'capture', 'plan',
  );
  const host = studioHost(db);
  const { send } = studioTestCommands(db, [content, companion, activity], 'grant', 'storage');
  for (const key of ['a', 'b']) {
    await send('content.saveQuestion', key, { id: id(key), asset: simpleQuestionAsset(key), purpose: 'storage' });
  }
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const key of ['concept', 'held', 'hidden', 'gone']) {
      const concept = { kind: 'concept', title: key, blocks: [] };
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
  return { host, visible, iqdb, grant, send, workspace: openWorkspaceAccess(db, activity, content, capture, plan) };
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
});

studioPgTest('MAN-679 · 课堂只沿已获准的题版展开', async db => {
  const { host, send, visible, workspace } = await setup(db);
  await send('content.setQuestionTeaching', 'legacy', { id: id('a'), expectedRev: 1, allowed: true });
  const blocks = ['a', 'b'].map(key => ({
    id: key, kind: 'question', title: key, status: 'unpresented',
    questionRef: { source: 'iqdb', id: id(key), rev: key === 'a' ? 2 : 1 },
    snapshot: { kind: 'short-answer', prompt: key, conceptId: id('hidden') },
  }));
  await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, id('lesson'), 'activity.classroom', {
    topic: 'lesson', minutes: 5, sessionId: id('session'), lastTurnId: id('turn'), status: 'active',
    steps: [], plans: [], handout: { version: 2, rev: 1, blocks },
  }, ['storage'])));
  await workspace.setTeaching(id('lesson'), { expectedRev: 1, enabled: true });
  expect(await visible()).toEqual(['a', 'aconcept', 'concept'].map(id).sort());
});

studioPgTest('MAN-679 · 口诀只补授权所钉概念，作答和整卷仍私有', async db => {
  const { send, visible, workspace, host } = await setup(db);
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
  await workspace.setTeaching(id('claim'), { expectedRev: 1, enabled: true });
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
