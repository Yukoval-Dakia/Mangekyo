// @vitest-environment happy-dom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { ExamTaperCard } from '../today-v2/ExamTaperCard.tsx';
import { TodayReentryCard } from '../today-v2/TodayTasks.tsx';
import { TransitionPrimerStrip, type TransitionPrimerView } from '../textbook/TransitionPrimerStrip.tsx';
import { FocusedQuestionCard } from './FocusedQuestionCard.tsx';
import type { FocusedQuestion } from './types.ts';

const QUESTION: FocusedQuestion = { id: 'q-1', kind: 'exact', selfCheck: false, prompt: '求闭合回路中的感应电动势。' };
const CARD = { paperId: 'paper-1', paperRev: 1, index: 0, total: 1, question: QUESTION, answer: '', onAnswer: () => {} };
const BACKTRACE = {
  target: { conceptIds: ['concept-1'] }, independentSuccesses: [], excludedRevokedCount: 0,
  similarMistakes: [{
    evidence: { attemptId: 'attempt-old', questionId: 'paper-old', paperId: 'paper-old', itemId: 'q-old', helpExposure: 'none' },
    inference: { crossChapter: false, errorStage: 'modeling', mechanismSummary: '建模时漏掉系统边界' },
  }],
  transferBridge: {
    lines: ['两处题面不同，卡住的是同一母题骨架：建模时漏掉系统边界', '当年在「第二章 力与运动」也遇到这一步；只对照结构，不背题面。'],
    traceLabel: '看当年那步原迹',
    traceTarget: { attemptId: 'attempt-old', questionId: 'paper-old', paperId: 'paper-old', itemId: 'q-old' },
  },
};

function stubApi(body: unknown) {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET' });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  return calls;
}
const buttonOf = (root: Element, label: string) => Array.from(root.querySelectorAll('button')).find(b => b.textContent === label)!;

describe('MAN-110 transfer bridge, 60s transition primer & steady-state note', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('hides the bridge before submission and shows it after submit with a trace link into the existing drawer', async () => {
    const calls = stubApi(BACKTRACE);
    const before = await mountComponent(<FocusedQuestionCard {...CARD} submitted={false} />);
    await flushMicrotasks();
    expect(before.container.querySelector('.wbv2-bridge')).toBeNull();
    expect(before.container.textContent).not.toContain('看当年那步原迹');
    expect(calls).toEqual([
      { url: '/api/care/support', method: 'GET' },
      { url: '/api/strategic/alignment', method: 'GET' },
    ]);
    await before.unmount();

    const after = await mountComponent(
      <FocusedQuestionCard {...CARD} submitted feedback={{ questionId: 'q-1', result: 'incorrect' }}
        attemptId="attempt-1" attemptRev={1} submittedAnswer="BL = Blv" />,
    );
    await flushMicrotasks();
    await flushMicrotasks();
    const bridge = after.container.querySelector('.wbv2-bridge');
    expect(bridge?.textContent).toContain('同一母题骨架');
    expect(bridge?.textContent).toContain('看当年那步原迹');
    expect(calls.every(call => call.method === 'GET')).toBe(true);

    await clickElement(buttonOf(bridge!, '看当年那步原迹'));
    expect(document.body.textContent).toContain('历史练习对照');
    expect(document.body.querySelector('a[href="/papers/paper-old?attempt=attempt-old&item=q-old"]')?.textContent).toBe('查看原题');
    expect(calls.every(call => call.method === 'GET')).toBe(true);
    await after.unmount();
  });

  it('lets the learner skip or reveal the primer in place with zero mastery or quiz API calls', async () => {
    const primer: TransitionPrimerView = {
      conceptId: 'c-flux', title: '磁通量变化', skippable: true, writesMastery: false,
      promptLine: '60 秒先想一句：「磁通量变化」和「电磁感应定律」可以怎样接上？',
      anchorLine: '锚点：「磁通量变化」是进入「电磁感应定律」的一条先修连接。',
      threeLineEssence: ['要义：穿过闭合面的磁通量发生变化，是产生感应电动势的条件。', '连接：用一句话说出支撑关系。', '只补这一眼，不作答、不记对错。'],
    };
    const calls = stubApi({});
    const view = await mountComponent(<TransitionPrimerStrip primer={primer} />);
    expect(view.container.querySelector('input, textarea, [role="radio"], [role="radiogroup"]')).toBeNull();

    await clickElement(buttonOf(view.container, '先想了，看锚点'));
    expect(view.container.textContent).toContain(primer.anchorLine);
    await clickElement(buttonOf(view.container, '忘了，补一眼'));
    expect(view.container.querySelectorAll('li')).toHaveLength(3);
    expect(view.container.textContent).toContain('不作答、不记对错');
    await clickElement(buttonOf(view.container, '好了，开始这一章'));
    expect(view.container.textContent).toBe('');
    await view.unmount();

    const skipped = await mountComponent(<TransitionPrimerStrip primer={primer} />);
    await clickElement(buttonOf(skipped.container, '略过'));
    expect(skipped.container.textContent).toBe('');
    await skipped.unmount();
    expect(calls).toHaveLength(0);
  });

  it('renders calm three-line steady notes during shield and reentry with zero score gauge or countdown', () => {
    const note = {
      lines: [
        '稳拿盘：动量守恒；只安静回看已经稳定的内容。',
        '留神盘：楞次定律；轻轻留神，不临时加题。',
        '未摸底暂不瞎猜：未测内容；不估分，也不假装有把握。',
      ] as const,
    };
    const taperHtml = renderToStaticMarkup(createElement(ExamTaperCard, {
      data: { stage: 'quiet', date: '2026-12-11', title: '物理期末', stableTopics: [], pocketTopics: [], reviews: [], steadyStateNote: note },
    }));
    expect(taperHtml).toContain('稳拿盘：动量守恒');
    expect(taperHtml).toContain('留神盘：楞次定律');
    expect(taperHtml).toContain('未摸底暂不瞎猜：未测内容');
    expect(taperHtml).toContain('tv2-steady-note');

    const reentryHtml = renderToStaticMarkup(createElement(TodayReentryCard, {
      reentryPlan: {
        triggered: true, headline: '欢迎回来', reassuranceMessage: '按你的节奏。',
        buckets: { likelyStillSolid: [], likelyFaded: [] }, probeItems: [], suppressedOverdueCount: 1,
      },
      offline: false, locked: false, probeOptIn: false, issuingConceptId: '',
      onEnableProbe: () => {}, onIssueConcept: () => {}, steadyStateNote: note,
    }));
    expect(reentryHtml).toContain('稳拿盘：动量守恒');
    expect(reentryHtml).toContain('未摸底暂不瞎猜：未测内容');
    expect(taperHtml + reentryHtml).not.toMatch(/倒计时|预测分|排名|score-gauge|countdown/);
  });
});
