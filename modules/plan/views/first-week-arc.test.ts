import { describe, expect, it } from 'vitest';
import {
  firstWeekCompanionHint, projectFirstWeekArc, type FirstWeekTraceEvent,
} from './first-week-arc.ts';

const T0 = '2026-12-01T10:00:00.000Z';
const ev = (at: string, kind: FirstWeekTraceEvent['kind'], extra: Partial<FirstWeekTraceEvent> = {}): FirstWeekTraceEvent => ({
  at, kind, ...extra,
});

const day2Input = {
  nowIso: '2026-12-02T12:00:00.000Z',
  timeZone: 'Asia/Shanghai',
  accountCreatedAt: T0,
  events: [
    ev('2026-12-01T11:00:00.000Z', 'struggle', { conceptId: 'kc-lenz', label: '楞次定律方向判断', href: '/papers/p1' }),
    ev('2026-12-01T11:20:00.000Z', 'session'),
  ],
  candidates: [
    { id: 'concept:kc-lenz', title: '楞次定律', topic: '楞次定律与电磁感应', minutes: 2, open: { kind: 'activity', id: 'kc-lenz' } },
    { id: 'other', title: '椭圆离心率', topic: '圆锥曲线', minutes: 5, open: null },
  ],
};

describe('projectFirstWeekArc · Day2 承接前日痛点', () => {
  it('承接 Day1 真实错点，理由单句点名概念，候选按概念与主题匹配', () => {
    const arc = projectFirstWeekArc(day2Input);
    expect(arc.state).toBe('active');
    if (arc.state !== 'active') return;
    expect(arc.accountAgeDays).toBe(1);
    expect(arc.day2).toBeDefined();
    expect(arc.day2?.painLabel).toBe('楞次定律方向判断');
    expect(arc.day2?.reasonLine).toContain('昨天我们花 3 分钟打通了「楞次定律方向判断」');
    expect(arc.day2?.reasonLine).toContain('1 分钟试手');
    expect(arc.day2?.targetCandidateIds).toContain('concept:kc-lenz');
    expect(arc.day2?.targetCandidateIds).not.toContain('other');
    expect(arc.day2?.openHref).toBe('/papers/p1');
  });

  it('无痛点证据时 Day2 空缺且整体可静默', () => {
    const arc = projectFirstWeekArc({ ...day2Input, events: [ev('2026-12-01T11:00:00.000Z', 'session')] });
    expect(arc.state).toBe('inactive');
  });

  it('Day1 以后发生的痛点不计入承接窗口', () => {
    const arc = projectFirstWeekArc({
      ...day2Input,
      events: [ev('2026-12-02T10:00:00.000Z', 'struggle', { conceptId: 'kc-lenz', label: '楞次定律方向判断' })],
    });
    expect(arc.state).toBe('inactive');
  });

  it('过滤感叹号与鸡汤措辞，输出保持安静语气', () => {
    const arc = projectFirstWeekArc({
      ...day2Input,
      events: [ev('2026-12-01T11:00:00.000Z', 'struggle', { label: '楞次定律方向！太棒了' })],
    });
    expect(arc.state).toBe('active');
    if (arc.state !== 'active') return;
    expect(arc.day2?.reasonLine).not.toMatch(/太棒了|!/);
  });
});

describe('projectFirstWeekArc · Day4 节奏摘要与退回', () => {
  const day4Events: FirstWeekTraceEvent[] = [
    ev('2026-12-01T11:00:00.000Z', 'session', { durationMin: 18 }),
    ev('2026-12-01T11:20:00.000Z', 'visual', { durationMin: 8 }),
    ev('2026-12-02T11:30:00.000Z', 'session', { durationMin: 20 }),
    ev('2026-12-03T11:10:00.000Z', 'visual', { durationMin: 10 }),
    ev('2026-12-03T23:30:00.000Z', 'listening', { durationMin: 6 }),
  ];
  it('汇总前 3 天真实使用痕迹：常开时段、自然时长与先图解倾向', () => {
    const arc = projectFirstWeekArc({ nowIso: '2026-12-04T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: T0, events: day4Events });
    expect(arc.state).toBe('active');
    if (arc.state !== 'active') return;
    expect(arc.day4).toBeDefined();
    expect(arc.day4?.summaryLine).toContain('晚上');
    expect(arc.day4?.summaryLine).toMatch(/每次自然停在 \d+ 分钟上下/);
    expect(arc.day4?.summaryLine).toContain('看图解比听讲更常点开');
    expect(arc.day4?.dismissible).toBe(true);
  });

  it('学习者选择先按常规来后（rhythmDismissed）节奏摘要消失，可一键撤回', () => {
    const arc = projectFirstWeekArc({
      nowIso: '2026-12-04T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: T0, events: day4Events, rhythmDismissed: true,
    });
    if (arc.state === 'active') expect(arc.day4).toBeUndefined();
  });

  it('少于 3 条真实痕迹时不编造节奏摘要', () => {
    const arc = projectFirstWeekArc({
      nowIso: '2026-12-04T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: T0,
      events: [ev('2026-12-01T11:00:00.000Z', 'session'), ev('2026-12-02T11:00:00.000Z', 'session')],
    });
    expect(arc.state).toBe('inactive');
  });
});

describe('projectFirstWeekArc · Day7 首周真证据对比', () => {
  const day7Events: FirstWeekTraceEvent[] = [
    ev('2026-12-01T11:00:00.000Z', 'struggle', { conceptId: 'kc-lenz', label: '楞次定律方向判断', href: '/papers/p-old' }),
    ev('2026-12-05T09:00:00.000Z', 'correct', { conceptId: 'kc-lenz', label: '楞次定律变式卷', href: '/papers/p-new' }),
  ];
  it('输出不超过 2 句、含原题微链接、过 HYPE_RE 的安静真证据对比', () => {
    const arc = projectFirstWeekArc({ nowIso: '2026-12-07T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: T0, events: day7Events });
    expect(arc.state).toBe('active');
    if (arc.state !== 'active') return;
    expect(arc.day7).toBeDefined();
    expect(arc.day7?.lines.length).toBeLessThanOrEqual(2);
    expect(arc.day7?.lines[0]).toContain('楞次定律方向判断');
    expect(arc.day7?.lines[1]).toContain('独立走完');
    expect(arc.day7?.href).toBe('/papers/p-new');
    expect(arc.day7?.toneVerified).toBe(true);
    const joined = arc.day7?.compareLine ?? '';
    expect(joined).not.toMatch(/太棒了|真厉害|恭喜|加油|绝了|连胜|连续|勋章|打卡|XP|积分|🏆|🎉|🔥/iu);
    expect(joined).not.toMatch(/[!！]/);
  });

  it('同一概念缺少后续独立走通证据时 Day7 空缺', () => {
    const arc = projectFirstWeekArc({
      nowIso: '2026-12-07T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: T0,
      events: [ev('2026-12-01T11:00:00.000Z', 'struggle', { conceptId: 'kc-lenz', label: '楞次定律方向判断' })],
    });
    expect(arc.state).toBe('inactive');
  });

  it('correct 早于 struggle 不构成有效对比', () => {
    const arc = projectFirstWeekArc({
      nowIso: '2026-12-07T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: T0,
      events: [
        ev('2026-12-01T09:00:00.000Z', 'correct', { conceptId: 'kc-lenz', label: 'a' }),
        ev('2026-12-05T11:00:00.000Z', 'struggle', { conceptId: 'kc-lenz', label: '楞次定律方向判断' }),
      ],
    });
    expect(arc.state).toBe('inactive');
  });
});

describe('projectFirstWeekArc · 窗口与 D06 隔离', () => {
  it('accountAgeDays > 8 严格返回 inactive（第 8 天后静默退场）', () => {
    const arc = projectFirstWeekArc({
      nowIso: '2026-12-11T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: '2026-12-01T00:00:00.000Z',
      events: [
        ev('2026-12-01T11:00:00.000Z', 'struggle', { conceptId: 'kc-lenz', label: '楞次定律方向判断' }),
        ev('2026-12-05T09:00:00.000Z', 'correct', { conceptId: 'kc-lenz', label: '楞次定律变式卷' }),
      ],
    });
    expect(arc.state).toBe('inactive');
  });

  it('accountAgeDays = 0（当天注册）也静默不打扰', () => {
    const arc = projectFirstWeekArc({
      nowIso: '2026-12-01T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: T0,
      events: [ev('2026-12-01T11:00:00.000Z', 'struggle', { label: '楞次定律方向判断' })],
    });
    expect(arc.state).toBe('inactive');
  });

  it('D06：仅保存（teachingVisible=false）痕迹严格零泄漏，不参与任何阶段', () => {
    const arc = projectFirstWeekArc({
      nowIso: '2026-12-02T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: T0,
      events: [ev('2026-12-01T11:00:00.000Z', 'struggle', { conceptId: 'kc-lenz', label: '楞次定律方向判断', teachingVisible: false })],
      candidates: [{ id: 'x', title: 't', topic: 'p', open: null }],
    });
    expect(arc.state).toBe('inactive');
  });

  it('未提供注册时间时以最早事件近似，仍受 8 天窗口约束', () => {
    const arc = projectFirstWeekArc({
      nowIso: '2026-12-20T12:00:00.000Z', timeZone: 'Asia/Shanghai',
      events: [ev('2026-12-01T11:00:00.000Z', 'struggle', { conceptId: 'kc-lenz', label: '楞次定律方向判断' })],
    });
    expect(arc.state).toBe('inactive');
  });
});

describe('firstWeekCompanionHint', () => {
  it('Day7 期间产出安静提示层句子，其余窗口或不活动时为空', () => {
    const active = projectFirstWeekArc({
      nowIso: '2026-12-07T12:00:00.000Z', timeZone: 'Asia/Shanghai', accountCreatedAt: T0,
      events: [
        ev('2026-12-01T11:00:00.000Z', 'struggle', { conceptId: 'kc-lenz', label: '楞次定律方向判断' }),
        ev('2026-12-05T09:00:00.000Z', 'correct', { conceptId: 'kc-lenz', label: '楞次定律变式卷' }),
      ],
    });
    const hint = firstWeekCompanionHint(active);
    expect(hint).toBeTruthy();
    expect(hint).toContain('安静陈述');
    expect(hint).not.toMatch(/[!！]|太棒了|勋章|打卡/);
    expect(firstWeekCompanionHint({ state: 'inactive' })).toBeNull();
  });
});
