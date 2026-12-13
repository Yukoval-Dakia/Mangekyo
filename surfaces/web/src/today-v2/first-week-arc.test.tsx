// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent } from '../__tests__/dom-harness.ts';
import { dismissUndoToast, UndoToastHost } from '../ui/UndoToast.tsx';
import { TodaySurface } from './TodaySurface.tsx';
import type { TodayCandidate, TodayPlanV2 } from './today-types.ts';

const state = vi.hoisted(() => ({
  plan: null as TodayPlanV2 | null,
  apiCalls: [] as { path: string; body: Record<string, unknown> }[],
  reload: vi.fn(),
}));

vi.mock('../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return {
    ...actual,
    api: vi.fn(async (path: string, init?: { body?: Record<string, unknown> }) => {
      const body = init?.body ?? {};
      state.apiCalls.push({ path, body });
      if (path === '/today/rules' && state.plan) {
        const data = body.data as { kind: string; date?: string } | null;
        if (data) {
          const created = { id: 'rule-day4-1', rev: 1, data };
          state.plan = { ...state.plan, rules: [...state.plan.rules, created] };
          return { id: created.id, rev: created.rev };
        }
        state.plan = { ...state.plan, rules: state.plan.rules.filter(r => r.id !== body.id) };
        return { id: body.id, rev: 2 };
      }
      return {};
    }),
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
      reload: state.reload,
    }),
    useMemorizeOverview: () => undefined,
  };
});
vi.mock('./ExamTaperToday', () => ({ ExamTaperSection: () => null }));
vi.mock('./TodayCoPilotPanel', () => ({ TodayCoPilotPanel: () => null }));

function candidate(title: string): TodayCandidate {
  return {
    kind: 'review',
    id: `activity:${title}`,
    title,
    minutes: 5,
    topic: title,
    open: { kind: 'activity', id: '01ARZ3NDEKTSV4RRFFQ69G5FA0', rev: 1 },
    reason: '候选理由',
  };
}

function plan(overrides: Partial<TodayPlanV2> = {}): TodayPlanV2 {
  const base: TodayPlanV2 = {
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
    reentryPlan: null,
  };
  return Object.assign(base, overrides);
}

const findButton = (container: HTMLElement, label: string) =>
  Array.from(container.querySelectorAll('button')).find(item => item.textContent?.includes(label));

describe('MAN-141 first-week arc on Today', () => {
  afterEach(() => {
    dismissUndoToast();
    state.plan = null;
    state.apiCalls = [];
    state.reload.mockReset();
    window.history.replaceState(null, '', '/today');
  });

  it('persists Day 4 「先按常规来」 through /today/rules across remount and deletes it on undo', async () => {
    const quietLine = '看你前三天多在晚上 9 点后学约 20 分钟、更顺手先看图解再练，今天已按这个节奏备好。';
    state.plan = plan({
      items: [{ candidate: candidate('今日重点'), why: ['候选理由'], actions: [] }],
      firstWeekArc: {
        active: true,
        accountAgeDays: 4,
        day4: {
          quietLine,
          override: {
            label: '先按常规来',
            undoToken: 'first-week-arc:day4:2026-12-05',
            standardLine: '好，今天先按常规节奏来。',
          },
        },
      },
    });
    const view = await mountComponent(<><TodaySurface /><UndoToastHost /></>);
    expect(view.container.textContent).toContain(quietLine);
    expect(view.container.textContent).not.toMatch(/连续|打卡|勋章|XP|每日任务|新手任务/u);
    expect(view.container.querySelectorAll('input, textarea, select, form')).toHaveLength(0);

    const ruleCalls = () => state.apiCalls.filter(call => call.path === '/today/rules');
    await clickElement(findButton(view.container, '先按常规来')!);
    await flushMicrotasks();
    expect(ruleCalls()[0]).toMatchObject({
      path: '/today/rules',
      body: { expectedRev: null, data: { kind: 'standard_rhythm', date: '2026-12-09' } },
    });
    expect(state.reload).toHaveBeenCalledTimes(1);
    await view.unmount();

    const remounted = await mountComponent(<><TodaySurface /><UndoToastHost /></>);
    expect(remounted.container.textContent).toContain('好，今天先按常规节奏来。');
    expect(remounted.container.textContent).not.toContain(quietLine);
    expect(findButton(remounted.container, '先按常规来')).toBeUndefined();

    await clickElement(findButton(remounted.container, '撤回')!);
    await flushMicrotasks();
    expect(ruleCalls()[1]).toMatchObject({
      path: '/today/rules',
      body: { id: 'rule-day4-1', expectedRev: 1, data: null },
    });
    await remounted.unmount();

    const restored = await mountComponent(<TodaySurface />);
    expect(restored.container.textContent).toContain(quietLine);
    expect(findButton(restored.container, '先按常规来')).toBeDefined();
    await restored.unmount();
  });

  it('renders the Day 7 quiet evidence contrast with real trace links and no gamification', async () => {
    const sentence = '第 1 天在「楞次定律方向」卡住，第 5 天独立做对了同一概念。';
    state.plan = plan({
      items: [{ candidate: candidate('今日重点'), why: ['候选理由'], actions: [] }],
      firstWeekArc: {
        active: true,
        accountAgeDays: 6,
        day7: {
          sentence,
          evidence: [
            { label: '第 1 天原题', href: '/papers/01ARZ3NDEKTSV4RRFFQ69G5FA1?from=/today&attempt=01ARZ3NDEKTSV4RRFFQ69G5FA2&item=q1' },
            { label: '第 5 天作答', href: '/materials/records/concept-1' },
          ],
        },
      },
    });
    const view = await mountComponent(<TodaySurface />);
    expect(view.container.textContent).toContain(sentence);
    const links = Array.from(view.container.querySelectorAll<HTMLAnchorElement>('.tv2-inline-link'));
    expect(links.map(link => link.getAttribute('href'))).toEqual([
      '/papers/01ARZ3NDEKTSV4RRFFQ69G5FA1?from=/today&attempt=01ARZ3NDEKTSV4RRFFQ69G5FA2&item=q1',
      '/materials/records/concept-1',
    ]);
    expect(view.container.textContent).not.toMatch(/连续|打卡|勋章|XP|积分|得分|每日任务|新手任务/u);
    expect(view.container.querySelectorAll('input, textarea, select, form')).toHaveLength(0);
    await view.unmount();
  });

  it('MAN-252 offers an optional link to yesterday’s lesson and stays quiet on rest days', async () => {
    const firstLessonReview = { title: '明天验一验', prompt: '换个例子，说说惯性。', classroomId: '01ARZ3NDEKTSV4RRFFQ69G5FA1' };
    state.plan = plan({ firstLessonReview });
    const view = await mountComponent(<TodaySurface />);
    expect(view.container.textContent).toContain(firstLessonReview.title);
    expect(view.container.textContent).toContain(firstLessonReview.prompt);
    expect(view.container.querySelector(`a[href="/classroom/${firstLessonReview.classroomId}"]`)?.textContent).toContain('回看微课');
    expect(view.container.querySelector('[role="dialog"]')).toBeNull();
    await view.unmount();
    state.plan = plan({ firstLessonReview, resting: true });
    const quiet = await mountComponent(<TodaySurface />);
    expect(quiet.container.textContent).not.toContain(firstLessonReview.title);
    await quiet.unmount();
  });

  it('shows the Day 2 memory reason on the top card and stays silent when inactive', async () => {
    const memoryReason = '昨天你花 3 分钟弄通了「楞次定律方向」，今天换一道同类题，1 分钟试手看它有没有留下来。';
    state.plan = plan({
      items: [{ candidate: candidate('楞次定律方向 · 同类题'), why: [memoryReason, '候选理由'], actions: [] }],
      firstWeekArc: { active: true, accountAgeDays: 1, day2: { conceptTitle: '楞次定律方向', workMinutes: 3, memoryReason } },
    });
    const view = await mountComponent(<TodaySurface />);
    expect(view.container.textContent).toContain(memoryReason);
    expect(view.container.querySelector('[data-first-week="day4"]')).toBeNull();
    await view.unmount();

    state.plan = plan({
      items: [{ candidate: candidate('今日重点'), why: ['候选理由'], actions: [] }],
      firstWeekArc: { active: false },
    });
    const silent = await mountComponent(<TodaySurface />);
    expect(silent.container.querySelector('[data-first-week="day4"]')).toBeNull();
    expect(silent.container.querySelector('section[aria-label="首周真实证据"]')).toBeNull();
    expect(silent.container.textContent).not.toMatch(/首周真实证据|先按常规来/u);
    await silent.unmount();
  });
});
