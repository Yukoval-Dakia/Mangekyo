import { expect, it } from 'vitest';
import { recallStudy } from '@mangekyo/executor-memory-engine/facade';
import { factId, listLiveFactRows, stableId } from '@mangekyo/kernel/host-api';
import { buildPocketCheatSheetData } from '@mangekyo/module-plan/views/offline-deliverables';
import { extractTodaySignalsFromC5 } from '@mangekyo/module-plan/views/today-c5-signals';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createStudioCommandHooks } from '../../core/command-hooks.ts';
import { studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { createLearnerContextAssembler, loadAuthoringBasis } from '../learner-context.ts';
import { examMisconceptions } from '../organizer.ts';
import { readMisconceptions } from '../misconceptions.ts';
import { readRecallPreview } from '../recall-preview.ts';
import { retrieveStudioContext } from '../studio-retrieval.ts';
import { readElasticSediments } from '../textbook-sediments.ts';

const id = (key: string) => factId(stableId('MAN-303', key));
const conceptId = id('concept'), paperId = id('paper'), attempt = id('submission'), turn = id('turn');
const now = new Date().toISOString();
const purpose = ['storage', 'teaching'];

it('MAN-303 同一错因合并授权证据，出题、活教材、考前口袋卡和同伴同步响应撤权', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const send = host.boundHandler([await studioModule('activity'), await studioModule('learner')], createStudioCommandHooks());
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, conceptId, 'content.asset', {
        kind: 'concept', title: '动量守恒', canonicalName: '动量守恒', aliases: [], merged_into: null,
      }, purpose);
    }));
    await send({
      type: 'activity.saveWorkbookPaper', purpose: 'storage', requestId: 'man303-paper',
      input: { id: paperId, data: {
        title: '物理练习', savedAt: now,
        questions: [{ id: 'q', kind: 'exact', prompt: '动量守恒吗？', answers: ['是'], explanation: '看外力', conceptIds: [conceptId] }],
      } },
    });
    const grant = (id: string) => send({
      type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'grant-' + id, input: { id, expectedRev: 1, enabled: true },
    });
    await grant(paperId);
    await send({
      type: 'activity.submitWorkbookAttempt', purpose: 'storage', requestId: 'man303-attempt',
      input: { id: attempt, data: { paperId, requestId: 'man303-answer', submittedAt: now, answers: { q: '否' } } },
    });
    const read = (denied?: string) => host.snapshot(tx => readMisconceptions(tx, f => f.ref.id !== denied));
    expect((await read()).items).toEqual([]);
    await grant(attempt);
    const initial = (await read()).items;
    expect(initial).toHaveLength(1);
    const { id: entity, rule } = initial[0]!.value;
    expect((await read(paperId)).items).toEqual([]);
    await send({
      type: 'activity.recordWorkbookCorrection', purpose: 'storage', requestId: 'man303-correction',
      input: { id: id('correction'), purpose: 'teaching', data: {
        paperId, note: '先画出受力图。', attempt: { id: attempt, rev: 2 }, itemId: 'q',
      } },
    });
    await send({
      type: 'learner.declareCognitiveRebuttal', purpose: 'storage', requestId: 'man303-rebuttal',
      input: { id: id('rebuttal'), teach: true, data: {
        kind: 'execution_slip', conceptId, declaredAt: now, targetSubmissionId: attempt,
      } },
    });
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, turn, 'activity.studyTurn', {
      activeProviderId: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:9901/v1', model: 'test',
      sessionId: turn, parentId: null, caseId: 'companion', answer: '动量守恒需要什么条件？',
      workspaceRevision: 'workspace', accountRevision: '11111111-2222-3333-4444-555555555555',
      currentObject: { kind: 'attempt', id: attempt, rev: 2, basisDigest: 'a'.repeat(64) },
    }, purpose)));
    await send({
      type: 'learner.appendMisconception', purpose: 'storage', requestId: 'man303-dialogue',
      input: { id: turn, rev: 1, accessEpoch: '0' },
    });
    await send({
      type: 'activity.recordInteractiveCheck', purpose: 'storage', requestId: 'man303-check',
      input: {
        checkId: id('check'), turnId: turn, sessionId: turn, intent: 'micro_check', conceptIds: [conceptId],
        promptSummary: '合外力为零吗？', response: { answers: [] }, evidenceTier: 'assisted', outcome: 'correct', occurredAt: now,
      },
    });
    const { items } = await read();
    expect(items).toHaveLength(1);
    expect(items[0]!.value).toMatchObject({ id: entity, status: 'active', rule });
    expect(items[0]!.value.evidenceRefs.map(e => e.kind).sort()).toEqual([
      'correction', 'dialogue', 'interactive', 'rebuttal', 'workbook',
    ]);
    const consumers = () => host.snapshot(async tx => {
      const context = await createLearnerContextAssembler(tx).assemble({
        surface: 'copilot', privacyProfile: 'standard', purposeMask: ['teaching'], now,
        recipientCheck: async () => true, timeZone: 'UTC',
      });
      const mistakeCrystals = await examMisconceptions(tx, [conceptId], async () => {});
      expect(mistakeCrystals.map(m => m.rule)).toEqual(extractTodaySignalsFromC5(context).mistakeCrystals.map(m => m.rule));
      expect(await examMisconceptions(tx, [id('outside')], async () => {})).toEqual([]);
      const sheet = buildPocketCheatSheetData({ day: now.slice(0, 10), mistakeCrystals });
      const { anchors } = await readElasticSediments(tx, {
        kind: 'textbook', learner: studioLearner, id: id('page'), rev: 1, accessEpoch: '0', purpose,
        title: '物理', blocks: [{ id: 'b', parentId: null, body: { kind: 'text', text: '动量' } }], references: [],
      }, { b: [{ conceptId, state: 'decaying' }] }, now);
      const author = await loadAuthoringBasis(tx, { conceptId }, () => true);
      return [
        author.context.stickingPoints.find(p => p.kind === 'misconception')?.excerpt, anchors.get('b')?.check,
        sheet.panels[0].items[0]?.detail, context.blocks.find(b => b.id === 'B6')?.items.find(i => i.text === rule)?.text,
      ];
    });
    expect(await consumers()).toEqual(Array(4).fill(rule));
    expect(await host.snapshot(tx => listLiveFactRows(tx, {
      types: ['companion.mistakeCrystal', 'companion.memoryAssertion'],
    }))).toEqual([]);
    const privateTurn = await host.snapshot(tx => createLearnerContextAssembler(tx).assemble({
      surface: 'copilot', privacyProfile: 'turn_only', purposeMask: ['teaching'], now, recipientCheck: async () => true, timeZone: 'UTC',
    }));
    expect(JSON.stringify(privateTurn)).not.toContain(rule);
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id('hold'), 'companion.memoryHold', { target: turn, held: true }, ['storage'])));
    expect((await read()).items[0]!.value.evidenceRefs.map(e => e.kind).sort()).toEqual(['correction', 'rebuttal', 'workbook']);
    await mutateFactAccess(db, attempt, { purpose: ['storage'], bumpEpoch: true });
    expect(await consumers()).toEqual(Array(4).fill(undefined));
    await mutateFactAccess(db, attempt, { purpose, bumpEpoch: true });
    expect((await read()).items).toEqual([]);
  }, { postgres: Boolean(testDatabaseUrl) }));

it('MAN-303 暂不带入收起聚合后的整条错因，且回忆预览精确定位多错题作答中的对应题位', { timeout: 30000 }, () =>
  withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const send = host.boundHandler([await studioModule('activity'), await studioModule('learner')], createStudioCommandHooks());
    const c1 = id('c1'), c2 = id('c2'), pMulti = id('paper-multi'), att1 = id('att-1'), att2 = id('att-2');
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, c1, 'content.asset', { kind: 'concept', title: '牛顿第一定律', blocks: [] }, purpose);
      await seedStudioFact(tx, tick, c2, 'content.asset', { kind: 'concept', title: '欧姆定律', blocks: [] }, purpose);
    }));
    await send({
      type: 'activity.saveWorkbookPaper', purpose: 'storage', requestId: 'man303-multi-paper',
      input: { id: pMulti, data: {
        title: '综合练习', savedAt: now,
        questions: [
          { id: 'q1', kind: 'exact', prompt: '第一题惯性判断', answers: ['是'], explanation: '惯性看质量', conceptIds: [c1] },
          { id: 'q2', kind: 'exact', prompt: '第二题欧姆计算', answers: ['2'], explanation: '电压除以电阻', conceptIds: [c2] },
        ],
      } },
    });
    const grant = (fid: string) => send({
      type: 'activity.setWorkspaceTeaching', purpose: 'storage', requestId: 'grant-' + fid, input: { id: fid, expectedRev: 1, enabled: true },
    });
    await grant(pMulti);
    await send({
      type: 'activity.submitWorkbookAttempt', purpose: 'storage', requestId: 'man303-multi-att1',
      input: { id: att1, data: { paperId: pMulti, requestId: 'man303-multi-a1', submittedAt: now, answers: { q1: '否', q2: '9' } } },
    });
    await grant(att1);
    await send({
      type: 'activity.submitWorkbookAttempt', purpose: 'storage', requestId: 'man303-multi-att2',
      input: { id: att2, data: { paperId: pMulti, requestId: 'man303-multi-a2', submittedAt: now, answers: { q1: '否', q2: '2' } } },
    });
    await grant(att2);
    const items = (await host.snapshot(tx => readMisconceptions(tx, () => true))).items;
    const m1 = items.find(i => i.value.conceptId === c1)!;
    const m2 = items.find(i => i.value.conceptId === c2)!;
    expect(m1.value.sourceRefs).toHaveLength(2);
    const preview2 = await host.snapshot(tx => readRecallPreview(tx, m2.fact.ref.id, m2.fact.ref.rev, m2.fact.accessEpoch));
    expect(preview2?.excerpt).toContain('第二题欧姆计算');
    expect(preview2?.excerpt).not.toContain('第一题惯性判断');
    const recalledBefore = await host.snapshot(tx =>
      retrieveStudioContext(tx, { scene: 'companion_turn', query: '惯性判断', anchors: [c1] }, () => true, recallStudy),
    );
    expect(recalledBefore.keypoints.some(k => k.topic === 'misconception' && k.factRef?.id === m1.fact.ref.id)).toBe(true);
    await host.lockedTx(tx => tx.withLearnerWrite(tick =>
      seedStudioFact(tx, tick, id('hold-m1'), 'companion.memoryHold', { target: m1.fact.ref.id, held: true }, ['storage'])));
    const afterHold = (await host.snapshot(tx => readMisconceptions(tx, () => true))).items;
    expect(afterHold.some(i => i.value.conceptId === c1)).toBe(false);
    expect(afterHold.some(i => i.value.conceptId === c2)).toBe(true);
    const recalledAfter = await host.snapshot(tx =>
      retrieveStudioContext(tx, { scene: 'companion_turn', query: '惯性判断', anchors: [c1] }, () => true, recallStudy),
    );
    expect(recalledAfter.keypoints.some(k => k.topic === 'misconception' &&
      (k.factRef?.id === m1.fact.ref.id || k.sourceRefs.some(r => r.id === att2)))).toBe(false);
    expect(recalledAfter.keypoints.some(k => k.topic === 'misconception' && k.factRef?.id === m2.fact.ref.id)).toBe(true);
  }, { postgres: Boolean(testDatabaseUrl) }));

it('MAN-338 同一次检查关联多个概念时仅投影一个已授权标题，不从未授权概念补名', () =>
  withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const checkId = id('multi-check');
    const other = id('other');
    const hidden = id('hidden');
    const concepts = [conceptId, other, hidden];
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      await seedStudioFact(tx, tick, hidden, 'content.asset', { kind: 'concept', title: '未公开概念' }, ['storage']);
      await seedStudioFact(tx, tick, checkId, 'activity.interactiveCheck', {
        conceptIds: concepts, outcome: 'incorrect', errorStage: 'modeling',
      }, purpose);
      for (const cid of concepts) {
        await seedStudioFact(tx, tick, id('cause-' + cid), 'learner.misconception', {
          conceptId: cid, itemId: checkId, origin: 'activity.interactiveCheck',
          source: { id: checkId, rev: 1, accessEpoch: '0' },
        }, purpose);
      }
    }));
    await host.snapshot(async tx => {
      const { items } = await readMisconceptions(tx, () => true);
      expect(items).toHaveLength(3);
      const titles = new Map([[conceptId, '动量守恒']]);
      const check = async () => {};
      const titled = items.find(item => item.value.conceptId === conceptId)!.value;
      expect(await examMisconceptions(tx, [conceptId, other], check, titles)).toEqual([
        { factId: titled.id, conceptTitle: '动量守恒', rule: titled.rule },
      ]);
      const unknown = await examMisconceptions(tx, [hidden], check, titles);
      expect(unknown).toHaveLength(1);
      expect(unknown[0]).not.toHaveProperty('conceptTitle');
      expect(JSON.stringify(unknown)).not.toContain('未公开概念');
      expect(await examMisconceptions(tx, [], check, titles)).toEqual([]);
    });
  }, { postgres: false }), 30000);
