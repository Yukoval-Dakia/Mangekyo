// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import * as deletion from '../deletion-watermark.ts';
import * as frozen from '../workbook-submission.ts';
import * as api from './api.ts';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import type { WorkbookV2Detail } from './types.ts';

const paper: WorkbookV2Detail = {
  id: 'mechanics', revision: 3, title: '力学',
  questions: [{ id: 'q1', kind: 'exact', selfCheck: false, prompt: '合力方向？\nA. 向左\nB. 向右' }],
};
const pause = '交卷前停 2 秒：核对受力方向和参考系';
const graduated = '以前在综合题里容易拉偏的旧直觉，这次高负荷下你自己按住了。';

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockResolvedValue([]);
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadTakeawayReview').mockRejectedValue(new Error());
  vi.spyOn(frozen, 'freezeSubmission').mockImplementation(async (_paper, _id, _current, build) => build());
  vi.spyOn(frozen, 'forgetSubmission').mockResolvedValue(undefined);
  vi.spyOn(transport, 'api').mockImplementation(async path =>
    path.endsWith('/presentation') ? { permit: 'granted', recorded: true } : {});
});
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

it('MAN-157 窄屏草稿提示独占一行，题卡滚动区与含检查词的操作坞分开占位', () => {
  const css = readFileSync(import.meta.dirname + '/workbook-v2.css', 'utf8');
  const mobile = css.split('@media (max-width: 599px) {')[1]!;
  const note = mobile.match(/\.wbv2-desk-note\s*\{([^}]+)\}/)?.[1];
  expect(note).toContain('flex: 1 0 100%');
  expect(note).toContain('margin-inline-start: 0');
  const focused = mobile.split(':has(.page-stage > .wbv2 > .wbv2-bottom-dock)')[1]!;
  expect(focused).toContain('height: 100dvh');
  expect(focused).toMatch(/\.wbv2-content\s*\{[^}]*overflow-y: auto/);
  expect(focused).toMatch(/\.wbv2-bottom-dock\s*\{[^}]*position: static;[^}]*flex-shrink: 0/);
  const gap = css.match(/\.wbv2\s*\{[^}]*gap:\s*(\d+)px/)?.[1];
  expect(Number(gap)).toBeGreaterThanOrEqual(12);
});

it('MAN-247 选定后只有一行，不拦交卷，毕业只属于本次反馈，重做不再提示', async () => {
  const read = vi.spyOn(api, 'loadPreSubmitCue').mockResolvedValue({ itemId: 'q1', justGraduated: false, text: pause });
  const submit = vi.spyOn(api, 'submitAttempt').mockImplementation(async (_, body) => {
    read.mockResolvedValue(null);
    return {
      ...paper, inhibitionGraduation: { itemId: 'q1', attemptId: 'new', text: graduated },
      attempts: [{
        id: 'new', rev: 1, requestId: body.requestId, paperRev: 3, submittedAt: '2026-12-01T12:00:00Z',
        questions: paper.questions, answers: body.answers, feedback: [{ questionId: 'q1', result: 'correct', answer: 'A' }],
      }],
    };
  });
  const view = await mountComponent(<WorkbookSurface paperId={paper.id} initialPaper={paper} />);
  const { container } = view;
  const button = (label: string) => [...container.querySelectorAll('button')].find(b => b.textContent === label)!;
  const choose = () => clickElement(container.querySelector('[role=radio]')!);
  try {
    expect(container.textContent).not.toContain(pause);
    expect(read).not.toHaveBeenCalled();
    await choose();
    expect(read).toHaveBeenCalledWith(paper.id, 3, 'q1', expect.any(AbortSignal));
    const content = container.querySelector('.wbv2 > .wbv2-content')!;
    expect(content.querySelector('.wbv2-card .wbv2-desk-bar > .wbv2-desk-note')?.textContent).toContain('草稿仅存本机');
    const dock = content.nextElementSibling!;
    expect(dock.matches('.wbv2-bottom-dock')).toBe(true);
    expect(dock.querySelectorAll('.wbv2-inhibition')).toHaveLength(1);
    expect(dock.querySelector('.wbv2-inhibition')?.textContent).toBe(pause);
    expect(dock.textContent!.indexOf(pause)).toBeLessThan(dock.textContent!.lastIndexOf('交卷'));
    expect(dock.querySelector('input, dialog, [role=dialog]')).toBeNull();
    expect(button('交卷').disabled).toBe(false);
    await setInputValue(container.querySelector<HTMLInputElement>('input[aria-label=答案]')!, ' ');
    expect(container.textContent).not.toContain(pause);
    await choose();
    await clickElement(button('交卷'));
    expect(container.textContent).not.toContain(pause);
    await clickElement(button('确认交卷'));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.wbv2-graduation')?.textContent).toBe(graduated);
    await clickElement(button('整卷重做'));
    await choose();
    expect(container.textContent).not.toContain(pause);
    expect(container.textContent).not.toContain(graduated);
    expect(button('交卷').disabled).toBe(false);
  } finally { await view.unmount(); }
});

it.each([{ sealedPractice: true }, { examMode: true }])('MAN-247 整卷模式不请求检查词 %j', async flags => {
  const read = vi.spyOn(api, 'loadPreSubmitCue');
  const view = await mountComponent(<WorkbookSurface paperId={paper.id} initialPaper={{ ...paper, ...flags }} />);
  try {
    await clickElement(view.container.querySelector('[role=radio]')!);
    expect(read).not.toHaveBeenCalled();
    expect(view.container.querySelector('.wbv2-inhibition')).toBeNull();
  } finally { await view.unmount(); }
});
