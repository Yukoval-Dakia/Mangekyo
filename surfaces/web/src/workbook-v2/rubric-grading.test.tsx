// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import * as deletion from '../deletion-watermark.ts';
import { useWorkbookPresentation } from '../workbook-presentation.tsx';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import { verdictMeta } from './RubricAssessmentCard.tsx';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import * as api from './api.ts';
import type { WorkbookV2Assessment, WorkbookV2Attempt, WorkbookV2Detail } from './types.ts';

afterEach(() => vi.restoreAllMocks());

const grade = (questionId: string): WorkbookV2Assessment => ({
  id: 'grade-' + questionId, questionId, verdict: 'partial', score: { earned: 5, maximum: 10 },
  feedback: '还缺一步推导', evidence: [],
});

async function start(count: number, submitted = true, photo = false) {
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockResolvedValue([]);
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadFaultPatterns').mockResolvedValue({ patterns: [], quietMode: true });
  const held = Promise.withResolvers<{ permit: string }>();
  const solution = Promise.withResolvers<{ permit: string }>();
  const grants: string[] = [];
  const requests = vi.spyOn(transport, 'api').mockImplementation((async (path, init) => {
    if (!path.endsWith('/presentation')) return {};
    const body = init?.body as { phase: string; kind: string; items: string[]; attemptRef?: unknown };
    if (body.phase !== 'permit') return { recorded: true };
    if (body.kind === 'solution') return solution.promise;
    if (!submitted || body.attemptRef) {
      grants.push(body.items[0]!);
      if (!submitted || body.items[0] === 'q2') return held.promise;
    }
    return { permit: 'granted' };
  }) as typeof transport.api);
  const questions = Array.from({ length: count }, (_, i) => ({
    id: 'q' + (i + 1), kind: 'rubric' as const, prompt: '冻结题干 ' + (i + 1), rubricVersion: '1',
  }));
  const paper = (...assessments: WorkbookV2Assessment[]): WorkbookV2Detail => ({
    id: 'paper', revision: 3, title: '物理', questions: submitted ? [] : questions,
    attempts: submitted ? [{
      id: 'attempt', rev: 1, paperRev: 2, requestId: 'original', submittedAt: '2026-01-02T00:00:00Z',
      questions, feedback: questions.map(q => ({
        questionId: q.id, result: 'pending', answer: photo ? null : '我的作答 ' + q.id,
        ...(q.id === 'q2' && { expected: '受控答案', explanation: '受控解析' }),
      })),
      ...(photo && { correctionItemIds: ['q1'], questionAttachments: {
        q1: [{ originalId: 'photo', rev: 1, url: '/api/materials/photo/original', available: true }],
      } }),
      assessments,
    }] : [],
  });
  const profile = {
    id: 'local', label: '批改', baseUrl: 'http://127.0.0.1:3425/v1', model: 'm', protocol: 'openai' as const,
    reasoningEffort: 'low', hasKey: false, localZeroCost: true,
  };
  const data = {
    ...profile, activeProviderId: profile.id, routes: { assessment: profile.id }, providers: [profile],
    hasExaKey: false, mcpServers: [], allowSearch: false,
  };
  const view = await mountComponent(
    <WorkbookSurface paperId="paper" initialPaper={paper()} modelSettings={{ data, reload: vi.fn(), error: false }} />,
  );
  const button = (text: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent === text);
  const nav = (n: number) => view.container.querySelectorAll<HTMLButtonElement>('.wbv2-num')[n - 1]!;
  return { ...view, button, nav, paper, held, solution, grants, requests, [Symbol.asyncDispose]: view.unmount };
}

it('MAN-404 纯照片正式评分后可填写反思并刷新为已订正', async () => {
  await using view = await start(1, true, true);
  const refreshed = view.paper();
  vi.spyOn(api, 'loadPaper').mockResolvedValue({ ...refreshed, attempts: [{ ...refreshed.attempts![0]!, correctedItemIds: ['q1'] }] });
  const mark = vi.spyOn(api, 'markCorrected').mockResolvedValue({ id: 'saved' });
  await setInputValue(view.container.querySelector<HTMLTextAreaElement>('.wbv2-correction-note textarea')!, '漏写单位');
  await clickElement(view.container.querySelector<HTMLButtonElement>('.wbv2-correction-note button')!);
  expect(mark).toHaveBeenCalledWith('paper', 'attempt', expect.objectContaining({ attemptRev: 1, itemId: 'q1', note: '漏写单位' }));
  expect(view.container.querySelector('.wbv2-corrected-badge')).toBeTruthy();
  expect(view.container.querySelector('.wbv2-correction-note')).toBeNull();
});

it('MAN-279 批改中立即切至冻结题面，出分不重取许可，答案解析单独授权', async () => {
  await using view = await start(2);
  const { button, nav, paper, held, solution, grants, requests } = view;
  const first = Promise.withResolvers<WorkbookV2Detail>();
  const second = Promise.withResolvers<WorkbookV2Detail>();
  const assess = vi.spyOn(api, 'assessRubric').mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const progress = () => view.container.querySelector('.wbv2-review-digest')?.textContent;
  const checkFrozen = () => {
    const text = view.container.textContent;
    expect(text).toContain('冻结题干 2');
    expect(text).toContain('我的作答 q2');
    expect(text).not.toContain('正在加载历史题面');
    expect(text).not.toContain('受控答案');
    expect(text).not.toContain('受控解析');
  };
  await clickElement(button('批改整卷（2 道待批）')!);
  expect(assess).toHaveBeenCalledTimes(2);
  expect(progress()).toContain('已批 0 / 2 题');
  await clickElement(nav(2));
  checkFrozen();
  const card = view.container.querySelector('.wbv2-card');
  const permit = requests.mock.calls.find(([, init]) => {
    const body = init?.body as { items?: string[]; phase?: string } | undefined;
    return body?.items?.[0] === 'q2' && body.phase === 'permit';
  });
  await act(async () => first.resolve(paper(grade('q1'))));
  expect(permit?.[1]?.signal?.aborted).toBe(false);
  expect(view.container.querySelector('.wbv2-card')).toBe(card);
  checkFrozen();
  expect(progress()).toContain('已批 1 / 2 题');
  expect(button('正在批改（已批 1 / 2 题）…')?.disabled).toBe(true);
  expect(nav(1).getAttribute('aria-label')).toContain('部分正确，得分 5 / 10');
  expect(nav(1).textContent).toContain('5/10');
  await act(async () => held.resolve({ permit: 'q2-approved' }));
  checkFrozen();
  expect(view.container.textContent).toContain('正在准备参考答案与解析');
  await act(async () => solution.resolve({ permit: 'solution-approved' }));
  expect(view.container.textContent).toContain('受控答案');
  await clickElement(nav(1));
  expect(view.container.textContent).toContain('得分 5 / 10');
  await clickElement(nav(2));
  expect(grants).toEqual(['q1', 'q2']);
  // The later response predates Q1's score and must not overwrite it.
  await act(async () => second.resolve(paper(grade('q2'))));
  expect(view.container.textContent).not.toContain('正在批改');
  expect(view.container.textContent).toContain('得分 5 / 10');
  expect(nav(1).textContent).toContain('5/10');
  expect(nav(2).textContent).toContain('5/10');
});

it('MAN-336 按题保留批改、批注和普通失败原因，并与重试按钮分隔', async () => {
  await using view = await start(3);
  vi.spyOn(api, 'assessRubric')
    .mockRejectedValueOnce(new transport.ApiError(502, '批改未完成，原作答已保留。'))
    .mockRejectedValueOnce(new transport.ApiError(502, '批注未完成，原作答和此前批注已保留。'))
    .mockRejectedValueOnce(new transport.ApiError(503, '服务暂时不可用。'));
  await clickElement(view.button('批改整卷（3 道待批）')!);
  const alerts = [...view.container.querySelectorAll('.wbv2-error[role="alert"]')];
  expect(alerts.map(alert => alert.textContent)).toEqual([
    '第 1 题批改未完成，原作答已保留。 重试第 1 题',
    '第 2 题批注未完成，原作答和此前批注已保留。 重试第 2 题',
    '第 3 题批改未完成。服务暂时不可用。 重试第 3 题',
  ]);
});

it('MAN-279 六题并发有界，超时不阻塞后续题，单独重试保留其他五题成绩', async () => {
  await using view = await start(6);
  const { button, nav, paper } = view;
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<WorkbookV2Detail>>>();
  let concurrent = 0;
  let peak = 0;
  const assess = vi.spyOn(api, 'assessRubric').mockImplementation(async (_paperId, _attemptId, { questionId }) => {
    const task = Promise.withResolvers<WorkbookV2Detail>();
    pending.set(questionId, task);
    concurrent++;
    peak = Math.max(peak, concurrent);
    try { return await task.promise; } finally { concurrent--; }
  });
  const finish = (id: string) => act(async () => pending.get(id)!.resolve(paper(grade(id))));
  await clickElement(button('批改整卷（6 道待批）')!);
  expect(concurrent).toBeGreaterThan(1);
  await act(async () => pending.get('q2')!.reject(new Error('批改超时')));
  expect(view.container.textContent).toContain('第 2 题批改未完成');
  for (const id of ['q3', 'q4', 'q5', 'q6', 'q1']) await finish(id);
  expect(peak).toBeLessThanOrEqual(3);
  expect(concurrent).toBe(0);
  expect(assess).toHaveBeenCalledTimes(6);
  for (const n of [1, 3, 4, 5, 6]) expect(nav(n).textContent).toContain('5/10');
  expect(nav(2).textContent).not.toContain('5/10');
  expect(view.container.textContent).not.toContain('正在批改');
  await clickElement(button('重试第 2 题')!);
  expect(assess.mock.calls.map(call => call[2].questionId)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q2']);
  await finish('q2');
  expect(button('重试第 2 题')).toBeUndefined();
  for (let n = 1; n <= 6; n++) expect(nav(n).textContent).toContain('5/10');
});

it('MAN-279 未交卷时继续等待题面许可', async () => {
  await using view = await start(2, false);
  expect(view.container.textContent).not.toContain('冻结题干 1');
  expect(view.container.textContent).toContain('正在准备题面');
  await act(async () => view.held.resolve({ permit: 'granted' }));
  expect(view.container.textContent).toContain('冻结题干 1');
});

it('MAN-279 授权拒绝后重试仍隐藏正文，许可不能跨作答修订和删除代次沿用', async () => {
  const retry = Promise.withResolvers<{ permit: string }>();
  const request = vi.spyOn(transport, 'api')
    .mockRejectedValueOnce(new transport.ApiError(403, '题面已不可读取。'))
    .mockReturnValueOnce(retry.promise)
    .mockResolvedValue({ permit: 'new', recorded: true });
  function Page({ rev, generation }: { rev: number; generation: string }) {
    const permission = useWorkbookPresentation('paper', 1, ['q1'], {
      kind: 'question', attempt: { id: 'attempt', rev }, generation,
    });
    return <button onClick={permission.retry}>{permission.frozenTextAllowed ? '冻结题干' : permission.error}</button>;
  }
  const view = await mountComponent(<Page rev={1} generation="0" />);
  try {
    expect(view.container.textContent).toContain('题面已不可读取');
    await clickElement(view.container.querySelector('button')!);
    expect(view.container.textContent).not.toContain('冻结题干');
    await act(async () => retry.resolve({ permit: 'restored' }));
    expect(view.container.textContent).toContain('冻结题干');
    await view.rerender(<Page rev={2} generation="0" />);
    await view.rerender(<Page rev={2} generation="1" />);
    const permits = request.mock.calls.filter(([, init]) => (init?.body as { phase: string }).phase === 'permit');
    expect(permits).toHaveLength(4);
  } finally { await view.unmount(); }
});

it('MAN-279 暂时无法签发题面许可时保留冻结文本，仍不挂载解析', async () => {
  await using view = await start(2);
  await clickElement(view.nav(2));
  await act(async () => view.held.reject(new transport.ApiError(503, '题面许可暂不可用。')));
  expect(view.container.textContent).toContain('冻结题干 2');
  expect(view.container.textContent).toContain('我的作答 q2');
  expect(view.container.textContent).not.toContain('受控解析');
  expect(view.container.textContent).toContain('重试');
});

it('MAN-580 订正状态在题头、底部和导航中独立于原判且不跨考次继承', async () => {
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockResolvedValue([]);
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadFaultPatterns').mockResolvedValue({ patterns: [], quietMode: true });
  vi.spyOn(transport, 'api').mockResolvedValue({ permit: 'granted', recorded: true });
  const questions = [
    { id: 'q1', kind: 'rubric' as const, prompt: '题干 1', rubricVersion: '1' },
    { id: 'q2', kind: 'rubric' as const, prompt: '题干 2', rubricVersion: '1' },
    { id: 'q3', kind: 'rubric' as const, prompt: '题干 3', rubricVersion: '1' },
  ];
  const assessments: WorkbookV2Assessment[] = [
    {
      id: 'a1', questionId: 'q1', verdict: 'incorrect',
      score: { earned: 0, maximum: 10 }, feedback: '漏步骤', evidence: [],
    },
    {
      id: 'a2', questionId: 'q2', verdict: 'partial',
      score: { earned: 5, maximum: 10 }, feedback: '缺结论', evidence: [],
    },
  ];
  const makeAttempt = (id: string, submittedAt: string, corrected: string[] = []): WorkbookV2Attempt => ({
    id, rev: 1, paperRev: 1, requestId: id, submittedAt, questions,
    feedback: questions.map(q => ({ questionId: q.id, result: 'pending', answer: '答 ' + q.id })),
    assessments, correctionItemIds: ['q1', 'q2'],
    ...(corrected.length ? { correctedItemIds: corrected } : {}),
  });
  const newest = makeAttempt('attempt-2', '2026-01-03T00:00:00Z');
  const older = makeAttempt('attempt-1', '2026-01-02T00:00:00Z');
  const initial: WorkbookV2Detail = { id: 'p', revision: 1, title: '复测', questions: [], attempts: [newest, older] };
  const view = await mountComponent(<WorkbookSurface paperId="p" initialPaper={initial} />);
  try {
    const head = () => view.container.querySelector('.wbv2-qhead')!;
    const nav = (n: number) => view.container.querySelectorAll<HTMLButtonElement>('.wbv2-num')[n - 1]!;
    expect(head().querySelector('[data-tone="danger"]')).toBeTruthy();
    expect(head().querySelector('[data-tone="amber"]')).toBeTruthy();
    expect(head().querySelector('.wbv2-corrected-badge')).toBeNull();
    expect(nav(1).getAttribute('aria-label')).not.toContain('待订正');
    expect(nav(1).getAttribute('aria-label')).not.toContain('已订正');

    const mark = vi.spyOn(api, 'markCorrected').mockRejectedValueOnce(new Error('网络错误'))
      .mockResolvedValueOnce({ id: 'saved' });
    vi.spyOn(api, 'loadPaper').mockResolvedValue({
      ...initial, attempts: [makeAttempt('attempt-2', newest.submittedAt, ['q1', 'q2']), older],
    });
    await clickElement(view.container.querySelector<HTMLButtonElement>('.wbv2-correction-note button')!);
    expect(head().querySelector('[data-tone="amber"]')).toBeTruthy();
    expect(head().querySelector('.wbv2-corrected-badge')).toBeNull();

    await clickElement(view.container.querySelector<HTMLButtonElement>('.wbv2-correction-note button')!);
    expect(mark).toHaveBeenCalledTimes(2);
    expect(head().querySelector('[data-tone="danger"]')).toBeTruthy();
    expect(head().querySelector('[data-tone="amber"]')).toBeNull();
    expect(head().querySelector('.wbv2-corrected-badge')).toBeTruthy();
    expect(head().textContent).not.toContain('待订正');
    expect(view.container.querySelector('.wbv2-rubric-meta')?.textContent).toContain('0 / 10');
    expect(view.container.querySelector('.wbv2-correction-row .wbv2-corrected-badge')).toBeTruthy();
    expect(nav(1).className).toContain('is-correct');
    expect(nav(1).getAttribute('aria-label')).toContain('已订正');
    expect(nav(1).getAttribute('aria-label')).toContain('0 / 10');
    expect(nav(1).getAttribute('aria-label')).not.toContain('待订正');
    expect(nav(1).getAttribute('aria-label')).not.toContain('正确');

    await clickElement(nav(2));
    expect(head().querySelector('[data-tone="info"]')).toBeTruthy();
    expect(head().querySelector('[data-tone="amber"]')).toBeNull();
    expect(head().querySelector('.wbv2-corrected-badge')).toBeTruthy();
    expect(nav(2).getAttribute('aria-label')).toContain('部分正确');
    expect(nav(2).getAttribute('aria-label')).toContain('已订正');
    expect(nav(2).getAttribute('aria-label')).toContain('5 / 10');
    expect(nav(2).getAttribute('aria-label')).not.toContain('待订正');

    await clickElement(nav(3));
    expect(head().querySelector('[data-tone="amber"]')).toBeNull();
    expect(head().querySelector('.wbv2-corrected-badge')).toBeNull();
    expect(nav(3).getAttribute('aria-label')).not.toContain('待订正');

    const olderBtn = [...view.container.querySelectorAll('.wbv2-history button')]
      .find(b => b.textContent?.includes('第 1 次')) as HTMLButtonElement;
    await clickElement(olderBtn);
    await clickElement(nav(1));
    expect(head().querySelector('[data-tone="amber"]')).toBeTruthy();
    expect(head().querySelector('.wbv2-corrected-badge')).toBeNull();
    expect(nav(1).getAttribute('aria-label')).not.toContain('已订正');
  } finally {
    await view.unmount();
  }
});

it('MAN-580 无资格、申诉改判及冻结题面均不误标待订正', async () => {
  expect(verdictMeta({ verdict: 'incorrect' })).toEqual({ label: '有偏差', tone: 'warn' });
  const base = {
    paperId: 'p', index: 0, total: 1, answer: '', submitted: true, disabled: true, onAnswer: () => {},
    question: { id: 'q1', kind: 'rubric' as const, prompt: '题干', rubricVersion: '1' },
    assessment: {
      id: 'a1', questionId: 'q1', verdict: 'incorrect' as const,
      score: { earned: 0, maximum: 10 }, feedback: '', evidence: [],
    },
  };
  const ineligible = await mountComponent(<FocusedQuestionCard {...base} />);
  try {
    expect(ineligible.container.querySelector('.wbv2-qhead [data-tone="amber"]')).toBeNull();
    expect(ineligible.container.querySelector('.wbv2-qhead [data-tone="danger"]')).toBeTruthy();
  } finally {
    await ineligible.unmount();
  }
  const appealed = await mountComponent(
    <FocusedQuestionCard {...base}
      correction={{ attemptRev: 1, recorded: false }} onCorrect={() => {}}
      reviewActions={{
        paperId: 'p', attemptId: 'a', itemId: 'q1', suggestPartial: false, onSelf: () => {}, onAppeal: () => {},
        appeal: {
          status: 'resolved', stale: false, history: [], reason: 'r', submittedAt: '2026-01-01',
          priorAssessmentSnapshot: {
            verdict: 'incorrect', feedback: '', attemptRef: { id: 'a', rev: 1 },
          },
          resolution: {
            outcome: 'overturned', verdict: 'correct', rationale: 'r', resolvedAt: '2026-01-02', model: 'm',
          },
        },
      }} />,
  );
  try {
    expect(appealed.container.querySelector('.wbv2-qhead [data-tone="sage"]')).toBeTruthy();
    expect(appealed.container.querySelector('.wbv2-qhead [data-tone="amber"]')).toBeNull();
    expect(appealed.container.querySelector('.wbv2-correction-row')).toBeNull();
  } finally {
    await appealed.unmount();
  }
  const frozen = await mountComponent(
    <FocusedQuestionCard {...base} frozenTextOnly correction={{ attemptRev: 1, recorded: true }} />,
  );
  try {
    expect(frozen.container.querySelector('.wbv2-qhead [data-tone="danger"]')?.textContent).toContain('0 / 10');
    expect(frozen.container.querySelector('.wbv2-qhead .wbv2-corrected-badge')).toBeTruthy();
    expect(frozen.container.querySelector('.wbv2-qhead')?.textContent).not.toContain('待订正');
  } finally {
    await frozen.unmount();
  }
});
