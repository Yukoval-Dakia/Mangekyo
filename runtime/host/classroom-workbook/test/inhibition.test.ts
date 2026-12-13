import { expect, it } from 'vitest';
import { commandId, createCommandHandler, factId, readEffectiveDerivation } from '@mangekyo/kernel/host-api';
import { workbookAttemptType, workbookGradingVersion, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { setWorkspaceTeachingCommand } from '@mangekyo/module-activity/views/workspace-entry-values';
import { assetType, questionTextBlocks } from '@mangekyo/module-content/views/asset-contract';
import { knowledgeEdgeType, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { questionStateId, questionStateType } from '@mangekyo/module-content/views/question-state';
import { mistakeCrystalType } from '@mangekyo/module-companion/views/mistake-crystal-def';
import { modelCompetitionType } from '@mangekyo/module-learner/views/model-competition';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { displayPaperItems, mutateFactAccess, seedStudioFact } from '../../companion/test/fixtures/studio-pg.ts';
import { openCarePause } from '../../core/care-pause.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openStrategicAlignment } from '../../knowledge/strategic-alignment.ts';
import { createModelCompetitionScheduler } from '../../research/faculty-signals.ts';
import { openTakeaway } from '../takeaway.ts';
import { openWorkbook } from '../workbook.ts';

it.each([true, false])('MAN-247 真实授权、交卷重放和后台退场，已看提示 %s', async assisted => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const workbook = openWorkbook(db, await studioModule('activity'), { onResearchFactsChanged: async () => {} });
    const conceptId = factId(stableId('force'));
    const paperId = factId(stableId('integrated'));
    const crystal = stableId('old-model');
    const sources = [1, 2, 3].map(n => factId(stableId('wrong', String(n))));
    const question = {
      id: 'q1', kind: 'exact', prompt: '合力方向如何？', answers: ['向左'], selfCheck: false, explanation: null, conceptIds: [conceptId],
    };
    const paper = { title: '练习', materialId: null, savedAt: '2025-11-01T00:00:00.000Z', questions: [question] };
    const allowed = ['storage', 'teaching'];
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const seed = (id: string, type: string, data: unknown) => seedStudioFact(tx, tick, id, type, data, allowed);
      await seed(conceptId, 'content.asset', { kind: 'concept', title: '力' });
      await seed(paperId, workbookPaperType, {
        ...paper, questions: [question, ...[2, 3, 4].map(n => ({ ...question, id: 'q' + n, prompt: '其他题' + n, conceptIds: undefined }))],
      });
      for (const id of sources) {
        await seed(id, workbookAttemptType, {
          paperId: stableId('older', id), requestId: 'wrong-' + id, submittedAt: paper.savedAt, paper,
          gradingVersion: workbookGradingVersion, answers: { q1: '向右' },
          feedback: [{ questionId: 'q1', result: 'incorrect', answer: '向右', expected: { kind: 'exact', values: ['向左'] } }],
        });
      }
      await seed(crystal, mistakeCrystalType, {
        conceptId, patternKey: 'force', rule: '旧直觉；核对受力方向和参考系', supersedes: null,
        sourceRefs: sources.map(id => ({ id, rev: 1, accessEpoch: '0', itemId: 'q1' })),
      });
    }));
    const scheduler = createModelCompetitionScheduler(db);
    const slot = () => host.snapshot(tx => readEffectiveDerivation(tx, {
      slotType: modelCompetitionType, slotKey: conceptId, requireCurrent: true,
    }));
    const cue = () => workbook.preSubmitCue(paperId, 1, 'q1');
    expect(await scheduler.runNow()).toContain(conceptId);
    expect(await cue()).toBeNull();
    const low = factId(stableId('easy'));
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, low, workbookPaperType, paper, allowed)));
    await displayPaperItems(workbook, low, 1, ['q1']);
    const easy = await workbook.submit(low, { requestId: 'low-load-pass', paperRev: 1, answers: { q1: '向左' } });
    const easyAttempt = easy.attempts[0]!.id;
    const handle = createCommandHandler(db, { modules: [await studioModule('activity')], hooks: { async onFactsChanged() {} } });
    const grant = (id: string) => handle({
      actor: 'learner', learner: studioLearner, purpose: 'storage', id: commandId(stableId('grant', id)),
      type: setWorkspaceTeachingCommand, input: { id, expectedRev: 1, enabled: true },
    });
    await grant(easyAttempt);
    await scheduler.runNow();
    expect((await slot())?.value).toMatchObject({ relapse_state: 'suppressed_low_load' });
    expect(await cue()).toEqual({ itemId: 'q1', text: '交卷前停 2 秒：核对受力方向和参考系', justGraduated: false });
    expect(await workbook.preSubmitCue(paperId, 1, 'q2')).toBeNull();
    expect(await workbook.preSubmitCue(paperId, 2, 'q1')).toBeNull();
    const strategy = openStrategicAlignment(db);
    await strategy.saveCampaign({ phase: 'shield', expectedRev: null });
    expect(await cue()).toBeNull();
    await strategy.saveCampaign({ phase: 'sync', expectedRev: 1 });
    expect(await cue()).toBeTruthy();
    const pause = openCarePause(db, await studioModule('companion'));
    await pause.pause('pause-inhibition');
    expect(await cue()).toBeNull();
    await pause.resume();
    for (const id of [crystal, conceptId, sources[0]!, easyAttempt, paperId]) {
      await mutateFactAccess(db, id, { purpose: ['storage'] });
      expect(await cue()).toBeNull();
      await mutateFactAccess(db, id, { purpose: allowed });
    }
    expect(await cue()).toBeTruthy();
    await displayPaperItems(workbook, paperId, 1, ['q1']);
    if (assisted) {
      const hints = openTakeaway(db, await studioModule('activity'));
      await hints.recordHintExposure(paperId, { paperRev: 1, itemId: 'q1', level: 'lateral_intuition', channel: 'geometric_picture' });
    }
    const body = { requestId: 'high-load-pass', paperRev: 1, answers: { q1: '向左' } };
    const receipt = await workbook.submit(paperId, body);
    if (assisted) expect(receipt.inhibitionGraduation).toBeUndefined();
    else expect(receipt.inhibitionGraduation).toMatchObject({ itemId: 'q1', text: expect.stringContaining('你自己按住了') });
    expect(await cue()).toBeNull();
    expect((await workbook.submit(paperId, body)).inhibitionGraduation).toBeUndefined();
    expect((await workbook.get(paperId)).inhibitionGraduation).toBeUndefined();
    await scheduler.runNow();
    expect(await cue()).toBeNull();
    await grant(receipt.attempts[0]!.id);
    await scheduler.runNow();
    scheduler.stop();
    expect((await slot())?.value).toMatchObject(assisted
      ? { relapse_state: 'suppressed_low_load', high_load_passes: 0 }
      : { relapse_state: 'inhibited_under_load', high_load_passes: 1 });
    if (assisted) expect(await cue()).toMatchObject({ justGraduated: false });
    else expect(await cue()).toBeNull();
  }, { postgres: false });
}, 30_000);

it('MAN-247 题库题沿无剧透变式完成低高负荷跃迁，同时阻断重做原题与剧透变式', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const host = studioHost(db);
    const activity = await studioModule('activity');
    const workbook = openWorkbook(db, activity, { onResearchFactsChanged: async () => {} });
    const handle = createCommandHandler(db, { modules: [activity], hooks: { async onFactsChanged() {} } });
    const grant = (id: string) => handle({
      actor: 'learner', learner: studioLearner, purpose: 'storage', id: commandId(stableId('grant-qb', id)),
      type: setWorkspaceTeachingCommand, input: { id, expectedRev: 1, enabled: true },
    });
    const conceptId = factId(stableId('qb-force'));
    const [q1, q2, q3, q4] = ['q1', 'q2', 'q3', 'q4'].map(k => factId(stableId('qb-asset', k)));
    const oldPapers = [1, 2, 3].map(n => factId(stableId('qb-old-paper', String(n))));
    const [redoPaper, spoiledPaper, lowPaper, highPaper] = ['redo', 'spoiled', 'low', 'high'].map(k => factId(stableId('qb-paper', k)));
    const crystal = stableId('qb-crystal');
    const allowed = ['storage', 'teaching'];
    const makeQ = (id: string, sourceId: ReturnType<typeof factId>, prompt: string, ans: string) => ({
      id, kind: 'exact' as const, prompt, answers: [ans], selfCheck: false, explanation: null,
      sourceQuestionRef: { id: sourceId, rev: 1 },
    });
    const use = (id: ReturnType<typeof factId>) => ({ id, rev: 1, accessEpoch: '0' });
    await host.lockedTx(tx => tx.withLearnerWrite(async tick => {
      const seed = (id: string, type: string, data: unknown) => seedStudioFact(tx, tick, id, type, data, allowed);
      await seed(conceptId, assetType, { kind: 'concept', title: '牛顿受力', blocks: [] });
      for (const [qid, title, prompt, ans] of [
        [q1!, '原题', '斜面物块合力方向？', '沿斜面向下'],
        [q2!, '无剧透低负荷变式', '光滑斜面物块合力方向？', '沿斜面向下'],
        [q3!, '无剧透高负荷变式', '综合斜面系统合力方向？', '沿斜面向下'],
        [q4!, '剧透变式', '原题换数合力方向？', '沿斜面向下'],
      ] as const) {
        await seed(qid, assetType, { kind: 'question', title, promptBlockId: 'prompt', blocks: questionTextBlocks(prompt, ans) });
        await seed(await questionStateId(qid), questionStateType, { questionId: qid, restrictions: [], last: null, recheck: 0 });
        await seed(factId(stableId('qb-target', qid)), knowledgeEdgeType, parseKnowledgeEdge({
          kind: 'targets_concept', from: { kind: 'question', sourceUse: use(qid) }, to: { kind: 'concept', sourceUse: use(conceptId) },
          sourceUses: [use(qid), use(conceptId)], scope: '受力分析',
        }));
      }
      for (const [suffix, target, spoilsNext] of [['v2', q2!, 'none'], ['v3', q3!, 'none'], ['v4', q4!, 'former']] as const) {
        await seed(factId(stableId('qb-edge', suffix)), knowledgeEdgeType, parseKnowledgeEdge({
          kind: 'variant_of', from: { kind: 'question', sourceUse: use(target) }, to: { kind: 'question', sourceUse: use(q1!) },
          sourceUses: [use(target), use(q1!)], scope: '同受力模型变式',
          variant: { familyId: 'force-family', relation: 'single_condition', preserved: ['受力方向'], changed: ['斜面条件'], spoilsNext },
        }));
      }
      for (const [idx, pid] of oldPapers.entries()) {
        await seed(pid, workbookPaperType, {
          title: '旧卷' + idx, materialId: null, savedAt: `2025-11-01T0${idx}:00:00.000Z`,
          questions: [makeQ('i1', q1!, '斜面物块合力方向？', '沿斜面向下')],
        });
      }
      await seed(redoPaper!, workbookPaperType, {
        title: '重做原题', materialId: null, savedAt: '2025-11-02T00:00:00.000Z',
        questions: [makeQ('i1', q1!, '斜面物块合力方向？', '沿斜面向下')],
      });
      await seed(spoiledPaper!, workbookPaperType, {
        title: '剧透变式卷', materialId: null, savedAt: '2025-11-02T01:00:00.000Z',
        questions: [makeQ('i1', q4!, '原题换数合力方向？', '沿斜面向下')],
      });
      await seed(lowPaper!, workbookPaperType, {
        title: '低负荷变式卷', materialId: null, savedAt: '2025-11-02T02:00:00.000Z',
        questions: [makeQ('i1', q2!, '光滑斜面物块合力方向？', '沿斜面向下')],
      });
      await seed(highPaper!, workbookPaperType, {
        title: '高负荷综合卷', materialId: null, savedAt: '2025-11-02T03:00:00.000Z',
        questions: [
          makeQ('i1', q3!, '综合斜面系统合力方向？', '沿斜面向下'),
          ...[2, 3, 4].map(n => ({ id: 'i' + n, kind: 'exact', prompt: '其他题' + n, answers: ['A'], selfCheck: false, explanation: null })),
        ],
      });
    }));
    // 通过真实 workbook.submit 写入三次旧错答，确保 itemHistory 识别同题源的既有作答反馈。
    const oldAttemptRefs: { id: ReturnType<typeof factId>; rev: number; accessEpoch: string; itemId: string }[] = [];
    for (const [idx, pid] of oldPapers.entries()) {
      await displayPaperItems(workbook, pid, 1, ['i1']);
      const wrong = await workbook.submit(pid, { requestId: `qb-old-wrong-${idx}`, paperRev: 1, answers: { i1: '竖直向下' } });
      const aid = wrong.attempts[0]!.id;
      await grant(aid);
      oldAttemptRefs.push({ id: factId(aid), rev: 2, accessEpoch: '1', itemId: 'i1' });
    }
    await host.lockedTx(tx => tx.withLearnerWrite(tick => seedStudioFact(tx, tick, crystal, mistakeCrystalType, {
      conceptId, patternKey: 'slope-force', rule: '旧直觉；核对受力方向和参考系', supersedes: null,
      sourceRefs: oldAttemptRefs,
    }, allowed)));
    const scheduler = createModelCompetitionScheduler(db);
    const slot = () => host.snapshot(tx => readEffectiveDerivation(tx, {
      slotType: modelCompetitionType, slotKey: conceptId, requireCurrent: true,
    }));
    await scheduler.runNow();
    expect((await slot())?.value).toMatchObject({ state: 'observed', relapse_state: 'unknown' });
    // 1. 重做曾出错的原题 q1 与剧透变式 q4 均不得计入独立通过。
    for (const [pid, req] of [[redoPaper!, 'qb-redo-pass'], [spoiledPaper!, 'qb-spoiled-pass']] as const) {
      await displayPaperItems(workbook, pid, 1, ['i1']);
      const res = await workbook.submit(pid, { requestId: req, paperRev: 1, answers: { i1: '沿斜面向下' } });
      await grant(res.attempts[0]!.id);
      await scheduler.runNow();
      expect((await slot())?.value).toMatchObject({ relapse_state: 'unknown', low_load_passes: 0 });
    }
    // 2. 无剧透低负荷变式 q2 独立通过 -> suppressed_low_load，并在高负荷变式 q3 上浮出停顿微语。
    await displayPaperItems(workbook, lowPaper!, 1, ['i1']);
    const lowRes = await workbook.submit(lowPaper!, { requestId: 'qb-low-pass', paperRev: 1, answers: { i1: '沿斜面向下' } });
    await grant(lowRes.attempts[0]!.id);
    await scheduler.runNow();
    expect((await slot())?.value).toMatchObject({ relapse_state: 'suppressed_low_load', low_load_passes: 1 });
    expect(await workbook.preSubmitCue(highPaper!, 1, 'i1')).toEqual({
      itemId: 'i1', text: '交卷前停 2 秒：核对受力方向和参考系', justGraduated: false,
    });
    // 3. 无剧透高负荷变式 q3 独立通过 -> 立即返回毕业确认，且后台推进至 inhibited_under_load 自动退场。
    await displayPaperItems(workbook, highPaper!, 1, ['i1']);
    const highRes = await workbook.submit(highPaper!, { requestId: 'qb-high-pass', paperRev: 1, answers: { i1: '沿斜面向下' } });
    expect(highRes.inhibitionGraduation).toMatchObject({ itemId: 'i1', text: expect.stringContaining('你自己按住了') });
    await grant(highRes.attempts[0]!.id);
    await scheduler.runNow();
    scheduler.stop();
    expect((await slot())?.value).toMatchObject({ relapse_state: 'inhibited_under_load', high_load_passes: 1 });
    expect(await workbook.preSubmitCue(highPaper!, 1, 'i1')).toBeNull();
  }, { postgres: false });
}, 30_000);
