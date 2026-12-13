// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { resolveTodayAuthoringTarget, TodaySurface } from './TodaySurface.tsx';
import type { ActiveRoom, TodayCandidate, TodayPlanV2 } from './today-types.ts';

const CONCEPT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA0';
const PAPER_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA1';
const state = vi.hoisted(() => ({
  plan: null as unknown,
  activeRoom: null as unknown,
  author: vi.fn(),
  issue: vi.fn(),
}));

vi.mock('../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return { ...actual, authorIqdbQuestions: state.author, issueGraphQuickPaper: state.issue };
});
vi.mock('./today-plan', async importOriginal => {
  const actual = await importOriginal<typeof import('./today-plan.ts')>();
  return {
    ...actual,
    useTodayPlan: () => ({
      plan: state.plan, activeRoom: state.activeRoom, error: '', offline: false, cachedSavedAt: null, loading: false, reload: vi.fn(),
    }),
    useMemorizeOverview: () => undefined,
  };
});
vi.mock('./ExamTaperToday', () => ({ ExamTaperSection: () => null }));
vi.mock('./TodayCoPilotPanel', () => ({ TodayCoPilotPanel: () => null }));

function candidate(overrides: Partial<TodayCandidate> = {}): TodayCandidate {
  return {
    kind: 'review', id: 'activity:one', title: '今日候选', minutes: 10, topic: '今日候选主题',
    open: null, reason: '今日安排', ...overrides,
  };
}

function plan(
  overrides: Omit<Partial<TodayPlanV2>, 'reentryPlan'> & { reentryPlan?: TodayPlanV2['reentryPlan'] | undefined } = {},
): TodayPlanV2 {
  const base: TodayPlanV2 = {
    day: '2026-12-09', openedAt: '2026-12-09T00:00:00Z', overview: null,
    goal: { id: 'goal', rev: 1, text: '期末电磁学目标', status: 'active' },
    protectedItems: [], items: [], rules: [], alternatives: [], resting: false, paused: false,
    totalMinutes: 0, budgetMinutes: 0, budgetBasis: '', actions: [], manualItems: [], reentryPlan: null,
  };
  return Object.assign(base, overrides);
}

function conceptCandidate(): TodayCandidate {
  return candidate({
    id: `concept:${CONCEPT_ID}`,
    title: '楞次定律',
    topic: '楞次定律与电磁感应',
    open: { kind: 'activity', id: CONCEPT_ID, rev: 1 },
  });
}

describe('MAN-103 Today authoring target', () => {
  afterEach(async () => {
    state.author.mockReset();
    state.issue.mockReset();
    state.plan = null;
    state.activeRoom = null;
    window.history.replaceState(null, '', '/today');
  });

  it.each([
    [
      '刚才连着 3 题都是一两秒内答的、都没对——先停一下，比再刷两题管用。',
      '下次先在心里过一遍再答',
    ],
    ['后半段每题花的时间是前面的近两倍，错了 2 题——今天到这儿，剩下的明天更快。', undefined],
    ['今天已稳住 1 项（正交分解），大脑已到高效甜点边缘。', undefined],
  ])('renders the sign-off copy and optional hint as text: %s', async (line1, hintLine) => {
    const line2 = '剩余 1 项已静默泊入明晚，现在合上书就是最好的节奏。';
    state.plan = plan({
      signOffCard: { visible: true, line1, line2, ...(hintLine ? { hintLine } : {}) },
      actions: ['rest'],
    });
    const view = await mountComponent(<TodaySurface onNavigate={vi.fn()} />);
    const card = view.container.querySelector('[aria-label="今日安心收工"]');
    expect(card?.querySelector('strong')?.textContent).toBe(line1);
    expect(Array.from(card?.querySelectorAll('p') ?? [], p => p.textContent)).toEqual(hintLine ? [line2, hintLine] : [line2]);
    expect(Array.from(card?.querySelectorAll('button') ?? [], button => button.textContent))
      .toEqual(['今天就到这里', '再看一会儿']);
    await view.unmount();
  });

  it.each([true, false])('MAN-124 压缩母题只出一题，普通练习保留原题量（压缩 %s）', async compressed => {
    const compression = { motifConceptId: CONCEPT_ID, coveredPrereqCount: 3, badgeLabel: '省力清盘 · 1 题带过 3 个旧点' };
    const item = { ...conceptCandidate(), linkedQuestionCount: 8, ...(compressed ? { compression } : {}) };
    state.plan = plan({ items: [{ candidate: item, why: [], actions: [] }] });
    state.issue.mockResolvedValue({ kind: 'paper', paperId: PAPER_ID });
    const view = await mountComponent(<TodaySurface onNavigate={vi.fn()} />);
    const button = [...view.container.querySelectorAll('button')].find(element => element.textContent?.includes('开始练习'));
    await clickElement(button!);
    expect(state.issue).toHaveBeenCalledWith(CONCEPT_ID, { count: compressed ? 1 : 5, requestId: expect.any(String) });
    await view.unmount();
  });

  it('resolves reentry first, then ULID concept candidates, then topic-only fallbacks', () => {
    const reentry = plan({
      reentryPlan: {
        triggered: true, headline: '', reassuranceMessage: '', probeItems: [{ conceptId: CONCEPT_ID, title: '回归概念' }],
        buckets: { likelyStillSolid: [], likelyFaded: [] }, suppressedOverdueCount: 0,
      },
      protectedItems: [conceptCandidate()],
    });
    expect(resolveTodayAuthoringTarget(reentry, null)).toEqual({ conceptId: CONCEPT_ID, topic: '回归概念' });

    const withConcept = plan({ protectedItems: [conceptCandidate()] });
    expect(resolveTodayAuthoringTarget(withConcept, null)).toEqual({
      conceptId: CONCEPT_ID, topic: '楞次定律与电磁感应',
    });

    const room: ActiveRoom = { id: 'room', topic: '课堂：法拉第电磁感应' };
    const topicOnly = plan({
      preClassHook: { durationSec: 90, topic: '预习主题', headline: '', bullets: [] },
      overview: { retained: [], faded: ['遗忘主题'], unknown: ['未测主题'] },
    });
    expect(resolveTodayAuthoringTarget(topicOnly, room)).toEqual({ topic: '课堂：法拉第电磁感应' });
    expect(resolveTodayAuthoringTarget(topicOnly, null)).toEqual({ topic: '预习主题' });
    expect(resolveTodayAuthoringTarget(plan(), null)).toEqual({ topic: '期末电磁学目标' });
  });

  it('clicking 生成一份练习 without reentry sends the real concept anchor and opens the issued paper', async () => {
    state.plan = plan({ alternatives: [conceptCandidate()], reentryPlan: undefined });
    state.author.mockResolvedValue({ questions: [], paperId: PAPER_ID, paperHref: `/papers/${PAPER_ID}` });
    const onNavigate = vi.fn();
    const view = await mountComponent(<TodaySurface onNavigate={onNavigate} />);
    const button = Array.from(view.container.querySelectorAll('button')).find(item => item.textContent?.includes('生成一份练习'));
    expect(button).toBeDefined();
    await clickElement(button!);

    expect(state.author).toHaveBeenCalledTimes(1);
    expect(state.author.mock.calls[0]?.[0]).toMatchObject({
      requestId: expect.any(String), mode: 'concept_gap', conceptId: CONCEPT_ID,
      topic: '楞次定律与电磁感应', count: 2, issuePaper: true,
    });
    expect(onNavigate).toHaveBeenCalledWith(`/papers/${PAPER_ID}?from=%2Ftoday`);
    await view.unmount();
  });

  it('shows a gap-anchored first cut card and deep-links into the real source slice', async () => {
    const materialId = '01ARZ3NDEKTSV4RRFFQ69G5FZZ';
    const href = `/materials/saved/${materialId}?cut=m1%3Ap14%3Aready&cutQuote=%E8%99%9A%E4%BD%8D%E7%A7%BB#:~:text=%E8%99%9A%E4%BD%8D%E7%A7%BB`;
    state.plan = plan({
      items: [{
        candidate: candidate({
          id: 'material:m1@1', title: '《分析力学第 2 章》只先看第 14–15 页（虚位移边界）· 约 9 分钟',
          minutes: 9, topic: '分析力学', open: { kind: 'material', id: materialId, rev: 1 },
          reason: '正好补你「虚位移边界」的薄弱缺口，也接上上次「拉格朗日约束漏符号」的错因。',
          firstCut: { href },
        }),
        why: [], actions: [],
      }],
      reentryPlan: undefined,
    });
    const onNavigate = vi.fn();
    const view = await mountComponent(<TodaySurface onNavigate={onNavigate} />);
    expect(view.container.textContent).toContain('正好补你「虚位移边界」的薄弱缺口');
    expect(view.container.textContent).toContain('咬合切口 · 直跳原文');
    const link = Array.from(view.container.querySelectorAll('a')).find(item => item.textContent?.includes('打开原件'));
    expect(link).toBeDefined();
    await clickElement(link!);
    expect(onNavigate).toHaveBeenCalledWith(href);
    await view.unmount();
  });

  it('clicking 生成一份练习 with only a goal topic still authors instead of dropping the anchor', async () => {
    state.plan = plan({ reentryPlan: undefined });
    state.author.mockResolvedValue({ questions: [], paperId: PAPER_ID });
    const onNavigate = vi.fn();
    const view = await mountComponent(<TodaySurface onNavigate={onNavigate} />);
    const button = Array.from(view.container.querySelectorAll('button')).find(item => item.textContent?.includes('生成一份练习'));
    await clickElement(button!);

    expect(state.author.mock.calls[0]?.[0]).toMatchObject({ mode: 'concept_gap', topic: '期末电磁学目标', issuePaper: true });
    expect(state.author.mock.calls[0]?.[0]).not.toHaveProperty('conceptId');
    expect(onNavigate).toHaveBeenCalledWith(`/papers/${PAPER_ID}?from=%2Ftoday`);
    await view.unmount();
  });
});
