import { expect, it } from 'vitest';
import { startStudioHttp, studioJsonApi } from '../../companion/test/fixtures/studio-http.ts';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { studioLearner, studioModule } from '../../core/identity.ts';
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

it('MAN-250 HTTP 复盘只投影可订正的多步错答，拒绝无效修补并在重读后保留弱证据', async () => {
  await withLearnerDatabase(studioLearner, async db => {
    const workbook = openWorkbook(db, await studioModule('activity'));
    const { origin, close } = await startStudioHttp(db, { workbook });
    const api = studioJsonApi<Record<string, unknown>>(origin, { strict: true });
    const read = studioJsonApi<Awaited<ReturnType<typeof workbook.get>>>(origin, { strict: true });
    try {
      const expected = 'F=ma\na=F/m\na=2';
      const original = 'F=ma\na=m/F\na=2';
      const paper = await api('POST', '/api/papers', {
        requestId: 'man250-paper', title: '力学卷',
        questions: [
          { id: 'q1', kind: 'exact', prompt: '推导加速度', answers: [expected], explanation: '第 2 步公式变形有误' },
          { id: 'q2', kind: 'exact', prompt: '结果', answers: ['8'] },
          { id: 'q3', kind: 'exact', prompt: '写出名称', answers: ['牛顿'] },
          { id: 'q4', kind: 'exact', prompt: '再次推导', answers: [expected] },
          { id: 'q5', kind: 'exact', prompt: '求速度', answers: ['v=5'] },
          { id: 'q6', kind: 'exact', prompt: '等价写法推导加速度', answers: [expected] },
          {
            id: 'q7', kind: 'exact', prompt: '否定评语与等价首步推导', answers: [expected],
            explanation: '第 1 步没有错误，第 2 步公式变形有误',
          },
          {
            id: 'q8', kind: 'exact', prompt: '倒序多处评语推导', answers: [expected],
            explanation: '第 3 步代入有误，第 2 步公式变形有误',
          },
        ],
      });
      expect(paper.status).toBe(201);
      const path = '/api/papers/' + paper.body.id;
      const submitted = await read('POST', path + '/attempts', {
        requestId: 'man250-submission',
        answers: {
          q1: original, q2: '7', q3: '第一段\n第二段', q4: expected, q5: 's=10\nt=2\nv=6',
          q6: 'ma=F\na=m/F\na=2', q7: 'ma=F\na=m/F\na=2', q8: 'F=ma\na=m/F\na=3',
        },
      });
      expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
      const attempt = (await read('GET', path)).body.attempts[0]!;
      expect(Object.keys(attempt.stepVerdicts!).sort()).toEqual(['q1', 'q5', 'q6', 'q7', 'q8']);
      expect(attempt.stepVerdicts?.q1?.map(s => s.status)).toEqual(['valid', 'first_divergence', 'unknown']);
      expect(attempt.stepVerdicts?.q1?.[1]?.tentative).toBeUndefined();
      expect(attempt.stepVerdicts?.q5?.map(s => s.status)).toEqual(['unknown', 'unknown', 'first_divergence']);
      expect(attempt.stepVerdicts?.q5?.[2]?.tentative).toBe(true);
      // 仅凭参考文本差异时保持 tentative，不把数学等价的 ma=F 钉死为已确认错误，且不阻止修补真正的第 2 步。
      expect(attempt.stepVerdicts?.q6?.map(s => s.status)).toEqual(['first_divergence', 'unknown', 'unknown']);
      expect(attempt.stepVerdicts?.q6?.[0]?.tentative).toBe(true);
      // 明确评语含“第 1 步没有错误，第 2 步公式变形有误”且首步写法不同：忽略否定句并清除更早文本差异，唯一分岔点钉在第 2 步。
      expect(attempt.stepVerdicts?.q7?.map(s => s.status)).toEqual(['unknown', 'first_divergence', 'unknown']);
      expect(attempt.stepVerdicts?.q7?.[1]?.tentative).toBeUndefined();
      // 倒序指出多处错误时（第 3 步先于第 2 步被提及），仍取最早出错的第 2 步作为首个分岔点。
      expect(attempt.stepVerdicts?.q8?.map(s => s.status)).toEqual(['valid', 'first_divergence', 'unknown']);
      expect(attempt.stepVerdicts?.q8?.[1]?.tentative).toBeUndefined();
      const route = path + '/attempts/' + attempt.id + '/step-repairs';
      const request = {
        requestId: 'man250-repair', itemId: 'q1', repairedStepIndex: 1, revisedStepText: 'a=F/m', attemptRev: attempt.rev,
      };
      for (const invalid of [
        null, [], {}, { ...request, itemId: undefined }, { ...request, requestId: undefined },
        ...['', '  ', 'a\nb', 42, undefined].map(revisedStepText => ({ ...request, revisedStepText })),
        ...[-1, 3, 0.1, '1', null, undefined].map(repairedStepIndex => ({ ...request, repairedStepIndex })),
      ]) {
        const response = await api('POST', route, invalid);
        expect(response).toMatchObject({ status: 400, body: { error: expect.stringMatching(/\S/) } });
      }
      expect((await api('POST', route, { ...request, itemId: 'missing' })).status).toBe(404);
      expect((await api('POST', route, { ...request, itemId: 'q2' })).status).toBe(409);
      expect((await api('POST', route, { ...request, attemptRev: 2 })).status).toBe(409);
      expect((await api('POST', route, { ...request, repairedStepIndex: 0 })).status).toBe(409);
      expect((await api('POST', route, { ...request, itemId: 'q7', repairedStepIndex: 0 })).status).toBe(409);
      expect((await api('POST', route, { ...request, itemId: 'q8', repairedStepIndex: 2 })).status).toBe(409);
      expect((await api('POST', route, { ...request, itemId: 'q4' })).status).toBe(409);
      expect((await read('GET', path)).body.attempts[0]?.corrections).toBeUndefined();
      const equivRepair = await api('POST', route, {
        ...request, requestId: 'man250-q6-step1', itemId: 'q6', repairedStepIndex: 1, revisedStepText: 'a=F/m',
      });
      expect(equivRepair.status).toBe(200);
      expect((equivRepair.body.stepVerdicts as { stepIndex: number; status: string }[])[1]).toMatchObject({
        stepIndex: 1, status: 'valid',
      });
      const q7Repair = await api('POST', route, {
        ...request, requestId: 'man250-q7-step1', itemId: 'q7', repairedStepIndex: 1, revisedStepText: 'a=F/m',
      });
      expect(q7Repair.status).toBe(200);
      expect((q7Repair.body.stepVerdicts as { stepIndex: number; status: string }[])[1]).toMatchObject({
        stepIndex: 1, status: 'valid',
      });
      const q8Repair = await api('POST', route, {
        ...request, requestId: 'man250-q8-step1', itemId: 'q8', repairedStepIndex: 1, revisedStepText: 'a=F/m',
      });
      expect(q8Repair.status).toBe(200);
      expect((q8Repair.body.stepVerdicts as { stepIndex: number; status: string }[])[1]).toMatchObject({
        stepIndex: 1, status: 'valid',
      });
      const retry = await api('POST', route, { ...request, requestId: 'man250-retry', revisedStepText: 'a=mF' });
      expect(retry.status).toBe(200);
      expect((await read('GET', path)).body.attempts[0]?.stepVerdicts?.q1?.[1]).toMatchObject({
        status: 'first_divergence', stepText: 'a=mF',
      });
      const receipt = await api('POST', route, request);
      expect(receipt).toMatchObject({
        status: 200, watermark: '0',
        body: { evidenceTrack: 'assisted_weak', independentStrongEvidence: false, assistedAfterFeedback: true },
      });
      const conclusion = await api('POST', route, {
        ...request, requestId: 'man250-final', itemId: 'q5', repairedStepIndex: 2, revisedStepText: 'v=5',
      });
      expect(conclusion.status).toBe(200);
      const restored = (await read('GET', path)).body.attempts[0]!;
      expect(restored.stepVerdicts?.q5?.[2]).toEqual({ stepIndex: 2, stepText: 'v=5', status: 'valid' });
      expect(restored.stepVerdicts?.q1).toEqual(receipt.body.stepVerdicts);
      expect(restored.stepVerdicts?.q1?.[1]).toEqual({ stepIndex: 1, stepText: 'a=F/m', status: 'valid' });
      expect(restored).toMatchObject({
        rev: attempt.rev, answers: attempt.answers, correctCount: attempt.correctCount, feedback: attempt.feedback,
      });
    } finally { await close(); }
  }, { postgres: false });
});
