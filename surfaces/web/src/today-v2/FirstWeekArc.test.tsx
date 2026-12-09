// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { TodaySurface } from './TodaySurface.tsx';
import type { TodayCandidate, TodayFirstWeekArc, TodayPlanV2 } from './today-types.ts';

const state = vi.hoisted(() => ({
  plan: null as unknown,
  rulePosts: [] as Record<string, unknown>[],
  ruleResult: { id: 'rule-1', rev: 1 },
}));

vi.mock('../api', async importOriginal => {
  const actual = await importOriginal<typeof import('../api.ts')>();
  return {
    ...actual,
    api: vi.fn(async (path: string, options?: { method?: string; body?: Record<string, unknown> }) => {
      if (path === '/today/rules' && options?.method === 'POST') {
        state.rulePosts.push(options.body ?? {});
        return state.ruleResult;
      }
      throw new Error(`unexpected api call ${path}`);
    }),
  };
});
vi.mock('./today-plan', async importOriginal => {
  const actual = await importOriginal<typeof import('./today-plan.ts')>();
  return {
    ...actual,
    useTodayPlan: () => ({
      plan: state.plan, activeRoom: null, error: '', offline: false, cachedSavedAt: null, loading: false, reload: vi.fn(),
    }),
    useMemorizeOverview: () => undefined,
  };
});
vi.mock('./ExamTaperToday', () => ({ ExamTaperSection: () => null }));
vi.mock('./TodayCoPilotPanel', () => ({ TodayCoPilotPanel: () => null }));

function candidate(overrides: Partial<TodayCandidate> = {}): TodayCandidate {
  return {
    kind: 'review', id: 'concept:kc-lenz', title: '楞次定律变式', minutes: 2, topic: '楞次定律与电磁感应',
    open: { kind: 'activity', id: 'kc-lenz', rev: 1 }, reason: '今日安排', ...overrides,
  };
}

function plan(arc: TodayFirstWeekArc, overrides: Partial<TodayPlanV2> = {}): TodayPlanV2 {
  const base: TodayPlanV2 = {
    day: '2026-12-09', openedAt: '2026-12-09T00:00:00Z', overview: null,
    goal: { id: 'goal', rev: 1, text: '期末电磁学目标', status: 'active' },
    protectedItems: [], items: [], rules: [], alternatives: [], resting: false, paused: false,
    totalMinutes: 0, budgetMinutes: 0, budgetBasis: '', actions: [], manualItems: [], reentryPlan: null,
    firstWeekArc: arc,
  };
  return Object.assign(base, overrides);
}

const GAMIFIED_RE = /打卡|勋章|连胜|连续登录|新手任务|XP/;
const noGamifiedUi = (container: HTMLElement) => {
  expect(container.innerHTML).not.toMatch(GAMIFIED_RE);
  expect(container.querySelector('[data-testid*="calendar"]')).toBeNull();
  expect(container.querySelector('[data-testid*="badge"]')).toBeNull();
  expect(container.querySelector('form')).toBeNull();
};

describe('MAN-141 首周真记忆兑现弧线 · 今天表面', () => {
  afterEach(async () => {
    state.plan = null;
    state.rulePosts.length = 0;
    window.history.replaceState(null, '', '/today');
    document.body.innerHTML = '';
  });

  it('Day2：首卡上方安静呈现承接理由单句，零打卡/勋章/弹窗', async () => {
    state.plan = plan(
      {
        state: 'active', accountAgeDays: 1,
        day2: {
          painLabel: '楞次定律方向判断',
          reasonLine: '昨天我们花 3 分钟打通了「楞次定律方向判断」，今天换了套题壳，1 分钟试手看它有没有真留下来',
          targetCandidateIds: ['concept:kc-lenz'],
        },
      },
      { items: [{ candidate: candidate(), why: [], actions: [] }] },
    );
    const view = await mountComponent(<TodaySurface />);
    const line = view.container.querySelector('[data-testid="first-week-day2-reason"]');
    expect(line).toBeTruthy();
    expect(line?.textContent).toContain('昨天我们花 3 分钟打通了「楞次定律方向判断」');
    noGamifiedUi(view.container);
    await view.unmount();
  });

  it('Day2 理由仅在首卡与痛点同主题时出现，避免空承诺', async () => {
    state.plan = plan(
      {
        state: 'active', accountAgeDays: 1,
        day2: {
          painLabel: '楞次定律方向判断',
          reasonLine: '昨天我们花 3 分钟打通了「楞次定律方向判断」，今天换了套题壳，1 分钟试手看它有没有真留下来',
          targetCandidateIds: ['concept:other'],
        },
      },
      { items: [{ candidate: candidate(), why: [], actions: [] }] },
    );
    const view = await mountComponent(<TodaySurface />);
    expect(view.container.querySelector('[data-testid="first-week-day2-reason"]')).toBeNull();
    await view.unmount();
  });

  it('Day4：顶部唯一 1 行节奏说明，一键先按常规来绑定可撤回的规则写入', async () => {
    state.plan = plan(
      {
        state: 'active', accountAgeDays: 3,
        day4: { summaryLine: '这 3 天你多半在晚上打开，每次自然停在 18 分钟上下，看图解比听讲更常点开。今天起我按这个节奏来', dismissible: true },
      },
      { items: [{ candidate: candidate(), why: [], actions: [] }] },
    );
    const view = await mountComponent(<TodaySurface />);
    const line = view.container.querySelector('[data-testid="first-week-day4-rhythm"]');
    expect(line).toBeTruthy();
    expect(line?.textContent).toContain('每次自然停在 18 分钟上下');
    const button = Array.from(line!.querySelectorAll('button')).find(b => b.textContent?.includes('先按常规来'));
    expect(button).toBeDefined();
    await clickElement(button!);
    expect(state.rulePosts.length).toBe(1);
    expect(state.rulePosts[0]).toMatchObject({ data: { kind: 'first_week_dismiss', item: 'rhythm' } });
    noGamifiedUi(view.container);
    await view.unmount();
  });

  it('Day7：页内安静浮现 ≤2 句真证据对比，带原题微链接，无分数焦虑', async () => {
    state.plan = plan(
      {
        state: 'active', accountAgeDays: 7,
        day7: {
          lines: ['第一周刚开始时，「楞次定律方向判断」还让你卡了一阵', '4 天后的「楞次定律变式卷」你已经独立走完'],
          compareLine: 'x', href: '/papers/p-new', toneVerified: true,
        },
      },
      { items: [{ candidate: candidate(), why: [], actions: [] }] },
    );
    const onNavigate = vi.fn();
    const view = await mountComponent(<TodaySurface onNavigate={onNavigate} />);
    const mirror = view.container.querySelector('[data-testid="first-week-day7-mirror"]');
    expect(mirror).toBeTruthy();
    expect(mirror?.textContent).toContain('卡了一阵');
    expect(mirror?.textContent).toContain('独立走完');
    expect(mirror?.textContent).not.toMatch(GAMIFIED_RE);
    const link = mirror!.querySelector('a');
    expect(link?.getAttribute('href')).toBe('/papers/p-new');
    await clickElement(link!);
    expect(onNavigate).toHaveBeenCalledWith('/papers/p-new');
    noGamifiedUi(view.container);
    await view.unmount();
  });

  it('inactive 或账号超 8 天（后端静默退场）时零额外渲染', async () => {
    state.plan = plan({ state: 'inactive' }, { items: [{ candidate: candidate(), why: [], actions: [] }] });
    const view = await mountComponent(<TodaySurface />);
    expect(view.container.querySelector('.tv2-first-week')).toBeNull();
    noGamifiedUi(view.container);
    await view.unmount();
  });
});
