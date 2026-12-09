import { expect, it } from 'vitest';
import { workbookRubricVersion } from '../../../../modules/activity/views/workbook-values.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { stableId, studioHost, studioLearner, studioModule } from '../../core/identity.ts';
import { openWorkbook } from '../workbook.ts';

it('MAN-120 原位单步修补：保留父提交修订 + 标记 assisted_weak 弱证据 + 返回重验后的 stepVerdicts', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const activity = await studioModule('activity');
    const workbook = openWorkbook(db, activity, { onResearchFactsChanged: async () => {} });
    const paper = await workbook.save({
      requestId: 'man120-paper',
      title: '动量推导卷',
      questions: [{ id: 'q1', kind: 'exact', prompt: '推导碰撞后共同速度', answers: ['v=1'] }],
    });
    const steps = ['设动量守恒', '列 m1v1 = m2v（错误）', '代入 2×3 = 6v', '解得 v = 1'];
    const submitted = await workbook.submit(paper.id, { requestId: 'man120-att-1', answers: { q1: steps.join('\n') } });
    const parent = submitted.attempts[0]!;
    expect(parent.rev).toBe(1);
    expect(parent.answers.q1).toBe(steps.join('\n'));

    const repaired = await workbook.repairStep(paper.id, parent.id, {
      itemId: 'q1', repairedStepIndex: 1, revisedStepText: '列 m1v1 = (m1+m2)v', requestId: 'man120-repair-1',
    }, '0');
    expect(repaired.parentSubmissionId).toBe(parent.id);
    expect(repaired.parentSubmissionRev).toBe(1);
    expect(repaired.repairedStepIndex).toBe(1);
    expect(repaired.evidenceTrack).toBe('assisted_weak');
    expect(repaired.assistedAfterFeedback).toBe(true);
    expect(repaired.independentStrongEvidence).toBe(false);
    expect(repaired.revisionText.split('\n')).toEqual([
      '设动量守恒', '列 m1v1 = (m1+m2)v', '代入 2×3 = 6v', '解得 v = 1',
    ]);
    expect(repaired.correctionId).toBeTruthy();
    expect(Array.isArray(repaired.stepVerdicts)).toBe(true);

    // 父提交修订仍保留（历史不可变），且新增一条记录该单步修补的订正。
    const after = await workbook.get(paper.id);
    expect(after.attempts.find(a => a.id === parent.id)?.answers.q1).toBe(steps.join('\n'));
    expect(after.attempts.find(a => a.id === parent.id)?.rev).toBe(1);

    // 非法步序被拒绝。
    await expect(
      workbook.repairStep(paper.id, parent.id, { itemId: 'q1', repairedStepIndex: 99, revisedStepText: 'x', requestId: 'man120-bad' }, '0'),
    ).rejects.toThrow();
    // 非多步（单行）作答不能修补（不满足 ≥2 步激活条件）。
    const solo = await workbook.submit(paper.id, { requestId: 'man120-att-solo', answers: { q1: 'v=1' } });
    await expect(
      workbook.repairStep(paper.id, solo.attempts[0]!.id, { itemId: 'q1', repairedStepIndex: 0, revisedStepText: 'x', requestId: 'man120-solo' }, '0'),
    ).rejects.toThrow();
    }, { postgres: false });
});
