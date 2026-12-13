import { describe, expect, it } from 'vitest';
import { resolveCampaignArc } from './campaign-arc.ts';
import { projectStuckReorientation as project, type StuckReorientationInput } from './stuck-reorientation.ts';
import { DAY_MS } from './validation.ts';

const now = '2026-12-10T02:00:00Z';
const arc = resolveCampaignArc({ now, manualOverride: 'integrate' });
const entry = { scopeId: 'energy', tier: 'focus' as const, updatedAt: now };
const input: StuckReorientationInput = {
  anchor: { id: 'energy', title: '能量守恒', kind: 'archetype' },
  triagePolicy: { entries: [entry], maxFocusFronts: 3 }, campaignArc: arc,
  guard: { localHour: 10, consecutiveFailures: 2 },
  now: Date.parse(now), bypassedAt: null, shownToday: 0, visible: false,
};

describe('MAN-165 同题卡壳再定位', () => {
  it('缺任一来源或只有默认战略时静默', () => {
    for (const patch of [
      { anchor: null }, { campaignArc: null }, { triagePolicy: null }, { campaignArc: resolveCampaignArc({ now }) },
      { triagePolicy: { entries: [{ ...entry, scopeId: 'other' }], maxFocusFronts: 3 } },
      { guard: { localHour: 10, consecutiveFailures: 1 } },
    ]) expect(project({ ...input, ...patch })).toBeNull();
  });

  it('考前、疲劳夜、关怀暂停优先于连续失败', () => {
    for (const patch of [{ localHour: 21.5 }, { localHour: 4 }, { hoursToExam: 48 }, { carePaused: true }]) {
      expect(project({ ...input, guard: { ...input.guard, ...patch } })).toBeNull();
    }
    const campaignArc = resolveCampaignArc({ now, manualOverride: 'sync', exams: [{ ref: 'a', date: '2026-12-12' }] });
    expect(project({ ...input, campaignArc })).toBeNull();
  });

  it('只给一句定位和两个出口，拒绝标题带入倒计时和评价', () => {
    const view = project(input)!;
    expect(view.line).toContain('能量守恒');
    expect(view.line).not.toMatch(/[\n\r\d%]|倒计时|排名|分数|落后/);
    expect(view.exits).toEqual({ bypass: '先绕开，记一笔', push: '那就打通它' });
    for (const title of ['', '还剩两天', '落后50%', '排名', '分数']) {
      expect(project({ ...input, anchor: { ...input.anchor!, title } })).toBeNull();
    }
    const parked = { maxFocusFronts: 3, entries: [{ ...entry, tier: 'parked' as const }] };
    expect(project({ ...input, triagePolicy: parked })?.line).toContain('可以先绕开');
    expect(project({ ...input, campaignArc: resolveCampaignArc({ now, manualOverride: 'shield' }) })?.line).toContain('可以先绕开');
  });

  it('同视口一条、单日两条、放行后七天静默', () => {
    expect(project({ ...input, visible: true })).toBeNull();
    expect(project({ ...input, shownToday: 1 })).toBeTruthy();
    expect(project({ ...input, shownToday: 2 })).toBeNull();
    const bypassedAt = input.now - 7 * DAY_MS;
    expect(project({ ...input, bypassedAt: bypassedAt + 1 })).toBeNull();
    expect(project({ ...input, bypassedAt })).toBeTruthy();
  });
});
