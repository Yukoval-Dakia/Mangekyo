// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import * as transport from '../api.ts';
import * as deletion from '../deletion-watermark.ts';
import * as frozen from '../workbook-submission.ts';
import * as queue from '../offline-queue.ts';
import { notifyQueueChanged } from '../offline/client-store.ts';
import { WorkbookSurface } from './WorkbookSurface.tsx';
import * as api from './api.ts';
import { buildAttemptTiming, draftStorageKey, readDraft, type SittingDraft } from './sitting-draft.ts';
import type { PreSubmitPitfall, WorkbookV2Detail } from './types.ts';

const PAPER_ID = 'man476-paper';
const BASE_TIME = Date.parse('2026-12-19T00:00:00.000Z');
const QUESTIONS = [
  { id: 'q1', kind: 'exact' as const, prompt: 'Q1', selfCheck: false as const },
  { id: 'q2', kind: 'exact' as const, prompt: 'Q2', selfCheck: false as const },
];
const PAPER: WorkbookV2Detail = { id: PAPER_ID, revision: 1, title: 'Timing', questions: QUESTIONS };

const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
};
const dispatch = (target: EventTarget, type: string) => act(async () => { target.dispatchEvent(new Event(type)); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const savedDraft = () => readDraft(localStorage.getItem(draftStorageKey(PAPER_ID)), PAPER);
const findButton = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll('button')].find(b => b.textContent === label);
const answerInput = (root: HTMLElement) => root.querySelector<HTMLInputElement>('input[type=text], textarea')!;

function mockBase() {
  vi.spyOn(deletion, 'synchronizeDeletion').mockResolvedValue('0');
  vi.spyOn(frozen, 'freezeSubmission').mockImplementation(async (_p, _id, _c, build) => build());
  vi.spyOn(frozen, 'forgetSubmission').mockResolvedValue(undefined);
  vi.spyOn(api, 'loadReviewActions').mockResolvedValue({ selfEvaluations: {}, appeals: {} });
  vi.spyOn(api, 'loadFaultPatterns').mockResolvedValue({ patterns: [], quietMode: true });
  vi.spyOn(transport, 'api').mockImplementation(async path =>
    path.endsWith('/presentation') ? { permit: 'granted', recorded: true }
      : path.includes('/exam-pacing')
        ? { status: 'insufficient', positiveStrategyExamples: [], bottleneckItems: [], crossAttemptTradeoffs: [] }
        : {});
}

const mockSubmit = (id: string) => vi.spyOn(api, 'submitAttempt').mockImplementation(async (_, body) => ({
  ...PAPER,
  attempts: [{
    id, requestId: body.requestId, submittedAt: new Date().toISOString(), paperRev: 1, questions: QUESTIONS,
  }],
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(BASE_TIME);
  localStorage.clear();
  setVisibility('visible');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  setVisibility('visible');
});

function redoPaper(wrongIds: string[]) {
  const questions = [...QUESTIONS, { ...QUESTIONS[0]!, id: 'q3', prompt: 'Q3' }];
  const original = {
    id: 'original', requestId: 'original-1', rev: 1, paperRev: 1, questions,
    submittedAt: new Date().toISOString(), correctCount: questions.length - wrongIds.length, total: questions.length,
    feedback: questions.map(q => ({ questionId: q.id, result: wrongIds.includes(q.id) ? 'incorrect' : 'correct' })),
  };
  return { ...PAPER, questions, attempts: [original] };
}

it('MAN-475 重做第二、三题时，上传阻塞跳转和底栏位置使用原题号', async ({ onTestFinished }) => {
  const url = location.href;
  onTestFinished(() => window.history.replaceState(null, '', url));
  mockBase();
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockResolvedValue([]);
  vi.spyOn(api, 'uploadAttachment').mockRejectedValue(new Error('offline'));
  const paper = redoPaper(['q2', 'q3']);
  const session = await mountComponent(<WorkbookSurface paperId={PAPER_ID} initialPaper={paper} />);
  onTestFinished(() => session.unmount());
  const root = session.container;
  const position = () => root.querySelector('.wbv2-dock-pos')?.textContent;
  await clickElement(findButton(root, '重做错题（2）')!);
  expect(position()).toBe('2 / 3');
  const file = new File(['answer'], 'work.png', { type: 'image/png' });
  const picker = root.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(picker, 'files', { value: [file] });
  await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })); });
  await clickElement(findButton(root, '下一题 ›')!);
  expect(position()).toBe('3 / 3');
  const label = root.querySelector('.wbv2-dock-pos')?.getAttribute('aria-label');
  expect(label?.match(/\d+/g)).toEqual(['3', '3']);
  const action = findButton(root, '前往第 2 题')!;
  expect(action).toBeDefined();
  await clickElement(action);
  expect(position()).toBe('2 / 3');
  expect(root.querySelector('[data-wbv2-question-id="q2"]')).not.toBeNull();
});

it('MAN-475 保留重做题号和范围，离线交卷刷新后回到同一次练习', async ({ onTestFinished }) => {
  const url = location.href;
  onTestFinished(() => window.history.replaceState(null, '', url));
  mockBase();
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockResolvedValue([
    { text: 'a', anchors: [{ itemId: 'q1', number: 1 }] },
    { text: 'b', anchors: [{ itemId: 'q2', number: 2 }, { itemId: 'q3', number: 3 }] },
  ]);
  const paper = redoPaper(['q2']);
  const original = paper.attempts[0]!;
  const render = (initialPaper: WorkbookV2Detail) =>
    mountComponent(<WorkbookSurface paperId={PAPER_ID} initialPaper={initialPaper} />);
  const submit = vi.spyOn(api, 'submitAttempt').mockRejectedValue(new TypeError('offline'));
  const enqueue = vi.spyOn(queue, 'enqueue').mockResolvedValue(undefined);
  const session = await render(paper);
  await clickElement(findButton(session.container, '重做错题（1）')!);
  await setInputValue(answerInput(session.container), 'answer');
  await advance(6000);
  await clickElement(findButton(session.container, '交卷')!);
  expect(session.container.querySelectorAll('.wbv2-pitfalls button')).toHaveLength(1);
  await clickElement(findButton(session.container, '确认交卷')!);
  const sent = enqueue.mock.calls[0]?.[0];
  if (sent?.kind !== 'paper' || !('submission' in sent)) throw new Error('Missing frozen submission');
  const body = sent.submission;
  expect(body).toEqual(submit.mock.calls[0]![1]);
  expect(body.answers).toEqual({ q2: 'answer' });
  expect(body.focusIds).toEqual(['q2']);
  expect(body.pacing?.items.map(item => [item.questionId, item.effectiveDurationMs])).toEqual([['q2', 6000]]);
  await session.unmount();
  vi.spyOn(frozen, 'readFrozenSubmission').mockResolvedValue(body);
  const restored = await render(paper);
  const redo = {
    ...original, ...body, id: 'second', correctCount: 1, total: 1,
    feedback: [{ questionId: 'q2', result: 'correct', answer: 'answer' }],
  };
  expect(frozen.confirmsPaperSubmission({ ...redo, focusIds: ['q1'] }, body)).toBe(false);
  expect(frozen.confirmsPaperSubmission(redo, body)).toBe(true);
  const receipt = { ...paper, attempts: [redo, original] };
  const replay = (receipt: WorkbookV2Detail) => act(async () => notifyQueueChanged({
    kind: 'replayed', commandKind: 'paper', paperId: PAPER_ID, requestId: body.requestId, receipt,
  }));
  await replay({ ...paper, attempts: [{ ...redo, focusIds: ['q3'] }] });
  expect(localStorage.getItem(draftStorageKey(PAPER_ID))).not.toBeNull();
  await replay(receipt);
  expect(localStorage.getItem(draftStorageKey(PAPER_ID))).toBeNull();
  const history = () => restored.container.querySelectorAll<HTMLButtonElement>('.wbv2-history button');
  expect(history()[0]?.textContent).toContain('1 / 1');
  await clickElement(history()[1]!);
  expect(restored.container.querySelector('.wbv2-digest-title')?.textContent).toContain('2 / 3');
  await clickElement(history()[0]!);
  await restored.unmount();
  const review = await render(receipt);
  expect(review.container.querySelector('.wbv2-digest-title')?.textContent).toContain('1 / 1');
  const card = review.container.querySelector('[data-wbv2-question-id="q2"]');
  expect(card?.getAttribute('aria-label')?.match(/\d+/g)).toEqual(['2', '3']);
  expect(review.container.querySelector('.wbv2-nav')).toBeNull();
  expect(submit).toHaveBeenCalledOnce();
  await review.unmount();
});

it('persists active duration across refresh, pauses during pre-submit, and resumes on return', async () => {
  mockBase();
  let resolvePitfalls!: (value: PreSubmitPitfall[]) => void;
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockImplementation(
    () => new Promise(resolve => { resolvePitfalls = resolve; }),
  );
  const submit = mockSubmit('att-1');

  const first = await mountComponent(<WorkbookSurface paperId={PAPER_ID} initialPaper={PAPER} />);
  await setInputValue(answerInput(first.container), 'ans-1');
  await advance(40_000);
  await dispatch(window, 'pagehide');
  await first.unmount();
  expect(savedDraft()?.timing?.q1?.ms).toBe(40_000);

  await advance(300_000);
  const second = await mountComponent(<WorkbookSurface paperId={PAPER_ID} initialPaper={PAPER} />);
  await advance(10_000);
  await clickElement(findButton(second.container, '交卷')!);

  await advance(4_000);
  await dispatch(window, 'focus');
  await dispatch(document, 'visibilitychange');
  await advance(4_000);
  await act(async () => { resolvePitfalls([]); });

  await advance(6_000);
  await dispatch(window, 'focus');
  await advance(6_000);
  expect(savedDraft()?.timing?.q1?.ms).toBe(50_000);

  await clickElement(findButton(second.container, '回去看')!);
  await advance(5_000);
  await clickElement(findButton(second.container, '交卷')!);
  await clickElement(findButton(second.container, '交已做部分')!);

  expect(submit).toHaveBeenCalledOnce();
  expect(submit.mock.calls[0]?.[1].effectiveDurationMs).toBe(55_000);
  const items = submit.mock.calls[0]?.[1].pacing?.items ?? [];
  expect(items.find(i => i.questionId === 'q1')?.effectiveDurationMs).toBe(50_000);
  expect(items.find(i => i.questionId === 'q2')?.effectiveDurationMs).toBe(5_000);
  await second.unmount();
});

it('submits frozen duration right at 50s without counting check or confirm wait', async () => {
  mockBase();
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockResolvedValue([]);
  const submit = mockSubmit('att-2');

  const first = await mountComponent(<WorkbookSurface paperId={PAPER_ID} initialPaper={PAPER} />);
  await setInputValue(answerInput(first.container), 'ans-2');
  await advance(40_000);
  await dispatch(window, 'pagehide');
  await first.unmount();
  await advance(300_000);

  const second = await mountComponent(<WorkbookSurface paperId={PAPER_ID} initialPaper={PAPER} />);
  await advance(10_000);
  await clickElement(findButton(second.container, '交卷')!);
  await advance(20_000);
  await clickElement(findButton(second.container, '交已做部分')!);

  expect(submit.mock.calls[0]?.[1].effectiveDurationMs).toBe(50_000);
  await second.unmount();
});

it('flushes pending draft on blur/hidden/pagehide and protects unrelated drafts', async () => {
  mockBase();
  vi.spyOn(api, 'loadPreSubmitPitfalls').mockResolvedValue([]);

  const browse = await mountComponent(<WorkbookSurface paperId={PAPER_ID} initialPaper={PAPER} />);
  await advance(5_000);
  await clickElement(findButton(browse.container, '下一题 ›')!);
  await dispatch(window, 'blur');
  setVisibility('hidden');
  await dispatch(document, 'visibilitychange');
  await dispatch(window, 'pagehide');
  await browse.unmount();
  expect(localStorage.getItem(draftStorageKey(PAPER_ID))).toBeNull();

  setVisibility('visible');
  const pending = await mountComponent(<WorkbookSurface paperId={PAPER_ID} initialPaper={PAPER} />);
  await advance(3_000);
  await setInputValue(answerInput(pending.container), 'draft-a');
  await advance(100);
  await dispatch(window, 'blur');
  setVisibility('hidden');
  await dispatch(document, 'visibilitychange');
  await dispatch(window, 'pagehide');
  expect(savedDraft()?.items.q1?.answer).toBe('draft-a');
  expect(savedDraft()?.timing?.q1?.ms).toBe(3_100);

  const otherTabRaw = JSON.stringify({
    requestId: 'other-tab-req-1', revision: 1, items: { q1: { answer: 'from-other', confidence: null } },
    focusIds: [], flaggedIds: [], currentId: 'q1', frozen: false, consentedIds: [],
  } satisfies SittingDraft);
  localStorage.setItem(draftStorageKey(PAPER_ID), otherTabRaw);
  await dispatch(window, 'pagehide');
  expect(localStorage.getItem(draftStorageKey(PAPER_ID))).toBe(otherTabRaw);

  localStorage.removeItem(draftStorageKey(PAPER_ID));
  await pending.unmount();
  expect(localStorage.getItem(draftStorageKey(PAPER_ID))).toBeNull();
});

it('omits timing when unobserved and keeps skip/return flags without fabricating 1ms', () => {
  const baseDraft: SittingDraft = {
    requestId: 'timing-req-0001', revision: 1, items: { q1: { answer: 'ok', confidence: null } },
    focusIds: [], flaggedIds: [], currentId: 'q1', frozen: false,
  };
  expect(buildAttemptTiming(PAPER, baseDraft, {})).toEqual({});
  expect(buildAttemptTiming(PAPER, baseDraft, { q1: { ms: 0 } })).toEqual({});
  expect(buildAttemptTiming({ ...PAPER, sealedPractice: true }, baseDraft, { q1: { ms: 0 } })).toEqual({});
  expect(buildAttemptTiming(PAPER, baseDraft, { q1: { ms: 0, skipped: true, returned: true } })).toEqual({
    effectiveDurationMs: 0,
    pacing: {
      version: 1,
      items: [
        { questionId: 'q1', skipped: true, returned: true, effectiveDurationMs: 0 },
        { questionId: 'q2', skipped: false, returned: false, effectiveDurationMs: 0 },
      ],
    },
  });
});
