// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import * as deletion from '../deletion-watermark.ts';
import * as frozen from '../workbook-submission.ts';
import * as api from './api.ts';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import type { WorkbookV2Detail } from './types.ts';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

it.each([false, true])('MAN-319 交卷授权默认为关，结果页可以单独开关（交卷勾选 %s）', async optIn => {
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockResolvedValue([]);
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadPreSubmitCue').mockResolvedValue(null);
  vi.spyOn(frozen, 'freezeSubmission').mockImplementation(async (_paper, _id, _current, build) => build());
  vi.spyOn(frozen, 'forgetSubmission').mockResolvedValue(undefined);
  const paper: WorkbookV2Detail = {
    id: 'combined', revision: 3, title: '综合测验',
    questions: [{ id: 'q1', kind: 'exact', selfCheck: false, prompt: '合力方向？\nA. 向左\nB. 向右' }],
  };
  const path = '/papers/combined/attempts/new/teaching';
  let requestId = '';
  const result = (rev: number, teaching: boolean): WorkbookV2Detail => ({
    ...paper, revision: rev + 2, attempts: [{
      id: 'new', rev, teaching, requestId, paperRev: 3, submittedAt: '2026-12-01T12:00:00Z', questions: paper.questions,
      feedback: [{ questionId: 'q1', result: 'correct', answer: 'A' }],
    }],
  });
  const network = vi.spyOn(transport, 'api').mockImplementation((async (url, init) => {
    if (url === path) {
      const body = init?.body as { enabled: boolean; attemptRev: number };
      return result(body.attemptRev + 1, body.enabled);
    }
    return url.endsWith('/presentation') ? { permit: 'granted', recorded: true } : {};
  }) as typeof transport.api);
  vi.spyOn(api, 'submitAttempt').mockImplementation(async (_, body) => {
    requestId = body.requestId;
    return result(1, false);
  });
  const view = await mountComponent(<WorkbookSurface paperId={paper.id} initialPaper={paper} />);
  const button = (label: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent === label)!;
  const choice = () => [...view.container.querySelectorAll('label')]
    .find(el => el.textContent?.includes('允许同伴与教研团读取这份练习与错题'))!.querySelector('input')!;
  const changes = () => network.mock.calls.filter(([url]) => url === path).map(([, init]) => init);
  try {
    await clickElement(view.container.querySelector('[role=radio]')!);
    await clickElement(button('交卷'));
    expect(choice().checked).toBe(false);
    if (optIn) await clickElement(choice());
    expect(changes()).toHaveLength(0);
    await clickElement(button('确认交卷'));
    expect(choice().checked).toBe(optIn);
    expect(changes()).toHaveLength(optIn ? 1 : 0);
    if (!optIn) await clickElement(choice());
    expect(choice().checked).toBe(true);
    await clickElement(choice());
    expect(choice().checked).toBe(false);
    expect(changes()).toEqual([
      { method: 'POST', body: { paperRev: 3, attemptRev: 1, enabled: true } },
      { method: 'POST', body: { paperRev: 4, attemptRev: 2, enabled: false } },
    ]);
  } finally { await view.unmount(); }
});
