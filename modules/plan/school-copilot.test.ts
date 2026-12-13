import { readFileSync } from 'node:fs';
import type { AssembledLearnerContext } from '@mangekyo/kernel';
import { describe, expect, it } from 'vitest';
import { buildLongBreakReentryPlan } from './views/exam-pacing-and-reentry.ts';
import { buildCommuteAudioBriefing, buildPocketCheatSheetData, renderPocketCheatSheetHtml,
  verbalizeToSpokenChinese } from './views/offline-deliverables.ts';
import ruleFact from './facts/rule.ts';
import {
  applyRoamMode,
  buildDignifiedSignOff,
  buildHomeworkTriage,
  buildPreClassHook,
  evaluateFrictionSignal,
  parseStormDeclaration,
} from './views/school-copilot.ts';
import { extractTodaySignalsFromC5, filterCandidatesByC5Refusals, parseRestWeekdays } from './views/today-c5-signals.ts';
import { projectTodayCopilotExtras } from './views/today-extras.ts';
import { planToday } from './derivers/today/schedule.ts';
import type { PlanCandidate } from './views/today.ts';

const cand = (overrides: Partial<PlanCandidate> & { id: string; title: string; topic: string }): PlanCandidate => ({
  kind: 'review', minutes: 10, durationBasis: '估算', input: 'write',
  open: { kind: 'activity', id: overrides.id, rev: 1 }, reason: '复习',
  evidence: ['ev-1'], delayImpact: '延后', ...overrides,
});

describe('Today C5 direct read, psychological safety & school co-pilot', () => {
  it('extracts B0/B2/B3/B6 structured signals at 0 tokens and filters C5 refusals', () => {
    const assembled: AssembledLearnerContext = {
      version: 1,
      surface: 'today',
      privacyProfile: 'standard',
      totalEstimatedTokens: 0,
      witnesses: [],
      omissions: [],
      staleFallbackUsed: false,
      watermark: [],
      digest: 'd1',
      blocks: [
        {
          id: 'B0',
          cache: 'dynamic',
          provenance: 'learner_declared',
          renderedText: '',
          estimatedTokens: 0,
          items: [{ text: '不要推有机化学和立体几何', sourceLabel: '明确拒绝边界', surfacesVisible: ['today'] }],
        },
        {
          id: 'B2',
          cache: 'dynamic',
          provenance: 'learner_declared',
          renderedText: '',
          estimatedTokens: 0,
          items: [{ text: '通勤优先音频听学，晚上9点后收工，偏好只听不考', sourceLabel: '学习偏好', surfacesVisible: ['today'] }],
        },
        {
          id: 'B3',
          cache: 'dynamic',
          provenance: 'learner_declared',
          renderedText: '',
          estimatedTokens: 0,
          items: [
            { text: '高二物理力学期中', sourceLabel: '学习目标', surfacesVisible: ['today'] },
            { text: '受力分析：必考正交分解', sourceLabel: '考纲与评分规则', surfacesVisible: ['today'] },
          ],
        },
        {
          id: 'B6',
          cache: 'dynamic',
          provenance: 'system_inferred',
          renderedText: '',
          estimatedTokens: 0,
          items: [
            { factId: 'mc1', text: '受力分析漏画摩擦力方向', sourceLabel: '错因结晶', surfacesVisible: ['today'] },
            { text: '单次专注40分钟后效率下降且有疲惫信号', sourceLabel: '认知假设', surfacesVisible: ['today'] },
          ],
        },
      ],
    };
    const sig = extractTodaySignalsFromC5(assembled);
    expect(sig.totalEstimatedTokens).toBe(0);
    expect(sig.carePaused).toBe(false);
    expect(sig.refusedTopics).toContain('有机化学');
    expect(sig.preferredFormat).toBe('audio');
    expect(sig.preferRoam).toBe(true);
    expect(sig.eveningCutoffHour).toBe(21);
    expect(sig.optimalStopMinutes).toBe(40);
    expect(sig.fatigue).toBeNull();
    expect(sig.mistakeCrystals).toEqual([{ factId: 'mc1', rule: '受力分析漏画摩擦力方向' }]);
    const filtered = filterCandidatesByC5Refusals([cand({ id: 'a', title: '有机化学入门', topic: '有机化学' }),
      cand({ id: 'b', title: '受力分析', topic: '受力分析' })], sig);
    expect(filtered.map((c) => c.id)).toEqual(['b']);
  });

  it('ignores fatigue in B2 preferences and plan rules, and in B6 mistake notes', () => {
    const source = readFileSync(new URL('./views/today-c5-signals.ts', import.meta.url), 'utf8');
    expect(source).not.toContain('FATIGUE_RE');
    const assembled: AssembledLearnerContext = {
      version: 1, surface: 'today', privacyProfile: 'standard', totalEstimatedTokens: 0,
      witnesses: [], omissions: [], staleFallbackUsed: false, watermark: [], digest: 'fatigue-regression',
      blocks: [
        {
          id: 'B2', cache: 'dynamic', provenance: 'learner_declared', renderedText: '', estimatedTokens: 0,
          items: [
            { text: '我最近很累', sourceLabel: '学习偏好', surfacesVisible: ['today'] },
            { text: '最近有点疲惫', sourceLabel: '计划规则', surfacesVisible: ['today'] },
          ],
        },
        {
          id: 'B6', cache: 'dynamic', provenance: 'system_inferred', renderedText: '', estimatedTokens: 0,
          items: [{ text: 'fatigue', sourceLabel: '错因结晶', surfacesVisible: ['today'] }],
        },
      ],
    };
    const { fatigue, optimalStopMinutes } = extractTodaySignalsFromC5(assembled);
    expect(fatigue).toBeNull();
    expect(buildDignifiedSignOff({
      now: '2026-12-05T08:00:00Z', timeZone: 'Asia/Shanghai', completedTitles: ['正交分解'],
      remainingCount: 1, fatigue, optimalStopMinutes,
    })).toMatchObject({ trigger: 'none', visible: false });
  });

  describe('fatigue sign-off', () => {
    const input = {
      now: '2026-12-05T08:00:00Z', timeZone: 'Asia/Shanghai', completedTitles: ['正交分解'], remainingCount: 1,
    };
    const clearLine = '今天完成了 1 项（正交分解），辛苦啦。';
    const parkedLine = '剩下的 1 项已顺延到明晚，现在合上书就是最好的节奏。';

    it('explains rushing, slowing, and an ordinary time limit with the same parking line', () => {
      expect(buildDignifiedSignOff({ ...input, fatigue: { kind: 'rush' } })).toEqual({
        visible: true, trigger: 'optimal_stop_fatigue_rush', bankedCount: 1, parkedCount: 1,
        line1: '刚才连着 3 题都是一两秒内答的、都没对——先停一下，比再刷两题管用。',
        line2: parkedLine, hintLine: '下次先在心里过一遍再答',
      });
      expect(buildDignifiedSignOff({ ...input, fatigue: { kind: 'slow' } })).toEqual({
        visible: true, trigger: 'optimal_stop_fatigue_slow', bankedCount: 1, parkedCount: 1,
        line1: '后半段每题花的时间是前面的近两倍，错了 2 题——今天到这儿，剩下的明天更快。',
        line2: parkedLine,
      });
      expect(buildDignifiedSignOff({ ...input, fatigue: null, minutesCompleted: 40, optimalStopMinutes: 40 })).toEqual({
        visible: true, trigger: 'optimal_stop_clear', bankedCount: 1, parkedCount: 1, line1: clearLine, line2: parkedLine,
      });
      expect(buildDignifiedSignOff({ ...input, fatigue: { kind: 'rush' }, minutesCompleted: 40, optimalStopMinutes: 40 })).toEqual({
        visible: true, trigger: 'optimal_stop_clear', bankedCount: 1, parkedCount: 1, line1: clearLine, line2: parkedLine,
      });
      expect(buildDignifiedSignOff({
        ...input, fatigue: { kind: 'rush' }, completedTitles: [],
      })).toMatchObject({ trigger: 'none', visible: false });
    });

    it.each(['calmShieldActive', 'carePaused'] as const)('uses the calm copy under %s', guard => {
      for (const kind of ['rush', 'slow'] as const) {
        const card = buildDignifiedSignOff({ ...input, fatigue: { kind }, [guard]: true });
        expect(card).toEqual({
          visible: true, trigger: 'optimal_stop_clear', bankedCount: 1, parkedCount: 1, line1: clearLine, line2: parkedLine,
        });
        expect(`${card.line1}${card.line2}`).not.toMatch(/一两秒内答|两倍|[%％]|评分|专注度/);
      }
    });

    it('applies the exam guard in the Today projection using the local exam date', () => {
      const context: AssembledLearnerContext = {
        version: 1, surface: 'today', privacyProfile: 'standard', totalEstimatedTokens: 0, blocks: [],
        witnesses: [], omissions: [], staleFallbackUsed: false, watermark: [], digest: 'exam-signoff',
      };
      const day = '2026-12-05';
      const base = {
        now: input.now, timeZone: input.timeZone, day,
        c5Signals: { ...extractTodaySignalsFromC5(context), fatigue: { kind: 'rush' } as const },
        protectedItems: [{ title: '正交分解', state: 'completed', date: day, minutes: 10 }],
        items: [{ candidate: { topic: '受力分析' } }],
      };
      const projectExam = (date: string) => projectTodayCopilotExtras({
        ...base, rules: [{ id: 'exam', rev: 1, data: { kind: 'exam', date, scope: [], weights: [] } }],
      }).signOffCard;
      expect(projectExam('2026-12-07')).toMatchObject({ trigger: 'optimal_stop_clear', line1: clearLine, line2: parkedLine });
      expect(projectExam('2026-12-08').trigger).toBe('optimal_stop_fatigue_rush');
      expect(projectTodayCopilotExtras({ ...base, rules: [], calmShieldActive: true }).signOffCard).toMatchObject({
        trigger: 'optimal_stop_clear', line1: clearLine, line2: parkedLine,
      });
    });
  });

  it('de-interrogates long-break return, supports roam & storm rules, and keeps optional probe opt-in', () => {
    expect(ruleFact.schema.parse({ kind: 'roam', date: '2026-12-05' })).toEqual({ kind: 'roam', date: '2026-12-05' });
    expect(ruleFact.schema.parse({ kind: 'storm', date: '2026-12-05', until: '2026-12-06', note: '两张数学卷',
      severity: 'overload' })).toMatchObject({ kind: 'storm', severity: 'overload' });
    const reentry = buildLongBreakReentryPlan({ inactiveDays: 25,
      concepts: [{ conceptId: 'c1', title: '力学', retentionProbability: 0.4 }] });
    expect(reentry.headline).toBe('欢迎回来，按今天的状态接着走就行');
    expect(reentry.reassuranceMessage).toContain('花 2 分钟翻翻自己的教材');

    const review = cand({ id: 'r1', title: '牛顿定律回顾', topic: '力学', kind: 'review' });
    const probe = cand({ id: 'p1', title: '电磁感应摸底', topic: '电磁', kind: 'probe', minutes: 3, information: 0.9 });
    const lesson = cand({ id: 'l1', title: '力学音频串讲', topic: '力学', kind: 'lesson',
      input: 'voice', open: { kind: 'material', id: 'm1', rev: 1 } });
    const base = { now: '2026-12-05T08:00:00.000Z', timeZone: 'UTC', lastOpenedAt: '2026-11-01T08:00:00.000Z',
      constraints: { budget_min: 30, locks: [], deadlines: [] }, includeBuiltinPacks: false, candidates: [review, probe, lesson] };

    const gentle = planToday(base);
    expect(gentle.returning).toBe(true);
    expect(gentle.items.some((i) => i.candidate.id === 'r1' || i.candidate.id === 'l1')).toBe(true);

    const optInProbe = planToday({ ...base, explicitProbeOptIn: true });
    expect(optInProbe.items.map((i) => i.candidate.id)).toEqual(['p1']);

    const roamed = planToday({ ...base, rules: [{ kind: 'roam', date: '2026-12-05' }] });
    expect(roamed.items.every((i) => i.candidate.kind !== 'probe' && i.candidate.kind !== 'exam')).toBe(true);
    expect(roamed.items[0]?.candidate.id).toBe('l1');
    expect(applyRoamMode([review, probe, lesson], true).excludedCount).toBe(1);

    const stormed = planToday({ ...base, rules: [parseStormDeclaration('今天数学两张卷子，缺了一节物理', '2026-12-05').rule] });
    expect(stormed.budgetMinutes).toBe(0);
    expect(stormed.items).toHaveLength(0);
    const protectedDay = planToday({ ...base, rules: [
      { kind: 'lock', activityId: lesson.id, date: '2026-12-05' },
      parseStormDeclaration('今天作业太多', '2026-12-05').rule,
      { kind: 'schoolwork', date: '2026-12-05', topic: lesson.topic, minutes: 20 },
    ] });
    expect(protectedDay.protectedItems.map(item => item.id)).toContain(lesson.id);
  });

  it('已记录的校内作业免除当天同主题的可选复习，保留锁定项，撤回后可重新入选', () => {
    const duplicate = cand({ id: 'more', title: '课外再练', topic: '代数', retention: 0.5 });
    const base = {
      now: '2026-12-05T08:00:00.000Z', timeZone: 'UTC', constraints: { budget_min: 60, locks: [], deadlines: [] },
      includeBuiltinPacks: false, candidates: [duplicate],
    };
    const rule = buildHomeworkTriage({ day: '2026-12-05', topic: '代数', minutes: 5 }).writeOffRule;
    const plan = planToday({ ...base, rules: [rule] });
    expect(plan.schoolMinutes).toBe(5);
    expect(plan.items.map(it => it.candidate.id)).not.toContain('more');
    expect(planToday({ ...base, rules: [rule, {
      kind: 'lock', activityId: duplicate.id, date: '2026-12-05',
    }] }).protectedItems.map(it => it.id)).toContain('more');
    expect(planToday({ ...base, rules: [] }).items.map(it => it.candidate.id)).toContain('more');
    expect(planToday({ ...base, now: '2026-12-06T08:00:00.000Z', rules: [rule] }).items.map(it => it.candidate.id)).toContain('more');
    const due = planToday({
      ...base, rules: [rule], constraints: { ...base.constraints, deadlines: [{ ref: 'more', at: '2026-12-05T19:00:00.000Z' }] },
    });
    expect(due.items.map(it => it.candidate.id)).toContain('more');
  });

  it('triggers local-only friction circuit-breaker, 2-line sign-off, pre-class hook, homework triage & storm parser', () => {
    const friction = evaluateFrictionSignal({ consecutiveErrors: 2, medianDurationMs: 20_000, recentAttemptDurationsMs: [6_000] });
    expect(friction).toMatchObject({ triggered: true, action: 'handoff_halfway', stopAddingQuestions: true, persistedToMastery: false });
    expect(evaluateFrictionSignal({ consecutiveErrors: 1, medianDurationMs: 20_000,
      recentAttemptDurationsMs: [18_000] }).triggered).toBe(false);

    const signOff = buildDignifiedSignOff({ now: '2026-12-05T13:30:00.000Z',
      timeZone: 'Asia/Shanghai', completedTitles: ['力学受力分析', '能量守恒'], remainingCount: 1 });
    expect(signOff).toMatchObject({ visible: true, trigger: 'late_evening', bankedCount: 2, parkedCount: 1 });
    expect(signOff.line1).toContain('2 项');
    expect(signOff.line2).toContain('1 项');

    const hook = buildPreClassHook({
      schoolPulse: {
        methodVersion: 'plan/school-pulse@1',
        activeChapterId: 'ch-3',
        nextChapterId: 'ch-4',
        autoRelievedChapterIds: [],
        relievedChapters: [],
        lookaheadPaving: [
          {
            conceptId: 'c1',
            label: '正交分解',
            upcomingChapterId: 'ch-4',
            upcomingChapterLabel: '斜面动力学',
            leadWindow: '48h_to_7d',
            reason: '',
          },
        ],
      },
      mistakeCrystals: [{ factId: 'mc1', rule: '斜面摩擦力方向判断遗漏相对运动趋势' }],
    });
    expect(hook?.durationSec).toBe(90);
    expect(hook?.bullets).toHaveLength(2);
    expect(hook?.bullets[1]?.kind).toBe('trap');

    const triage = buildHomeworkTriage({ day: '2026-12-05', topic: '圆周运动', minutes: 40, stuckPrompt: '向心力列式卡住' });
    expect(triage.writeOffRule).toEqual({ kind: 'schoolwork', date: '2026-12-05', topic: '圆周运动', minutes: 40 });
    expect(triage.writeOffSummary).toBe('已记录今日校内作业「圆周运动」（40 分钟），今天不用额外练习这个主题，锁定项、订正和到期任务仍保留。');
    expect(triage.unstuckTrigger.spoilerProtected).toBe(true);

    const storm = parseStormDeclaration('今天数学两张卷子，缺了一节物理', '2026-12-05');
    expect(storm).toMatchObject({ severity: 'missed_class', date: '2026-12-05', until: '2026-12-06', relievedExtraMinutes: true });
  });

  it('builds 1-page A4 tri-fold pocket cheat-sheet HTML and zero-LaTeX 5-min commute audio', () => {
    const sheet = buildPocketCheatSheetData({
      day: '2026-12-05', goalText: '物理期中',
      mistakeCrystals: Array.from({ length: 5 }, (_, i) => ({ factId: `m${i}`, rule: `规则 ${i}` })),
      weakConcepts: [{ id: 'c1', title: '动量守恒' }],
      playbookTips: ['先画受力图再列方程'],
    });
    expect(sheet.panels).toHaveLength(3);
    expect(sheet.panels[0].items).toHaveLength(3);
    expect(sheet.totalItems).toBeLessThanOrEqual(9);
    const html = renderPocketCheatSheetHtml(sheet);
    expect(html).toContain('@page { size: A4 landscape; margin: 6mm; }');
    expect(html).toContain('border-right: 1px dashed');
    expect(html).toContain('<link rel="icon" href="data:," />');
    expect(html).toContain('@media print { .screen-only { display: none; } }');
    expect(html).toContain('按 ⌘P / Ctrl+P 打印为 A4 横向三折口袋卡');
    expect(html).not.toContain('<script');

    const spoken = verbalizeToSpokenChinese('由 $$\\frac{\\sqrt{v^2 - v_0^2}}{2a} \\leq \\Delta x$$ 得 $\\theta \\approx \\pi$');
    expect(spoken).not.toMatch(/[$\\^{}]/);
    expect(spoken).toContain('分之');
    expect(spoken).toContain('根号');
    expect(spoken).toContain('平方');
    expect(verbalizeToSpokenChinese("$f'(x)$ 与 $f''(x)$")).toContain('f 的一阶导数');
    expect(verbalizeToSpokenChinese("$f'(x)$ 与 $f''(x)$")).toContain('f 的二阶导数');
    expect(verbalizeToSpokenChinese('$10^{-3}$')).toContain('10 的负 3 次方');

    const audio=buildCommuteAudioBriefing({day:'2026-12-05',goalText:'物理期中',mistakeCrystals:[{factId:'m1',
      rule:'注意 $\\Delta E = \\frac{1}{2}mv^2$'}],weakTopics:[{id:'c1',title:'牛顿第二定律'}],});
    expect(audio.segments.map((s) => s.segmentId).some((id) => id.endsWith(':seg-intro'))).toBe(true);
    expect(audio.segments.map((s) => s.segmentId).some((id) => id.endsWith(':seg-closing'))).toBe(true);
    // Episode-scoped ids: two different days never share a segment id, so yesterday's bookmarks can't drift.
    const other=buildCommuteAudioBriefing({day:'2026-12-06',goalText:'物理期中',mistakeCrystals:[{factId:'m1',
      rule:'注意 $\\Delta E = \\frac{1}{2}mv^2$'}],weakTopics:[{id:'c1',title:'牛顿第二定律'}],});
    expect(other.segments.map((s) => s.segmentId)).not.toEqual(audio.segments.map((s) => s.segmentId));
    expect(audio.segments.every((s) => !/[$\\^{}]/.test(s.spokenText))).toBe(true);
    expect(audio.mediaSession.bookmarkActionLabel).toBe('记一下这里');
  });

  it('MAN-73 honors recurring rest-day directives from C5 B0/B2 inside planToday without polluting topic refusals', () => {
    expect(parseRestWeekdays('每周六彻底休息，不要排任何学习任务')).toEqual([6]);
    expect(parseRestWeekdays('周末放假不学习')).toEqual([0, 6]);
    expect(parseRestWeekdays('周六不休息，照常学习')).toEqual([]);

    const assembled: AssembledLearnerContext = {
      version: 1, surface: 'today', privacyProfile: 'standard', totalEstimatedTokens: 0, witnesses: [], omissions: [],
      staleFallbackUsed: false, watermark: [], digest: 'd-rest',
      blocks: [
        {
          id: 'B0', cache: 'dynamic', provenance: 'learner_declared', renderedText: '', estimatedTokens: 0,
          items: [{ text: '每周六彻底休息，不要排任何学习任务', sourceLabel: '明确拒绝边界', surfacesVisible: ['today'] }],
        },
      ],
    };
    const c5Signals = extractTodaySignalsFromC5(assembled);
    expect(c5Signals.restWeekdays).toEqual([6]);
    expect(c5Signals.refusedTopics).toEqual([]);

    const candidates = [cand({ id: 'r1', title: '受力分析', topic: '力学' })];
    // 2026-12-05 is Saturday (UTC day 6); 2026-12-06 is Sunday (UTC day 0)
    const sat = planToday({
      now: '2026-12-05T08:00:00.000Z', timeZone: 'UTC', includeBuiltinPacks: false,
      constraints: { budget_min: 30, locks: [], deadlines: [] }, candidates, c5Signals,
    });
    expect(sat.resting).toBe(true);
    expect(sat.budgetMinutes).toBe(0);
    expect(sat.items).toEqual([]);
    expect(sat.budgetBasis).toContain('每周六彻底休息');

    const sun = planToday({
      now: '2026-12-06T08:00:00.000Z', timeZone: 'UTC', includeBuiltinPacks: false,
      constraints: { budget_min: 30, locks: [], deadlines: [] }, candidates, c5Signals,
    });
    expect(sun.resting).toBe(false);
    expect(sun.items).toHaveLength(1);
  });

  it('greets by real time-of-day and states the real duration instead of hard-coded 五分钟', () => {
    const evening = buildCommuteAudioBriefing({
      day: '2026-12-05', now: '2026-12-05T11:40:00.000Z', timeZone: 'Asia/Shanghai',
      goalText: '物理期中', mistakeCrystals: [{ factId: 'm1', rule: '受力分析漏画摩擦力方向' }],
    });
    const intro = evening.segments.find(s => s.kind === 'intro')!;
    const closing = evening.segments.find(s => s.kind === 'closing')!;
    // 19:40 in Shanghai must never open with 早上好.
    expect(intro.spokenText.startsWith('晚上好')).toBe(true);
    expect(intro.spokenText).not.toContain('早上好');
    const minutes = Math.max(2, Math.round(evening.totalEstimatedSec / 60));
    expect(intro.spokenText).toContain(`大约 ${minutes} 分钟`);
    expect(closing.spokenText).toContain(`${minutes} 分钟通勤串讲`);
    expect(evening.mediaSession.title).toContain(`${minutes} 分钟通勤串讲`);
    expect(intro.spokenText).not.toContain('五分钟');
    // Without a clock there is no fabricated greeting at all.
    const clockless = buildCommuteAudioBriefing({ day: '2026-12-05', goalText: '物理期中' });
    expect(clockless.segments.find(s => s.kind === 'intro')!.spokenText.startsWith('今天只听不考')).toBe(true);
    const morning = buildCommuteAudioBriefing({
      day: '2026-12-05', now: '2026-12-05T01:30:00.000Z', timeZone: 'Asia/Shanghai', goalText: '物理期中',
    });
    expect(morning.segments.find(s => s.kind === 'intro')!.spokenText.startsWith('早上好')).toBe(true);
  });

  it('suppresses the evening sign-off on an empty library and hides the pre-class hook without real content', () => {
    const emptyLate = buildDignifiedSignOff({
      now: '2026-12-05T13:30:00.000Z', timeZone: 'Asia/Shanghai', completedTitles: [], remainingCount: 0,
    });
    expect(emptyLate).toMatchObject({ visible: false, trigger: 'none' });
    const stillActive = buildDignifiedSignOff({
      now: '2026-12-05T13:30:00.000Z', timeZone: 'Asia/Shanghai', completedTitles: [], remainingCount: 2,
    });
    expect(stillActive).toMatchObject({ visible: true, trigger: 'late_evening' });

    expect(buildPreClassHook({ mistakeCrystals: [] })).toBeNull();
    const crystalOnly = buildPreClassHook({
      activeTopic: '第1周物化技随堂小练', mistakeCrystals: [{ factId: 'm1', rule: '受力分析漏画摩擦力方向' }],
    });
    expect(crystalOnly?.bullets).toHaveLength(1);
    expect(crystalOnly?.bullets[0]?.kind).toBe('trap');
    expect(crystalOnly?.headline).toContain('0 个转折点');
    // Paper titles must never be stuffed into fabricated 老师引入 template sentences.
    expect(JSON.stringify(crystalOnly)).not.toContain('老师引入');
    expect(buildPreClassHook({ activeTopic: '第1周物化技随堂小练', mistakeCrystals: [] })).toBeNull();
  });
});
