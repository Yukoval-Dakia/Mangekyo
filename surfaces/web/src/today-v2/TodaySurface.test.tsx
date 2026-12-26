// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent, scoped } from '../__tests__/dom-harness.ts';
import { TodaySurface } from './TodaySurface.tsx';
import type { TodayCandidate, TodayPlanV2 } from './today-types.ts';

const CONCEPT_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA0';
const PAPER_ID = '01ARZ3NDEKTSV4RRFFQ69G5FA1';

const state = vi.hoisted(() => ({
  plan: null as unknown,
  author: vi.fn(),
  api: vi.fn(async (_path: string, _req?: unknown) => ({})),
}));

vi.mock('../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return {
    ...actual,
    authorIqdbQuestions: state.author,
    issueGraphQuickPaper: vi.fn(),
    api: state.api,
  };
});

vi.mock('./today-plan', async importOriginal => {
  const actual = await importOriginal<typeof import('./today-plan.ts')>();
  return {
    ...actual,
    useTodayPlan: () => ({
      plan: state.plan,
      activeRoom: null,
      error: '',
      offline: false,
      cachedSavedAt: null,
      loading: false,
      reload: vi.fn(),
    }),
    useMemorizeOverview: () => undefined,
  };
});

vi.mock('./TodayCoPilotPanel', () => ({ TodayCoPilotPanel: () => null }));

function candidate(overrides: Partial<TodayCandidate> = {}): TodayCandidate {
  return {
    kind: 'review',
    id: 'activity:one',
    title: '今日候选',
    minutes: 10,
    topic: '今日候选主题',
    open: null,
    reason: '今日安排',
    ...overrides,
  };
}

function plan(overrides: Partial<TodayPlanV2>): TodayPlanV2 {
  return {
    day: '2026-12-09',
    openedAt: '2026-12-09T00:00:00Z',
    overview: null,
    goal: { id: 'goal', rev: 1, text: '期末电磁学目标', status: 'active' },
    protectedItems: [],
    items: [],
    rules: [],
    alternatives: [],
    resting: false,
    paused: false,
    totalMinutes: 0,
    budgetMinutes: 0,
    budgetBasis: '',
    actions: [],
    manualItems: [],
    ...overrides,
  };
}

async function clickAction(root: ParentNode, label: string) {
  const action = [...root.querySelectorAll('button')].find(item => item.textContent?.includes(label));
  expect(action).toBeDefined();
  await clickElement(action!);
}

describe('TodaySurface core interactive flows', () => {
  afterEach(() => {
    state.author.mockReset();
    state.api.mockClear();
    state.plan = null;
    window.history.replaceState(null, '', '/today');
  });

  it('clicking 生成一份练习 sends the concept anchor and opens the issued paper', async () => {
    const concept = candidate({
      id: `concept:${CONCEPT_ID}`,
      title: '楞次定律',
      topic: '楞次定律与电磁感应',
      open: { kind: 'activity', id: CONCEPT_ID, rev: 1 },
    });
    state.plan = plan({ alternatives: [concept] });
    state.author.mockResolvedValue({
      questions: [],
      paperId: PAPER_ID,
      paperHref: `/papers/${PAPER_ID}`,
    });
    const onNavigate = vi.fn();
    await using view = scoped(await mountComponent(<TodaySurface onNavigate={onNavigate} />));
    await clickAction(view.container, '生成一份练习');
    expect(state.author).toHaveBeenCalledTimes(1);
    expect(state.author.mock.calls[0]?.[0]).toMatchObject({
      requestId: expect.any(String),
      mode: 'concept_gap',
      conceptId: CONCEPT_ID,
      topic: '楞次定律与电磁感应',
      count: 2,
      issuePaper: true,
    });
    expect(onNavigate).toHaveBeenCalledWith(`/papers/${PAPER_ID}?from=%2Ftoday`);
  });

  it.each(['同名异项', '同项换版'])('MAN-542 跳过已完成项和当前主位的同一版，锁定%s', async kind => {
    const suggestion = (id: string, rev = 1) => ({
      day: '2026-12-10', state: 'suggested', timeZone: 'UTC', title: '同名', activityId: id, minutes: 3,
      open: { kind: 'activity' as const, id, rev },
    });
    const done = suggestion(CONCEPT_ID);
    const focus = suggestion(PAPER_ID);
    const expected = kind === '同名异项' ? done : suggestion(PAPER_ID, 2);
    const items = [done, focus].map(({ activityId: id, open }) => ({
      candidate: candidate({ id, open }), why: [], actions: [],
    }));
    items[0]!.candidate.state = 'completed';
    state.plan = { ...plan({ items }), tomorrowWarmup: { ...focus, suggestions: [focus, expected] } };
    await using view = scoped(await mountComponent(<TodaySurface />));
    await clickAction(view.container, '锁为明早');
    const writes = state.api.mock.calls.filter(([path]) => path === '/today/rules');
    expect(writes).toHaveLength(1);
    expect(writes[0]![1]).toMatchObject({
      body: { data: { activityId: expected.activityId, warmup: { open: expected.open } } },
    });
  });

  it('MAN-117 暂停期间收起学习安排和摸底邀请，保留帮助入口', async () => {
    state.plan = plan({
      paused: true,
      totalMinutes: 45,
      items: [{ candidate: candidate(), why: [], actions: [] }],
    });
    await using view = scoped(await mountComponent(<TodaySurface />));
    expect(view.container.textContent).toContain('现在可以放心缓一缓');
    expect(view.container.textContent).toContain('需要帮助');
    expect(view.container.textContent).not.toMatch(/今日候选|分钟|摸底|加练|倒计时|欠账/);
  });
});
