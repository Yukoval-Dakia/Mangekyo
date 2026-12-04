import { expect } from 'vitest';
import { stableId, studioLearner } from '../../host-core/identity.ts';
import { openCarePause } from '../../host-core/care-pause.ts';
import { factId, openClassrooms } from '../../classroom-workbook/classroom.ts';
import { createStudioCommandHooks } from '../../host-core/command-hooks.ts';
import { loadHistory, recentConversations } from '../sessions.ts';
import { openTransparency } from '../../research/transparency.ts';
import { carePauseScope, carePauseTtlMs } from '../../../modules/companion/care-pause.ts';
import { loadStudioTestModule } from './modules.ts';
import { seedStudioFact as seedFact, seedStudioTurn as seedTurn, studioPgTest } from './fixtures/studio-pg.ts';

studioPgTest('records a short-lived removable care pause gate and resumes', async db => {
  const gate = openCarePause(db, await loadStudioTestModule('companion'));
  expect((await gate.read()).active).toBe(false);
  const paused = await gate.pause('turn-1');
  expect(paused).toMatchObject({ active: true, scope: carePauseScope });
  expect(Date.parse(paused.expiresAt!) - Date.now()).toBeLessThanOrEqual(carePauseTtlMs);
  expect(JSON.stringify(paused)).not.toContain('turn-1');
  await expect(db.snapshot({ learner: studioLearner }, tx => gate.paused(tx))).resolves.toBe(true);
  await expect(gate.pause('turn-2')).resolves.toMatchObject({ revision: paused.revision });
  expect((await gate.resume()).active).toBe(false);
  await expect(db.snapshot({ learner: studioLearner }, tx => gate.paused(tx))).resolves.toBe(false);
  await expect(gate.resume()).resolves.toMatchObject({ active: false });
  await gate.pause('turn-3');
  await expect(db.snapshot({ learner: studioLearner }, tx => gate.status(tx, Date.now() + carePauseTtlMs + 1000))).resolves.toMatchObject({ active: false });
});

studioPgTest('isolates D10 carePause turns', async db => {
  const seed = (key: string, answer: string, crisis: boolean) => db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const id = stableId('d10t', key);
    await seedTurn(tx, tick, id, stableId('d10f', key), { sessionId: id, parentId: null, answer }, crisis ? { carePause: { triggered: true } } : {});
    return id;
  }));
  const crisis = await seed('crisis', '我活不下去了', true), normal = await seed('normal', '讲讲双曲线渐近线', false);
  const list = await recentConversations(db), title = (id: string) => list.find(r => r.id === id)?.title;
  expect([title(crisis), title(normal)]).toEqual(['安全支持对话', expect.stringContaining('渐近线')]);
  const [crisisTurns, normalTurns] = await Promise.all([loadHistory(db, crisis), loadHistory(db, normal)]);
  expect([crisisTurns[0]?.backgroundUnderstanding, normalTurns[0]?.backgroundUnderstanding]).toEqual([undefined, expect.anything()]);
  const ai = await openTransparency(db).aiActivity();
  expect([ai.recentTools.some(t => t.turnId === crisis), ai.recentTools.some(t => t.turnId === normal)]).toEqual([false, true]);
});

studioPgTest('handles D10 carePause in classroom start and adjust', async db => {
  const k = (n: string) => stableId('d10c', n), s1 = k('s1'), s2 = k('s2'), s3 = k('s3'), f2 = k('f2'), a2 = k('a2');
  const c1 = factId(stableId('classroom', s1)), c2 = factId(stableId('classroom', s2));
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    await seedTurn(tx, tick, s1, k('f1'), { sessionId: s1, parentId: null, answer: 'x', classroom: { mode: 'start', evidence: [] } }, { carePause: { triggered: true } });
    await seedFact(tx, tick, c1, 'activity.classroom', { topic: '我活不下去了', minutes: 20, sessionId: s1, status: 'active', steps: [], plans: [], lastTurnId: s1, pending: { turnId: s1, kind: 'start' } });
    await seedTurn(tx, tick, s2, f2, { sessionId: s2, parentId: null, answer: 'x', classroom: { mode: 'start', evidence: [] } }, { classroomPlan: ['第一步'] });
    await seedTurn(tx, tick, a2, k('fa'), { sessionId: s2, parentId: s2, answer: 'x', classroom: { mode: 'adjust', evidence: [], noteOnly: true, evidenceTurn: s2 } }, { carePause: { triggered: true } });
    await seedFact(tx, tick, c2, 'activity.classroom', { topic: '微积分', minutes: 20, sessionId: s2, status: 'active', steps: [{ id: 'step-1', title: '第一步', status: 'active', turnId: s2 }], plans: [{ turnId: s2, derivationId: f2 }], lastTurnId: a2, pending: { turnId: a2, kind: 'adjust' } });
    await seedTurn(tx, tick, s3, k('f3'), { sessionId: s2, parentId: a2, answer: 'x', classroom: { mode: 'advance', evidence: [] } }, {});
  }));
  const rooms = openClassrooms(db, {} as never, {} as never), adj = await rooms.get(c2);
  expect(await rooms.get(c1)).toMatchObject({ carePause: true, generation: 'ready', steps: [], topic: '安全支持对话' });
  expect([adj.carePause, adj.adjustmentFailed, adj.steps.length, (await rooms.listActive()).items.length]).toEqual([true, undefined, 1, 0]);
  const commands = openClassrooms(db, await loadStudioTestModule('activity'), createStudioCommandHooks());
  await commands.mutate(c1, 'finish', { requestId: 'd10-finish-1', expectedRev: 1 });
  await commands.mutate(c1, 'archive', { requestId: 'd10-archive-1', expectedRev: 2 });
  expect(await rooms.get(c1)).toMatchObject({ status: 'archived', carePause: true, topic: '安全支持对话' });
  await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
    const data = { topic: '微积分', minutes: 20, sessionId: s2, status: 'active',
      steps: [{ id: 'step-1', title: '第一步', status: 'presented', turnId: s2 }, { id: 'step-2', title: '第二步', status: 'active', turnId: s3 }],
      plans: [{ turnId: s2, derivationId: f2 }], lastTurnId: s3 };
    await tx.query('UPDATE facts SET current_rev=2,changed_tick=$2 WHERE learner_id=$1 AND id=$3', [studioLearner, tick, c2]);
    await tx.insert('fact_revs', { learner_id: studioLearner, purpose: ['teaching'], sticky: false, fact_id: c2, rev: 2, kind: 'value', author: 'learner', command_id: 'advance-1', tick, data: JSON.stringify(data) });
  }));
  expect(await rooms.get(c2)).toMatchObject({ carePause: true });
  expect((await rooms.listActive()).items).toEqual([]);
});
