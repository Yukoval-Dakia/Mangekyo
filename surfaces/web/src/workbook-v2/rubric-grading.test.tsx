// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import * as deletion from '../deletion-watermark.ts';
import { useWorkbookPresentation } from '../workbook-presentation.tsx';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import * as api from './api.ts';
import type { WorkbookV2Assessment, WorkbookV2Detail } from './types.ts';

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
  return { view, button, nav, paper, held, solution, grants, requests };
}

it('MAN-404 纯照片正式评分后可填写反思并刷新为已订正', async () => {
  const { view, paper } = await start(1, true, true);
  try {
    const refreshed = paper();
    vi.spyOn(api, 'loadPaper').mockResolvedValue({ ...refreshed, attempts: [{ ...refreshed.attempts![0]!, correctedItemIds: ['q1'] }] });
    const mark = vi.spyOn(api, 'markCorrected').mockResolvedValue({ id: 'saved' });
    await setInputValue(view.container.querySelector<HTMLTextAreaElement>('.wbv2-correction-note textarea')!, '漏写单位');
    await clickElement(view.container.querySelector<HTMLButtonElement>('.wbv2-correction-note button')!);
    expect(mark).toHaveBeenCalledWith('paper', 'attempt', expect.objectContaining({ attemptRev: 1, itemId: 'q1', note: '漏写单位' }));
    expect(view.container.querySelector('.wbv2-corrected-badge')).toBeTruthy();
    expect(view.container.querySelector('.wbv2-correction-note')).toBeNull();
  } finally { await view.unmount(); }
});

it('MAN-279 批改中立即切至冻结题面，出分不重取许可，答案解析单独授权', async () => {
  const { view, button, nav, paper, held, solution, grants, requests } = await start(2);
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
  try {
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
  } finally { await view.unmount(); }
});

it('MAN-336 按题保留批改、批注和普通失败原因，并与重试按钮分隔', async () => {
  const { view, button } = await start(3);
  vi.spyOn(api, 'assessRubric')
    .mockRejectedValueOnce(new transport.ApiError(502, '批改未完成，原作答已保留。'))
    .mockRejectedValueOnce(new transport.ApiError(502, '批注未完成，原作答和此前批注已保留。'))
    .mockRejectedValueOnce(new transport.ApiError(503, '服务暂时不可用。'));
  try {
    await clickElement(button('批改整卷（3 道待批）')!);
    const alerts = [...view.container.querySelectorAll('.wbv2-error[role="alert"]')];
    expect(alerts.map(alert => alert.textContent)).toEqual([
      '第 1 题批改未完成，原作答已保留。 重试第 1 题',
      '第 2 题批注未完成，原作答和此前批注已保留。 重试第 2 题',
      '第 3 题批改未完成。服务暂时不可用。 重试第 3 题',
    ]);
  } finally { await view.unmount(); }
});

it('MAN-279 六题并发有界，超时不阻塞后续题，单独重试保留其他五题成绩', async () => {
  const { view, button, nav, paper } = await start(6);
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
  try {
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
  } finally { await view.unmount(); }
});

it('MAN-279 未交卷时继续等待题面许可', async () => {
  const { view, held } = await start(2, false);
  try {
    expect(view.container.textContent).not.toContain('冻结题干 1');
    expect(view.container.textContent).toContain('正在准备题面');
    await act(async () => held.resolve({ permit: 'granted' }));
    expect(view.container.textContent).toContain('冻结题干 1');
  } finally { await view.unmount(); }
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
  const { view, held, nav } = await start(2);
  try {
    await clickElement(nav(2));
    await act(async () => held.reject(new transport.ApiError(503, '题面许可暂不可用。')));
    expect(view.container.textContent).toContain('冻结题干 2');
    expect(view.container.textContent).toContain('我的作答 q2');
    expect(view.container.textContent).not.toContain('受控解析');
    expect(view.container.textContent).toContain('重试');
  } finally { await view.unmount(); }
});
