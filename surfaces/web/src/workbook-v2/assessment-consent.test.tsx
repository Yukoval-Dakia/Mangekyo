// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import * as deletion from '../deletion-watermark.ts';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import * as api from './api.ts';
import type { WorkbookV2Assessment, WorkbookV2Detail } from './types.ts';

afterEach(() => vi.restoreAllMocks());

async function review(local: boolean) {
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('wm-1');
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadFaultPatterns').mockResolvedValue({ patterns: [], quietMode: true });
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
  const profile = {
    id: 'review', label: '批改', baseUrl: 'http://127.0.0.1:3425/v1', model: 'm', protocol: 'openai' as const,
    reasoningEffort: 'low', hasKey: !local, localZeroCost: local,
  };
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
  return { view, button, assess, render };
}

it.each([true, false])('整卷只批改有作答的待批主观题，本机零费 %s', async local => {
  const { view, button, assess } = await review(local);
  try {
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
  } finally { await view.unmount(); }
});

it.each([false, true])('付费逐题确认后继续批改，账户变更时重新确认 %s', async changed => {
  const { view, button, assess, render } = await review(false);
  try {
    await clickElement(button('批改')!);
    expect(assess).not.toHaveBeenCalled();
    await clickElement(button('确认批改')!);
    expect(assess).toHaveBeenCalledTimes(1);
    if (changed) await view.rerender(render('account-2'));
    await clickElement(button('批改整卷（1 道待批）')!);
    expect(assess).toHaveBeenCalledTimes(changed ? 1 : 2);
    expect(Boolean(button('确认批改'))).toBe(changed);
  } finally { await view.unmount(); }
});
