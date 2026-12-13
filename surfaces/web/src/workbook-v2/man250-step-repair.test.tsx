// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import * as deletion from '../deletion-watermark.ts';
import * as api from './api.ts';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import type { WorkbookV2Detail } from './types.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

it('MAN-250 复盘在原题提交单步修补，保留失败草稿，防止重复提交并按服务端回执更新', async () => {
  const paperId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const attemptId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
  const answer = 'F=ma\na=m/F\na=2';
  const questions = [{ id: 'q1', kind: 'exact' as const, prompt: '推导加速度', selfCheck: false }];
  const paper: WorkbookV2Detail = {
    id: paperId, title: '力学', revision: 1, questions,
    attempts: [{
      id: attemptId, rev: 2, paperRev: 1, requestId: 'original', submittedAt: '2026-12-10T02:00:00Z', questions,
      answers: { q1: answer }, feedback: [{ questionId: 'q1', result: 'incorrect', answer }], correctionItemIds: ['q1'],
      stepVerdicts: { q1: [
        { stepIndex: 0, stepText: 'F=ma', status: 'valid' },
        { stepIndex: 1, stepText: 'a=m/F', status: 'first_divergence' },
        { stepIndex: 2, stepText: 'a=2', status: 'unknown' },
      ] },
    }],
  };
  localStorage.setItem(deletion.latestKey, '7');
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('7');
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadTakeawayReview').mockRejectedValue(new Error());
  vi.spyOn(api, 'loadDualBacktrace').mockRejectedValue(new Error());
  vi.spyOn(api, 'loadFaultPatterns').mockResolvedValue({ patterns: [], quietMode: true });
  vi.spyOn(transport, 'api').mockImplementation(async path =>
    path.endsWith('/presentation') ? { permit: 'granted', recorded: true } : {});
  const pending = Promise.withResolvers<Response>();
  const calls: RequestInit[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path !== '/api/papers/' + paperId + '/attempts/' + attemptId + '/step-repairs') return Response.json({});
    calls.push(init);
    if (calls.length === 1) return pending.promise;
    return Response.json({
      parentSubmissionId: attemptId, parentSubmissionRev: 2, evidenceTrack: 'assisted_weak', independentStrongEvidence: false,
      correctionVerdict: 'incorrect', stepVerdicts: [
        { stepIndex: 0, stepText: 'F=ma', status: 'valid' },
        { stepIndex: 1, stepText: 'a=F/m', status: 'valid' },
        { stepIndex: 2, stepText: 'a=2', status: 'unknown' },
      ],
    }, { headers: { [deletion.watermarkHeader]: '7' } });
  });
  const view = await mountComponent(<WorkbookSurface paperId={paperId} initialPaper={paper} />);
  const { container } = view;
  const button = () => container.querySelector<HTMLButtonElement>('.wbv2-ecf button')!;
  try {
    expect(container.querySelector('.wbv2-ecf')?.textContent).toContain('首个分岔点在第 2 步');
    const before = location.href;
    await clickElement(button());
    const input = container.querySelector<HTMLInputElement>('input[aria-label="修补第 2 步"]')!;
    await setInputValue(input, 'a=F/m');
    await clickElement(button());
    expect(button().disabled).toBe(true);
    await clickElement(button());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.body))).toMatchObject({
      itemId: 'q1', repairedStepIndex: 1, attemptRev: 2, revisedStepText: 'a=F/m', deletionWatermark: '7',
    });
    await act(async () => pending.resolve(Response.json({ error: '修补暂时失败，请重试。' }, { status: 400 })));
    expect(container.textContent).toContain('修补暂时失败，请重试。');
    expect(input.value).toBe('a=F/m');
    expect(button().disabled).toBe(false);
    await clickElement(button());
    expect(calls).toHaveLength(2);
    expect(container.querySelector('.wbv2-ecf')).toBeNull();
    expect(container.textContent).not.toContain('修补暂时失败');
    expect(container.textContent).toContain('a=m/F');
    expect(location.href).toBe(before);
  } finally { await view.unmount(); }
});

it('MAN-250 待确认分岔点允许学习者选择其他待核验步骤并按所选步序提交修补', async () => {
  const paperId = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
  const attemptId = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
  const answer = 'ma=F\na=m/F\na=2';
  const questions = [{ id: 'q1', kind: 'exact' as const, prompt: '推导加速度', selfCheck: false }];
  const paper: WorkbookV2Detail = {
    id: paperId, title: '力学', revision: 1, questions,
    attempts: [{
      id: attemptId, rev: 1, paperRev: 1, requestId: 'orig-tentative', submittedAt: '2026-12-10T02:00:00Z', questions,
      answers: { q1: answer }, feedback: [{ questionId: 'q1', result: 'incorrect', answer }],
      correctionItemIds: ['q1'], correctedItemIds: ['q1'],
      stepVerdicts: { q1: [
        { stepIndex: 0, stepText: 'ma=F', status: 'first_divergence', tentative: true },
        { stepIndex: 1, stepText: 'a=m/F', status: 'unknown' },
        { stepIndex: 2, stepText: 'a=2', status: 'unknown' },
      ] },
    }],
  };
  localStorage.setItem(deletion.latestKey, '7');
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('7');
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadTakeawayReview').mockRejectedValue(new Error());
  vi.spyOn(api, 'loadDualBacktrace').mockRejectedValue(new Error());
  vi.spyOn(api, 'loadFaultPatterns').mockResolvedValue({ patterns: [], quietMode: true });
  vi.spyOn(transport, 'api').mockImplementation(async path =>
    path.endsWith('/presentation') ? { permit: 'granted', recorded: true } : {});
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path !== '/api/papers/' + paperId + '/attempts/' + attemptId + '/step-repairs') return Response.json({});
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({
      parentSubmissionId: attemptId, parentSubmissionRev: 1, evidenceTrack: 'assisted_weak', independentStrongEvidence: false,
      correctionVerdict: 'incorrect', stepVerdicts: [
        { stepIndex: 0, stepText: 'ma=F', status: 'first_divergence', tentative: true },
        { stepIndex: 1, stepText: 'a=F/m', status: 'valid' },
        { stepIndex: 2, stepText: 'a=2', status: 'unknown' },
      ],
    }, { headers: { [deletion.watermarkHeader]: '7' } });
  });
  const view = await mountComponent(<WorkbookSurface paperId={paperId} initialPaper={paper} />);
  const { container } = view;
  try {
    expect(container.querySelector('.wbv2-corrected-badge')).not.toBeNull();
    const step2Btn = container.querySelector<HTMLButtonElement>('button[aria-label="修补第 2 步"]')!;
    expect(step2Btn).not.toBeNull();
    await clickElement(step2Btn);
    const input = container.querySelector<HTMLInputElement>('input[aria-label="修补第 2 步"]')!;
    await setInputValue(input, 'a=F/m');
    const submit = container.querySelector<HTMLButtonElement>('.wbv2-ecf-repair button[type="submit"]')!;
    await clickElement(submit);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ itemId: 'q1', repairedStepIndex: 1, revisedStepText: 'a=F/m' });
    expect(container.querySelector('.wbv2-ecf-step.is-valid')?.textContent).toContain('a=F/m');
    expect(container.querySelector('button[aria-label="修补第 2 步"]')).toBeNull();
    expect(container.querySelector('.wbv2-corrected-badge')).toBeNull();
  } finally { await view.unmount(); }
});

it('MAN-250 非自评精确答案题保持单行最终答案输入，不诱导分行推导导致误判', async () => {
  const strictView = await mountComponent(
    <FocusedQuestionCard paperId="p1" paperRev={1} index={0} total={2}
      question={{ id: 'q1', kind: 'exact', prompt: '求末速度', selfCheck: false }}
      answer="" onAnswer={() => {}} submitted={false} />,
  );
  try {
    const exactInput = strictView.container.querySelector<HTMLInputElement>('.wbv2-answer input[aria-label="答案"]');
    expect(exactInput).not.toBeNull();
    expect(exactInput?.placeholder).toBe('写下你的答案');
    expect(strictView.container.querySelector('.wbv2-answer textarea[aria-label="答案"]')).toBeNull();
  } finally { await strictView.unmount(); }
  const selfCheckView = await mountComponent(
    <FocusedQuestionCard paperId="p1" paperRev={1} index={1} total={2}
      question={{ id: 'q2', kind: 'exact', prompt: '自评推导过程', selfCheck: true }}
      answer="" onAnswer={() => {}} submitted={false} />,
  );
  try {
    const area = selfCheckView.container.querySelector<HTMLTextAreaElement>('.wbv2-answer textarea[aria-label="答案"]');
    expect(area).not.toBeNull();
    expect(area?.placeholder).toContain('推导过程可分行填写');
  } finally { await selfCheckView.unmount(); }
});
