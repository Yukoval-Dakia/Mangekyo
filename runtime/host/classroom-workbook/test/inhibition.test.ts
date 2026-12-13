import { expect, it } from 'vitest';
import { commandId, createCommandHandler, factId, readEffectiveDerivation } from '@mangekyo/kernel/host-api';
import { workbookAttemptType, workbookGradingVersion, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import { setWorkspaceTeachingCommand } from '@mangekyo/module-activity/views/workspace-entry-values';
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
