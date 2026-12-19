import { expect } from 'vitest';
import { queryRetrievalIndexText } from '@mangekyo/kernel';
import { emitTodo, listLiveFactRows, readTodo, type Tick } from '@mangekyo/kernel/host-api';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import { structuredClaim } from '@mangekyo/module-companion/views/claim';
import { researchPurpose } from '@mangekyo/module-companion/views/research';
import { openTakeaway } from '../../classroom-workbook/takeaway.ts';
import { conceptId, fixture, id, paperId } from '../../classroom-workbook/test/workbook-evidence.ts';
import { mutateFactAccess, seedStudioFact, studioPgTest } from '../../companion/test/fixtures/studio-pg.ts';
import { loadStudioTestModules, studioTestCommands } from '../../companion/test/modules.ts';
import { studioHost, studioLearner } from '../../core/identity.ts';
import { recallCandidates, teachingFocus, teachingRecipient } from '../../knowledge/context-focus.ts';
import { retrieveStudioContext } from '../../knowledge/studio-retrieval.ts';
import { discoverUnderstandingTodos, openUnderstandingExtraction } from '../research-understanding.ts';

studioPgTest('MAN-674 无关修改放行，按作用域隔离偏好、声明和暂缓，发布前复核撤权', async db => {
  const host = studioHost(db);
  const [companion, learner] = await loadStudioTestModules('companion', 'learner');
  const { send } = studioTestCommands(db, [companion, learner], 'govern', 'storage');
  const notes = ['free', 'scoped', 'managed', 'held', 'revoked'].map(id);
  const markdown = '我每次都先列方程再代入数值';
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    for (const note of notes) {
      await seedStudioFact(tx, tick, note, 'activity.organizerNote', { title: '代数', markdown, source: null },
        ['storage', researchPurpose, 'teaching']);
    }
  }));
  const jobs = await host.lockedTx(async tx => {
    const specs = await discoverUnderstandingTodos(tx, '0' as Tick, 1, Date.now());
    return tx.withLearnerWrite(async tick => {
      const tasks = [];
      for (const spec of specs) tasks.push((await emitTodo(tx, tick, spec, Date.now(), async () => true))!);
      return tasks;
    });
  });
  expect(jobs).toHaveLength(notes.length);
  const pref = { id: id('pref'), data: { text: '分步解释', scope: { context: id('scoped') } } };
  await send('learner.declarePreference', 'initial', pref);
  await send('learner.revisePreference', 'edit', { ...pref, expectedRev: 1, data: { ...pref.data, text: '先画图' } });
  await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
    const object = id('managed');
    await seedStudioFact(tx, tick, id('claim'), 'companion.claim', structuredClaim({
      origin: 'learner', action: 'remember', authority: 'directive', category: 'claim', sticky: true,
      scope: { kind: 'object', object, basis: [{ id: object, rev: 1, accessEpoch: '0' }] },
      text: '保留本人写法', valid_until: null, evidence_refs: [], supersedes: null,
    }), ['storage']);
    await seedStudioFact(tx, tick, id('hold'), 'companion.memoryHold', { target: id('held'), held: true }, ['storage']);
  }));
  const sampled: string[] = [];
  const execute = openUnderstandingExtraction(db, companion, {
    route: 'local', cost: 0,
    async sample({ input }) {
      const { source: { ref } } = JSON.parse(input);
      sampled.push(ref.id);
      if (ref.id === id('revoked')) await mutateFactAccess(db, ref.id, { purpose: ['storage'], bumpEpoch: true });
      const entries = ['preference', 'observation'].map(kind => ({
        kind, text: kind === 'preference' ? '习惯先写方程' : '反复使用代入法', ttl: null, target: null,
        retention: kind === 'preference' ? kind : 'recurring_pattern', scope: { kind: 'object', object: ref.id },
        evidence_refs: [{ ...ref, anchor: 'markdown', excerpt: markdown, direction: 'support' }],
      }));
      return JSON.stringify({ entries });
    },
  })!;
  for (const job of jobs) {
    await execute({ learner: studioLearner, workId: job.id, generation: '1' }, job.id, async () => true);
    const success = [id('free'), id('scoped')].includes(job.spec.sourceFactRev.id);
    expect((await host.snapshot(tx => readTodo(tx, job.id)))?.state).toBe(success ? 'completed' : 'cancelled');
  }
  expect(sampled.sort()).toEqual([id('free'), id('scoped'), id('revoked')].sort());
  const rows = await host.snapshot(tx => listLiveFactRows(tx, { types: ['companion.memoryAssertion'] }));
  const facts = rows.map(r => r.data as { scope: { object: string }; kind: string });
  const kinds = (key: string) => facts.filter(f => f.scope.object === id(key)).map(f => f.kind).sort();
  expect(kinds('free')).toEqual(['observation', 'preference']);
  expect(kinds('scoped')).toEqual(['observation']);
  expect(facts).toHaveLength(3);
});

studioPgTest('MAN-674 口诀须逐项获准，按概念召回，复验接收方、暂缓及撤权', async db => {
  const { activity, host, workbook, submit } = await fixture(db);
  const [companion] = await loadStudioTestModules('companion');
  const { send } = studioTestCommands(db, [activity, companion], 'claim', 'storage', {
    crossModuleWrites: { 'activity.setWorkspaceTeaching': { set_purpose: ['companion.claim'] } },
  });
  const attempt = id('attempt');
  await submit('attempt');
  await workbook.setTeaching(paperId, attempt, { paperRev: 1, attemptRev: 1, enabled: true });
  const text = '过桥先变号';
  const saved = await openTakeaway(db, activity).mutate(paperId, attempt, 'save', {
    requestId: id('save'), attemptRev: 2, itemId: 'q1', text,
  }) as { id: string };
  const lookup = (anchor = conceptId, denied = '') => host.snapshot(async tx => {
    const result = await retrieveStudioContext(tx, {
      anchors: [anchor], scene: 'companion_turn', query: '', requireRelevance: true,
    }, teachingRecipient(fact => fact.ref.id !== denied), recallStudy);
    const points = recallCandidates(teachingFocus('', [anchor], result.packet), []);
    const keypoint = result.keypoints.find(point => point.factRef?.id === saved.id);
    expect(points.find(point => point.factId === saved.id)?.text).toBe(keypoint?.text);
    return keypoint?.text;
  });
  const grant = (enabled: boolean, expectedRev: number) => send('activity.setWorkspaceTeaching', String(enabled), {
    id: saved.id, expectedRev, enabled,
  });
  const indexed = () => host.snapshot(async tx => {
    const rows = await queryRetrievalIndexText(tx, { mode: 'graph', nodeIds: [conceptId], held: [], now: new Date() });
    return rows.some(row => row.id === saved.id);
  });
  expect(await indexed()).toBe(false);
  expect(await lookup()).toBeUndefined();
  await grant(true, 1);
  expect(await indexed()).toBe(true);
  expect(await lookup()).toBe(text);
  expect(await lookup(attempt)).toBe(text);
  expect(await lookup(id('unrelated'))).toBeUndefined();
  expect(await lookup(conceptId, attempt)).toBeUndefined();
  await send('companion.setMemoryHold', 'hold', { target: attempt, held: true });
  expect(await lookup()).toBeUndefined();
  await send('companion.setMemoryHold', 'release', { target: attempt, held: false });
  expect(await lookup()).toBe(text);
  await grant(false, 2);
  expect(await indexed()).toBe(false);
  expect(await lookup()).toBeUndefined();
});

studioPgTest('MAN-674 同卷不同概念只向抽取器发送未暂缓的题位', async db => {
  const { activity, host, question, savePaper, submit, createConcept } = await fixture(db);
  const [companion] = await loadStudioTestModules('companion');
  const { send } = studioTestCommands(db, [activity, companion], 'partial', 'storage');
  const other = id('other');
  const paperId = id('multi');
  const attemptId = id('partial');
  await createConcept('other', other, '加法');
  await savePaper('multi', paperId, [question, { ...question, id: 'q2', prompt: '计算 1+1', conceptIds: [other] }]);
  await submit('partial', paperId, { q1: '1', q2: '2' });
  await send('activity.setWorkbookResearchUse', 'allow', { paperId, attemptId, revision: 1, allowed: true });
  await send('companion.setMemoryHold', 'hold', { target: conceptId, held: true });
  const task = await host.lockedTx(async tx => {
    const [spec] = await discoverUnderstandingTodos(tx, '0' as Tick, 1, Date.now());
    return tx.withLearnerWrite(tick => emitTodo(tx, tick, spec!, Date.now(), async () => true));
  });
  const execute = openUnderstandingExtraction(db, companion, {
    route: 'local', cost: 0,
    async sample({ input }) {
      const { source: { ref, fragments } } = JSON.parse(input);
      expect(fragments).toMatchObject([{ anchor: 'q2', text: '2' }]);
      return JSON.stringify({ entries: [{
        kind: 'observation', text: '能完成加法', ttl: null, target: null, retention: 'recurring_pattern',
        scope: { kind: 'object', object: ref.id },
        evidence_refs: [{ ...ref, anchor: 'q2', excerpt: '2', direction: 'support' }],
      }] });
    },
  })!;
  await execute({ learner: studioLearner, workId: task!.id, generation: '1' }, task!.id, async () => true);
  expect(await host.snapshot(tx => readTodo(tx, task!.id))).toMatchObject({ state: 'completed' });
});
