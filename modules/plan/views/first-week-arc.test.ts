import { describe, expect, it } from 'vitest';
import { planToday } from '../derivers/today/schedule.ts';
import type { PlanCandidate } from './today.ts';
import { projectFirstWeekArc, type FirstWeekTrace } from './first-week-arc.ts';

const NOW = '2026-12-09T10:00:00.000Z';
const TIME_ZONE = 'UTC';

const trace = (overrides: Partial<FirstWeekTrace> & Pick<FirstWeekTrace, 'id' | 'at' | 'title'>): FirstWeekTrace => ({
  purpose: ['storage', 'teaching'],
  format: 'practice',
  ...overrides,
});

const arcFor = (accountAgeDays: number, traces: readonly FirstWeekTrace[], painPoints?: readonly FirstWeekTrace[]) =>
  projectFirstWeekArc({ accountAgeDays, now: NOW, timeZone: TIME_ZONE, traces, ...(painPoints ? { painPoints } : {}) });

const sentenceCount = (text: string) => text.split('。').filter(part => part.trim().length > 0).length;

describe('projectFirstWeekArc', () => {
  it('Day 2 carries the real yesterday struggle into a concrete memory reason with a transfer check', () => {
    const result = arcFor(1, [
      trace({
        id: 'attempt-yesterday:q1',
        at: '2026-12-08T21:00:00.000Z',
        title: '楞次定律方向判断',
        conceptTitle: '楞次定律方向',
        minutes: 3,
        outcome: 'incorrect',
        href: '/papers/01ARZ3NDEKTSV4RRFFQ69G5FA0?from=/today&attempt=01ARZ3NDEKTSV4RRFFQ69G5FA1&item=q1',
      }),
    ]);
    expect(result).toMatchObject({
      active: true,
      accountAgeDays: 1,
      day2: {
        day: 2,
        conceptTitle: '楞次定律方向',
        workMinutes: 3,
        href: '/papers/01ARZ3NDEKTSV4RRFFQ69G5FA0?from=/today&attempt=01ARZ3NDEKTSV4RRFFQ69G5FA1&item=q1',
      },
    });
    if (!result.active || !result.day2) throw new Error('expected day 2');
    expect(result.day2.memoryReason).toContain('楞次定律方向');
    expect(result.day2.memoryReason).toContain('3 分钟');
    expect(result.day2.memoryReason).toContain('1 分钟试手');
    expect(result.day2.memoryReason).toContain('留下来');
  });

  it('Day 2 filters strictly to yesterday in learner local timezone (ignores today and 2-days-ago mistakes)', () => {
    const sameDayOnly = arcFor(1, [
      trace({ id: 'today-q1', at: '2026-12-09T09:00:00.000Z', title: '今日新错题', outcome: 'incorrect' }),
    ]);
    expect(sameDayOnly).toEqual({ active: true, accountAgeDays: 1, day2: null, day4: null, day7: null });

    const twoDaysAgoOnly = arcFor(2, [
      trace({ id: 'old-q1', at: '2026-12-07T21:00:00.000Z', title: '前天错题', outcome: 'incorrect' }),
    ]);
    expect(twoDaysAgoOnly).toEqual({ active: true, accountAgeDays: 2, day2: null, day4: null, day7: null });

    const mixed = arcFor(1, [
      trace({ id: 'today-q1', at: '2026-12-09T09:00:00.000Z', title: '今日错题', outcome: 'incorrect' }),
      trace({ id: 'yest-q1', at: '2026-12-08T21:00:00.000Z', title: '昨日错题', outcome: 'incorrect' }),
    ]);
    if (!mixed.active || !mixed.day2) throw new Error('expected yesterday day2');
    expect(mixed.day2.conceptTitle).toBe('昨日错题');
  });

  it('Day 4 distills the first three days into one quiet line plus a reversible rhythm override', () => {
    const result = arcFor(4, [
      trace({ id: 'd0', at: '2026-12-05T21:10:00.000Z', title: '概念图', minutes: 20, format: 'visual', outcome: 'correct' }),
      trace({ id: 'd1', at: '2026-12-06T21:30:00.000Z', title: '图解例题', minutes: 18, format: 'visual', outcome: 'partial' }),
      trace({ id: 'd2', at: '2026-12-07T20:50:00.000Z', title: '晚间练习', minutes: 22, format: 'lecture', outcome: 'correct' }),
    ]);
    expect(result).toMatchObject({
      active: true,
      accountAgeDays: 4,
      day4: {
        day: 4,
        rhythm: { window: '晚上 9 点后', minutes: 20, inclination: '先看图解再练' },
        override: {
          label: '先按常规来',
          undoToken: 'first-week-arc:day4:2026-12-05',
          standardLine: '好，今天先按常规节奏来。',
        },
      },
    });
    if (!result.active || !result.day4) throw new Error('expected day 4');
    expect(result.day4.quietLine).toContain('晚上 9 点后');
    expect(result.day4.quietLine).toContain('学约 20 分钟');
    expect(result.day4.quietLine).toContain('更顺手先看图解再练');
    expect(result.day4.quietLine).toContain('今天已按这个节奏备好');
    expect(result.day4.quietLine).not.toMatch(/连续|打卡|勋章|XP|积分|每日任务/u);
  });

  it('Day 7 shows at most two quiet sentences of real earlier-struggle to later-breakthrough evidence through HYPE_RE', () => {
    const result = arcFor(6, [
      trace({
        id: 'struggle',
        at: '2026-12-03T20:00:00.000Z',
        title: '楞次定律方向 太棒了 🎉 awesome',
        conceptId: 'concept-1',
        outcome: 'incorrect',
        href: '/papers/01ARZ3NDEKTSV4RRFFQ69G5FA2?from=/today&attempt=01ARZ3NDEKTSV4RRFFQ69G5FA3&item=q1',
      }),
      trace({
        id: 'win',
        at: '2026-12-07T20:00:00.000Z',
        title: '楞次定律方向',
        conceptId: 'concept-1',
        outcome: 'correct',
        href: '/materials/records/concept-1',
      }),
    ]);
    expect(result).toMatchObject({ active: true, accountAgeDays: 6 });
    if (!result.active || !result.day7) throw new Error('expected day 7');
    expect(result.day7.sentence).toContain('楞次定律方向');
    expect(result.day7.sentence).not.toMatch(/太棒了|🎉|awesome|恭喜|加油|绝了|真厉害/u);
    expect(result.day7.sentence).not.toMatch(/连续|打卡|勋章|XP|积分|得分/u);
    expect(sentenceCount(result.day7.sentence)).toBeLessThanOrEqual(2);
    expect(result.day7.evidence).toEqual([
      { label: '第 1 天原题', href: '/papers/01ARZ3NDEKTSV4RRFFQ69G5FA2?from=/today&attempt=01ARZ3NDEKTSV4RRFFQ69G5FA3&item=q1' },
      { label: '第 5 天作答', href: '/materials/records/concept-1' },
    ]);
  });

  it('strictly turns inactive after Day 8 and never resurrects on longer gaps', () => {
    const traces = [trace({ id: 'old', at: '2026-11-01T10:00:00.000Z', title: '旧记录', outcome: 'incorrect' })];
    expect(arcFor(8, traces).active).toBe(true);
    expect(arcFor(9, traces)).toEqual({ active: false });
    expect(arcFor(30, traces)).toEqual({ active: false });
    expect(projectFirstWeekArc({ accountAgeDays: Number.NaN, now: NOW, timeZone: TIME_ZONE, traces })).toEqual({ active: false });
  });

  it('keeps save_only, turn_only and ephemeral_24h traces out of every milestone', () => {
    const privateTrace = (id: string, at: string, title: string, overrides: Partial<FirstWeekTrace> = {}) =>
      trace({ id, at, title, outcome: 'incorrect', ...overrides });
    const result = arcFor(2, [
      privateTrace('storage-only', '2026-12-08T22:10:00.000Z', '仅存储撤回错题', { purpose: ['storage'] }),
      privateTrace('save-only', '2026-12-08T22:00:00.000Z', '仅保存错题', { privacyPreset: 'save_only' }),
      privateTrace('turn-only', '2026-12-08T21:30:00.000Z', '仅本轮错题', { purpose: ['storage', 'teaching', 'turn-only'] }),
      privateTrace('turn-scoped', '2026-12-08T21:00:00.000Z', '单回合错题', { purpose: ['storage', 'teaching', 'turn-only:t1'] }),
      privateTrace('ephemeral', '2026-12-08T20:00:00.000Z', '临时错题', { privacyPreset: 'ephemeral_24h', format: 'visual' }),
      trace({ id: 'public', at: '2026-12-08T19:00:00.000Z', title: '公开错题', conceptTitle: '公开错题', outcome: 'incorrect' }),
    ]);
    if (!result.active || !result.day2) throw new Error('expected day 2');
    expect(result.day2.memoryReason).toContain('公开错题');
    expect(result.day2.memoryReason).not.toMatch(/仅存储|仅保存|仅本轮|单回合|临时|save_only|turn_only|ephemeral/u);
  });

  it('Day 4 computes the rhythm only from authorized traces', () => {
    const result = arcFor(3, [
      trace({ id: 'private', at: '2026-12-06T03:00:00.000Z', title: '私密午后', minutes: 90, format: 'lecture', privacyPreset: 'save_only' }),
      trace({ id: 'public-1', at: '2026-12-06T21:00:00.000Z', title: '晚间一', minutes: 20, format: 'visual' }),
      trace({ id: 'public-2', at: '2026-12-07T21:20:00.000Z', title: '晚间二', minutes: 20, format: 'visual' }),
    ]);
    if (!result.active || !result.day4) throw new Error('expected day 4');
    expect(result.day4.rhythm).toEqual({ window: '晚上 9 点后', minutes: 20, inclination: '先看图解再练' });
    expect(result.day4.quietLine).not.toContain('私密');
  });

  it('Day 7 ignores private traces even when they form an earlier struggle and later win', () => {
    const result = arcFor(6, [
      trace({
        id: 'p1', at: '2026-12-03T20:00:00.000Z', title: '私密错题', conceptId: 'c-priv',
        outcome: 'incorrect', privacyPreset: 'save_only',
      }),
      trace({
        id: 'p2', at: '2026-12-07T20:00:00.000Z', title: '私密错题', conceptId: 'c-priv',
        outcome: 'correct', purpose: ['storage', 'turn-only:t2'],
      }),
    ]);
    expect(result).toEqual({ active: true, accountAgeDays: 6, day2: null, day4: null, day7: null });
  });
});

describe('planToday first-week Day 2 wiring', () => {
  const candidate = (id: string, title: string, topic: string): PlanCandidate => ({
    id,
    title,
    topic,
    kind: 'review',
    minutes: 5,
    durationBasis: '固定估时',
    input: 'tap',
    open: { kind: 'activity', id: `01ARZ3NDEKTSV4RRFFQ69G5FA${id === 'arc' ? '4' : '5'}`, rev: 1 },
    reason: '候选理由',
    evidence: [id],
    delayImpact: '推迟后本周仍有时间。',
  });

  it('puts the concrete memory reason on the matching top-card candidate', () => {
    const arc = arcFor(1, [
      trace({
        id: 'attempt:q1',
        at: '2026-12-08T21:00:00.000Z',
        title: '楞次定律方向',
        conceptTitle: '楞次定律方向',
        outcome: 'incorrect',
        minutes: 3,
      }),
    ]);
    const plan = planToday({
      now: NOW,
      timeZone: TIME_ZONE,
      constraints: { budget_min: 30, locks: [], deadlines: [] },
      includeBuiltinPacks: false,
      firstWeekArc: arc,
      candidates: [candidate('other', '常规复习', '其他主题'), candidate('arc', '楞次定律方向 · 同类题', '楞次定律方向')],
    });
    expect(plan.firstWeekArc).toMatchObject({ active: true });
    expect(plan.items[0]?.candidate.id).toBe('arc');
    expect(plan.items[0]?.why[0]).toContain('昨天你花 3 分钟弄通了「楞次定律方向」');
  });

  it('falls back to the first card when no candidate matches the remembered concept', () => {
    const plan = planToday({
      now: NOW,
      timeZone: TIME_ZONE,
      constraints: { budget_min: 30, locks: [], deadlines: [] },
      includeBuiltinPacks: false,
      firstWeekArc: arcFor(1, [
        trace({
          id: 'attempt:q1',
          at: '2026-12-08T21:00:00.000Z',
          title: '楞次定律方向',
          conceptTitle: '楞次定律方向',
          outcome: 'incorrect',
        }),
      ]),
      candidates: [candidate('other', '常规复习', '其他主题')],
    });
    expect(plan.items[0]?.why[0]).toContain('楞次定律方向');
    expect(plan.firstWeekArc).toMatchObject({ active: true });
  });

  it('Day 4 adapts default budget and reading/lesson preference, and standard_rhythm reverts both', () => {
    const arc = arcFor(4, [
      trace({ id: 'd0', at: '2026-12-05T21:10:00.000Z', title: '图解', minutes: 20, format: 'visual', outcome: 'correct' }),
      trace({ id: 'd1', at: '2026-12-06T21:20:00.000Z', title: '图解二', minutes: 20, format: 'visual', outcome: 'correct' }),
    ]);
    const readingCandidate: PlanCandidate = {
      ...candidate('visual-lesson', '楞次定律图解讲义', '图解'),
      kind: 'lesson',
      minutes: 10,
      open: { kind: 'material', id: '01ARZ3NDEKTSV4RRFFQ69G5FB1', rev: 1 },
    };
    const practiceCandidate: PlanCandidate = {
      ...candidate('plain-review', '电磁学练习', '练习'),
      kind: 'review',
      minutes: 10,
      open: { kind: 'activity', id: '01ARZ3NDEKTSV4RRFFQ69G5FB2', rev: 1 },
    };
    const adapted = planToday({
      now: NOW,
      timeZone: TIME_ZONE,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      includeBuiltinPacks: false,
      firstWeekArc: arc,
      candidates: [practiceCandidate, readingCandidate],
    });
    expect(adapted.budgetMinutes).toBe(20);
    expect(adapted.budgetBasis).toContain('按前三天节律');
    expect(adapted.items).toHaveLength(2);
    expect(adapted.items[0]?.candidate.id).toBe('visual-lesson');
    expect(adapted.items[0]?.why.some(line => line.includes('先看图解再练'))).toBe(true);

    const standard = planToday({
      now: NOW,
      timeZone: TIME_ZONE,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      rules: [{ kind: 'standard_rhythm', date: '2026-12-09' }],
      includeBuiltinPacks: false,
      firstWeekArc: arc,
      candidates: [practiceCandidate, readingCandidate],
    });
    expect(standard.budgetMinutes).toBe(15);
    expect(standard.budgetBasis).toBe('先排 15 分钟');
    expect(standard.items[0]?.candidate.id).toBe('plain-review');
    expect(standard.items.every(item => !item.why.some(line => line.includes('先看图解再练')))).toBe(true);
  });
});
