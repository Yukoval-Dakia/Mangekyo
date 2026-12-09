// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, mountComponent } from '../__tests__/dom-harness.ts';
import { TodaySurface } from './TodaySurface.tsx';
import type { TodayPlanV2 } from './today-types.ts';

const state = vi.hoisted(() => ({ plan: null as unknown }));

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

function plan(overrides: Partial<TodayPlanV2> = {}): TodayPlanV2 {
  const base: TodayPlanV2 = {
    day: '2026-12-09', openedAt: '2026-12-09T00:00:00Z', overview: null,
    goal: { id: 'goal', rev: 1, text: '期末目标', status: 'active' },
    protectedItems: [], items: [], rules: [], alternatives: [], resting: false, paused: false,
    totalMinutes: 0, budgetMinutes: 0, budgetBasis: '', actions: [], manualItems: [], reentryPlan: null,
  };
  return Object.assign(base, overrides);
}

describe('MAN-100 今天 · 轻托日（rolling-load compressed）', () => {
  afterEach(() => {
    state.plan = null;
    window.history.replaceState(null, '', '/today');
  });

  it('compressed 时顶部显示单句节律说明与「按正常强度来」轻链接，且无倦怠仪表盘/配置弹窗', async () => {
    state.plan = plan({
      rollingLoad: {
        methodVersion: 'plan/rolling-load-signal@1',
        state: 'compressed',
        hits: [
          { kind: 'late_night_streak', detail: '连续 3 天深夜打开' },
          { kind: 'school_volume_surge', detail: '卷量 2.1 倍' },
        ],
        compressed: true,
        overrideActive: false,
        headline: '这几天节奏有点紧，今天先轻一点，稳住手感就好。',
        resumeLabel: '按正常强度来',
        rampUp: null,
      },
    });
    const view = await mountComponent(<TodaySurface />);
    expect(view.container.textContent).toContain('稳住手感');
    const resumeButton = Array.from(view.container.querySelectorAll('button')).find(b => b.textContent?.includes('按正常强度来'));
    expect(resumeButton).toBeDefined();
    // 反 Slop 铁律：无倦怠打分、无配置表、无弹窗
    expect(view.container.textContent).not.toContain('倦怠仪表盘');
    expect(view.container.textContent).not.toContain('设为轻松日');
    expect(view.container.querySelector('[role="dialog"]')).toBeNull();
    await view.unmount();
  });

  it('点击「按正常强度来」导航到 intensity=normal，恢复正常强度', async () => {
    state.plan = plan({
      rollingLoad: {
        methodVersion: 'plan/rolling-load-signal@1',
        state: 'compressed', hits: [], compressed: true, overrideActive: false,
        headline: '这几天节奏有点紧，今天先轻一点，稳住手感就好。',
        resumeLabel: '按正常强度来', rampUp: null,
      },
    });
    const onNavigate = vi.fn();
    const view = await mountComponent(<TodaySurface onNavigate={onNavigate} />);
    const resumeButton = Array.from(view.container.querySelectorAll('button')).find(b => b.textContent?.includes('按正常强度来'))!;
    await clickElement(resumeButton);
    const href = onNavigate.mock.calls[0]?.[0] as string;
    expect(href).toBeDefined();
    expect(href).toContain('intensity=normal');
    await view.unmount();
  });

  it('steady 或 ramp_up_guard 时不显示轻托日链接', async () => {
    state.plan = plan({
      rollingLoad: {
        methodVersion: 'plan/rolling-load-signal@1',
        state: 'steady', hits: [], compressed: false, overrideActive: false,
        headline: '近期节奏平稳，按今天的安排继续。', resumeLabel: null, rampUp: null,
      },
    });
    const view = await mountComponent(<TodaySurface />);
    expect(view.container.textContent).not.toContain('按正常强度来');
    await view.unmount();
  });
});
