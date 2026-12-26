// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import * as deletion from '../deletion-watermark.ts';
import * as access from '../workspace-access.tsx';
import * as frozen from '../workbook-submission.ts';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import * as api from './api.ts';
import type { WorkbookV2Assessment, WorkbookV2Detail } from './types.ts';

afterEach(() => vi.restoreAllMocks());

function reviewProfile(local: boolean, label: string, model: string) {
  return {
    id: 'review', label, baseUrl: 'http://127.0.0.1:3425/v1', model, protocol: 'openai' as const,
    reasoningEffort: 'low', hasKey: !local, localZeroCost: local,
  };
}

function mockReviewActions() {
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadFaultPatterns').mockResolvedValue({ patterns: [], quietMode: true });
}

function mockGrantedReview() {
  mockReviewActions();
  vi.spyOn(transport, 'api').mockImplementation(async path =>
    path.endsWith('/presentation') ? { permit: 'granted', recorded: true } : {});
}

async function review(local: boolean) {
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('wm-1');
  mockReviewActions();
  vi.spyOn(transport, 'api').mockImplementation((async (path, init) => {
    if (path.endsWith('/presentation')) {
      return (init?.body as { phase: string }).phase === 'permit' ? { permit: 'permit' } : { recorded: true };
    }
    return {};
  }) as typeof transport.api);
  const questions = ['one', 'two', 'blank', 'done'].map(id => ({
    id, kind: 'rubric' as const, prompt: '说明理由', selfCheck: false, rubricVersion: 'v1',
  }));
  const grade = (questionId: string): WorkbookV2Assessment => ({
    id: 'grade-' + questionId, questionId, verdict: 'correct', feedback: '理由充分', evidence: [],
  });
  const graded = [grade('done')];
  const paper = (): WorkbookV2Detail => ({
    id: 'paper', revision: 1, title: '生物', questions,
    attempts: [{
      id: 'attempt', rev: 1, paperRev: 1, questions, requestId: 'original', submittedAt: new Date().toISOString(),
      feedback: questions.map(q => ({ questionId: q.id, result: 'pending', answer: q.id === 'blank' ? null : '设置对照组' })),
      assessments: [...graded],
    }],
  });
  const assess = vi.spyOn(api, 'assessRubric').mockImplementation(async (_paperId, _attemptId, body) => {
    graded.push(grade(body.questionId));
    return paper();
  });
  const profile = reviewProfile(local, '批改', 'm');
  const initialPaper = paper();
  const render = (accountRevision: string) => {
    const data: transport.Settings = {
      ...profile, activeProviderId: 'default', routes: { assessment: profile.id }, providers: [{ ...profile, accountRevision }],
      hasExaKey: false, mcpServers: [], allowSearch: false,
    };
    return <WorkbookSurface paperId="paper" initialPaper={initialPaper} modelSettings={{ data, reload: vi.fn(), error: false }} />;
  };
  const view = await mountComponent(render('account-1'));
  const button = (label: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent === label);
  return { view, button, assess, render, [Symbol.asyncDispose]: view.unmount };
}

it.each([true, false])('整卷只批改有作答的待批主观题，本机零费 %s', async local => {
  await using workbook = await review(local);
  const { view, button, assess } = workbook;
  await clickElement(button('批改整卷（2 道待批）')!);
  if (!local) {
    expect(assess).not.toHaveBeenCalled();
    expect(view.container.textContent).toContain('可能产生费用');
    await clickElement(button('确认批改')!);
  }
  expect(assess.mock.calls.map(([, , body]) => body.questionId)).toEqual(['one', 'two']);
  for (const [, , body] of assess.mock.calls) {
    expect(body).toMatchObject({ localOnly: local, accountRevision: 'account-1', consent: 'send-question-answer-rubric' });
  }
  expect(button('确认批改')).toBeUndefined();
  expect(view.container.textContent).not.toContain('批改整卷');
});

it.each([false, true])('付费逐题确认后继续批改，账户变更时重新确认 %s', async changed => {
  await using workbook = await review(false);
  const { view, button, assess, render } = workbook;
  await clickElement(button('批改')!);
  expect(assess).not.toHaveBeenCalled();
  await clickElement(button('确认批改')!);
  expect(assess).toHaveBeenCalledTimes(1);
  if (changed) await view.rerender(render('account-2'));
  await clickElement(button('批改整卷（1 道待批）')!);
  expect(assess).toHaveBeenCalledTimes(changed ? 1 : 2);
  expect(Boolean(button('确认批改'))).toBe(changed);
});

it.each(['local', 'workspace', 'paid'] as const)('MAN-276 交卷只提交一次整卷批改选择（%s）', async mode => {
  localStorage.clear();
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
  vi.spyOn(frozen, 'freezeSubmission').mockImplementation(async (_paper, _id, _current, build) => build());
  vi.spyOn(frozen, 'forgetSubmission').mockResolvedValue(undefined);
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockResolvedValue([]);
  mockReviewActions();
  const firstDisplay = Promise.withResolvers<{ recorded: boolean }>();
  const displays = new Map<string, AbortSignal | undefined>();
  vi.spyOn(transport, 'api').mockImplementation((async (path, init) => {
    if (!path.endsWith('/presentation')) return {};
    const { phase, items, permit } = init?.body as { phase: string; items: [string]; permit?: string };
    if (phase === 'permit') return { permit: items[0] };
    if (phase === 'displayed' && permit === items[0]) displays.set(permit, init?.signal);
    return items[0] === 'one' ? firstDisplay.promise : { recorded: true };
  }) as typeof transport.api);
  const profile = { ...reviewProfile(mode === 'local', '阅卷', 'review-model'), accountRevision: 'account-1' };
  vi.spyOn(access, 'loadWorkspaceProviders').mockResolvedValue({ providers: [{ ...profile, authorized: mode === 'workspace' }] });
  const questions = ['one', 'two'].map(id => ({
    id, kind: 'bank' as const, prompt: '写出理由', selfCheck: false as const, requiresAssessmentConsent: true as const,
    sourceQuestionRef: { id: 'source-' + id, rev: 1 },
  }));
  const paper: WorkbookV2Detail = { id: 'man276', revision: 1, title: '练习', questions };
  const submit = vi.spyOn(api, 'submitAttempt').mockImplementation(async (_, body) => ({
    ...paper, attempts: [{
      id: 'attempt', requestId: body.requestId, submittedAt: '2026-12-13T04:00:00Z', paperRev: 1, questions,
      formalAssessment: { state: 'queued' },
    }],
  }));
  const assess = vi.spyOn(api, 'assessRubric');
  const data: transport.Settings = {
    ...profile, activeProviderId: profile.id, providers: [profile], hasExaKey: false, mcpServers: [], allowSearch: false,
  };
  await using view = scoped(await mountComponent(<WorkbookSurface paperId={paper.id} initialPaper={paper}
    modelSettings={{ data, reload: vi.fn(), error: false }} />));
  const button = (label: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent === label);
  const fill = () => setInputValue(view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label=解答]')!, '学科依据');
  await fill();
  await clickElement(button('下一题 ›')!);
  await fill();
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
  await clickElement(button('‹ 上一题')!);
  await clickElement(button('下一题 ›')!);
  await clickElement(button('交卷')!);
  expect(submit).not.toHaveBeenCalled();
  expect(view.container.textContent?.includes('可能产生费用')).toBe(mode === 'paid');
  await clickElement(button(mode === 'paid' ? '交卷并批改' : '确认交卷')!);
  expect([...displays.keys()]).toEqual(['one', 'two']);
  expect(displays.get('one')?.aborted).toBe(false);
  expect(submit).not.toHaveBeenCalled();
  await act(async () => firstDisplay.resolve({ recorded: true }));
  expect(submit).not.toHaveBeenCalled();
  await act(async () => { while (frames.length) frames.shift()!(16); });
  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[1].assessmentConsent).toEqual(['one', 'two']);
  expect(submit.mock.calls[0]?.[1].assessmentDestination).toEqual(mode === 'paid' ? {
    providerId: profile.id, baseUrl: profile.baseUrl, model: profile.model, protocol: profile.protocol, accountRevision: 'account-1',
  } : undefined);
  expect(assess).not.toHaveBeenCalled();
  expect(button('确认批改')).toBeUndefined();
});

it('旧式 rubric 耐久批改排队时展示刷新按钮并自动轮询拉回批改结果', async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
    mockGrantedReview();
    const questions = [{ id: 'q1', kind: 'rubric' as const, prompt: '简述动量守恒', selfCheck: false, rubricVersion: 'v1' }];
    questions.push({ ...questions[0]!, id: 'q2' });
    const pacing = vi.spyOn(api, 'loadExamPacingMirror').mockResolvedValue({
      status: 'unknown', positiveStrategyExamples: [], bottleneckItems: [], crossAttemptTradeoffs: [],
    });
    const initial: WorkbookV2Detail = {
      id: 'legacy-paper', revision: 1, title: '旧式主观卷', questions,
      attempts: [{
        id: 'att-1', rev: 1, paperRev: 1, questions, requestId: 'req-1', submittedAt: '2026-12-13T04:00:00Z',
        feedback: [
          { questionId: 'q1', result: 'pending', answer: '合外力为零' },
          { questionId: 'q2', result: 'unanswered', answer: null },
        ],
        assessments: [], legacyAssessmentQueued: true,
      }],
    };
    const { legacyAssessmentQueued: _, ...baseAttempt } = initial.attempts![0]!;
    const settled: WorkbookV2Detail = {
      ...initial,
      attempts: [{
        ...baseAttempt,
        assessments: [{ id: 'g1', questionId: 'q1', verdict: 'correct', feedback: '合外力为零，理由完整。', evidence: ['合外力为零'] }],
      }],
    };
    const load = vi.spyOn(api, 'loadPaper').mockResolvedValue(settled);
    await using view = scoped(await mountComponent(<WorkbookSurface paperId={initial.id} initialPaper={initial} />));
    const button = (label: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent === label);
    expect(button('刷新批改进度')).toBeDefined();
    expect(pacing).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(pacing).toHaveBeenCalledWith(initial.id, expect.any(AbortSignal));
    expect(view.container.querySelector('.wbv2-pacing-mirror')).toBeNull();
    expect(load).toHaveBeenCalledWith('legacy-paper', expect.any(AbortSignal));
    expect(view.container.textContent).toContain('合外力为零，理由完整。');
    expect(button('刷新批改进度')).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it('MAN-403 原题回看按作答与题位展开收起订正反思，空白无空框且不串位不代填口诀', async () => {
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
  mockGrantedReview();
  vi.spyOn(api, 'loadExamPacingMirror').mockResolvedValue({
    status: 'ready', positiveStrategyExamples: [], bottleneckItems: [],
    crossAttemptTradeoffs: [{
      attemptId: 'att-new', attemptRev: 2, previousAttemptId: 'earlier',
      previousSubmittedAt: '2026-12-10T10:00:00Z', slowerAttemptId: 'earlier', fasterAttemptId: 'att-new',
      summaryLabel: 'Δ60',
    }],
  });
  const markSpy = vi.spyOn(api, 'markCorrected');
  const saveTakeawaySpy = vi.spyOn(api, 'saveTakeaway');
  const diagramOverlay: WorkbookV2Detail['questions'][number]['diagramOverlay'] = {
    slotId: 'answer', lines: [[0, 0, 1, 0], [1, 0, 1, 1]],
    labels: [{ x: 0.5, y: 0, text: '3' }, { x: 1, y: 0.5, text: '5' }],
  };
  const drawn = { id: 'third+&', kind: 'numeric' as const, prompt: '求两段之和', unit: null, diagramOverlay };
  const qsV2 = [
    { id: 'q1', kind: 'exact' as const, prompt: '刹车距离题', selfCheck: false },
    { id: 'q2', kind: 'exact' as const, prompt: '空白反思题', selfCheck: false },
  ];
  const qsV1 = [{ id: 'q1', kind: 'exact' as const, prompt: '旧版刹车题', selfCheck: false }, qsV2[1]!, drawn];
  const paper: WorkbookV2Detail = {
    id: 'paper-403', revision: 2, title: '刹车原卷', questions: qsV2,
    attempts: [
      {
        id: 'att-new', rev: 2, paperRev: 2, questions: qsV2, requestId: 'r2', submittedAt: '2026-12-14T10:00:00Z',
        feedback: [
          { questionId: 'q1', result: 'incorrect', answer: '3' },
          { questionId: 'q2', result: 'incorrect', answer: '4' },
        ],
        correctionItemIds: ['q1', 'q2'], correctedItemIds: ['q1', 'q2'],
        corrections: {
          q1: { id: 'c-new-1', note: '新卷 q1 反思：漏看初速度方向', correctedAt: '2026-12-14T10:05:00Z' },
          q2: { id: 'c-new-2', note: '   ', correctedAt: '2026-12-14T10:06:00Z' },
        },
      },
      {
        id: 'att-old', rev: 1, paperRev: 1, questions: qsV1, requestId: 'r1', submittedAt: '2026-12-13T10:00:00Z',
        feedback: [{ questionId: 'q1', result: 'incorrect', answer: '1' }],
        correctionItemIds: ['q1'], correctedItemIds: ['q1'],
        corrections: {
          q1: { id: 'c-old-1', note: '旧卷 q1 反思：单位未换算', correctedAt: '2026-12-13T10:05:00Z' },
        },
      },
    ],
  };
  await using view = scoped(await mountComponent(<WorkbookSurface paperId={paper.id} initialPaper={paper} />));
  const toggle = () => view.container.querySelector<HTMLButtonElement>('.wbv2-correction-toggle');
  const body = () => view.container.querySelector('.wbv2-correction-reflection-body')?.textContent;
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(body()).toBeUndefined();
  await clickElement(toggle()!);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
  expect(body()).toBe('新卷 q1 反思：漏看初速度方向');
  expect(markSpy).not.toHaveBeenCalled();
  expect(saveTakeawaySpy).not.toHaveBeenCalled();
  const openTakeaway = [...view.container.querySelectorAll('button')].find(b => b.closest('.wbv2-takeaway'));
  expect(openTakeaway).toBeDefined();
  await clickElement(openTakeaway!);
  expect(view.container.querySelector<HTMLTextAreaElement>('.wbv2-takeaway textarea')?.value).toBe('');
  await clickElement(toggle()!);
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  expect(body()).toBeUndefined();
  const q2Nav = [...view.container.querySelectorAll('.wbv2-nav button')][1]!;
  await clickElement(q2Nav);
  expect(toggle()).toBeNull();
  expect(view.container.querySelector('.wbv2-correction-reflection')).toBeNull();
  const oldAttemptBtn = [...view.container.querySelectorAll('.wbv2-history button')][1]!;
  expect(view.container.querySelector('.wbv2-pacing-mirror')?.textContent).toContain('Δ60');
  await clickElement(oldAttemptBtn);
  expect(view.container.querySelector('.wbv2-pacing-mirror')).toBeNull();
  expect(toggle()?.getAttribute('aria-expanded')).toBe('false');
  await clickElement(toggle()!);
  expect(body()).toBe('旧卷 q1 反思：单位未换算');
  expect(body()).not.toContain('漏看初速度方向');
  const navigate = async (attempt: string) => {
    history.replaceState(null, '', '/papers/p?' + new URLSearchParams({ attempt, item: drawn.id }));
    await view.rerender(<WorkbookSurface key={attempt} paperId={paper.id} initialPaper={paper} />);
    return view.container.querySelector('figure[data-slot-id=answer]');
  };
  const figure = await navigate('att-old');
  expect(figure?.querySelectorAll('line')).toHaveLength(2);
  expect(figure?.querySelector('figcaption')?.textContent).toContain('3、5');
  expect(await navigate('gone')).toBeNull();
  expect(view.container.textContent).not.toContain(qsV2[0]!.prompt);
  history.replaceState(null, '', '/');
  const heldPaper: WorkbookV2Detail = {
    ...paper, attempts: paper.attempts!.map(({ corrections: _c, correctedItemIds: _ids, ...rest }) => rest),
  };
  await view.rerender(<WorkbookSurface key="held" paperId={paper.id} initialPaper={heldPaper} />);
  expect(toggle()).toBeNull();
  expect(view.container.querySelector('.wbv2-correction-reflection')).toBeNull();

  localStorage.removeItem(deletion.latestKey);
  history.replaceState(history.state, '', '/');
  try {
    let gen = 0;
    for (const status of [403, 404, 410]) {
      const loadSpy = vi.spyOn(api, 'loadPaper')
        .mockResolvedValueOnce(paper)
        .mockRejectedValueOnce(new api.ApiError(status, '不可读取'));
      await using live = scoped(await mountComponent(<WorkbookSurface key={`c3-${status}`} paperId={paper.id} />));
      await vi.waitFor(() => expect(live.container.querySelector('.wbv2-correction-toggle')).toBeTruthy());
      await clickElement(live.container.querySelector<HTMLButtonElement>('.wbv2-correction-toggle')!);
      expect(live.container.textContent).toContain('新卷 q1 反思：漏看初速度方向');
      localStorage.setItem(deletion.latestKey, String(++gen));
      await act(async () => { window.dispatchEvent(new Event(deletion.latestKey)); });
      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(2);
        expect(live.container.textContent).not.toContain('新卷 q1 反思：漏看初速度方向');
        expect(live.container.querySelector('.wbv2-correction-reflection')).toBeNull();
        expect(live.container.textContent).toContain('暂时无法打开试卷');
      });
      loadSpy.mockRestore();
    }
  } finally {
    localStorage.removeItem(deletion.latestKey);
    history.replaceState(history.state, '', '/');
  }
});
