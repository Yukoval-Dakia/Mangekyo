import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { offlinePackCacheKey, offlinePaperCacheKey } from '../offline/client-store.ts';
import type { Overview } from '../memorize/api';
import { summarizeTodayMemorize } from '../memorize/session-model';
import { partitionOfflineEntries } from './today-plan.ts';
import type { ScheduledEntry } from './today-types.ts';
import {
  classifyExamLossScopes,
  FocusTaskCard,
  OfflinePackCard,
  pickLighterAlternative,
  PostExamRecoveryCard,
  ReadyMemorizeItem,
  ReadyTaskItem,
  TodayArrangementPanel,
  TodayEmptyStart,
  TodayReentryCard,
  TomorrowWarmupCard,
} from './TodayTasks.tsx';

it('MAN-170 复习卡按回执显示纯文本注脚，缺省与非复习任务无注脚', () => {
  const entry: ScheduledEntry = {
    candidate: { id: 'target', kind: 'review', title: '极限练习', topic: '极限', open: null, reason: '', minutes: 3 },
    isProtected: false, why: [], actions: [],
  };
  const props = { mode: 'any' as const, duration: undefined, issuingConceptId: '', onStartConceptPractice: () => {} };
  const remembered = '你 3 周前忘了这部分，一周前自己想起来了——今天再确认一次';
  const partial = '你 3 周前在这部分卡住过，一周前自己想起来了——今天再确认一次';
  for (const [Card, text] of [[FocusTaskCard, remembered], [ReadyTaskItem, partial]] as const) {
    const render = (value: ScheduledEntry) => renderToStaticMarkup(createElement(Card, { entry: value, ...props }));
    expect(render({ ...entry, recoveryRhythm: text })).toContain(`<p class="tv2-focus-why">${text}</p>`);
    expect(render(entry)).not.toContain('自己想起来了');
    expect(render({ ...entry, recoveryRhythm: text, candidate: { ...entry.candidate, kind: 'probe' } }))
      .not.toContain('自己想起来了');
    expect(text).not.toMatch(/[%％]|排名|连续|打卡|落后/u);
  }
  expect(partial).not.toContain('忘了');
});

describe('TodayTasks warmup, exam loss attribution, offline pack, and exam rules', () => {
  it('单题放行不进入考试范围或缺省归因', () => {
    const entries = [{ scopeId: 'question:abc', tier: 'parked' as const }];
    for (const scopes of [[], entries]) {
      expect(classifyExamLossScopes(scopes, entries)).toMatchObject({ plannedConcessions: [], unexpectedGaps: [] });
    }
  });

  it('classifies capped/parked scopes as guilt-free planned concessions vs core/focus as unexpected gaps', () => {
    const result = classifyExamLossScopes(
      [
        { scopeId: 'conic-last', label: '圆锥压轴' },
        { scopeId: 'func-mono', label: '函数单调性' },
        { scopeId: 'opt-proof', label: '竞赛选做' },
      ],
      [
        { scopeId: 'conic-last', tier: 'capped', capBoundary: '只拿前 4 分' },
        { scopeId: 'func-mono', tier: 'core' },
        { scopeId: 'opt-proof', tier: 'parked', revisitCondition: '暑假复议' },
      ],
    );
    expect(result.plannedConcessions.map(i => [i.scopeId, i.guiltFree, i.label])).toEqual([
      ['conic-last', true, '计划内取舍'],
      ['opt-proof', true, '计划内取舍'],
    ]);
    expect(result.unexpectedGaps.map(i => [i.scopeId, i.guiltFree, i.label])).toEqual([
      ['func-mono', false, '值得回看的失分点'],
    ]);
  });

  it('renders TomorrowWarmupCard, PostExamRecoveryCard, OfflinePackCard, and exam schedule row cleanly', () => {
    const warmupHtml = renderToStaticMarkup(
      createElement(TomorrowWarmupCard, {
        warmup: {
          day: '2026-12-04',
          timeZone: 'Asia/Shanghai',
          state: 'suggested',
          activityId: 'w1',
          title: '三分钟定义域快检',
          minutes: 3,
          open: { kind: 'activity', id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', rev: 1 },
        },
        locked: false,
        canUnlock: false,
        onLock: () => {},
        onDismiss: () => {},
      }),
    );
    expect(warmupHtml).toContain('明早 3 分钟开场');
    expect(warmupHtml).toContain('三分钟定义域快检');
    expect(warmupHtml).toContain('锁为明早开场');

    const postExamHtml = renderToStaticMarkup(
      createElement(PostExamRecoveryCard, {
        originalHref: '/materials/saved/m1',
        correction: { title: '物理卷订正', href: '/papers/p1?item=q1' },
        offline: false,
        plannedConcessions: [
          { scopeId: 'conic', scopeLabel: '圆锥压轴', attribution: 'planned_concession', guiltFree: true, label: '计划内取舍' },
        ],
        unexpectedGaps: [
          { scopeId: 'func', scopeLabel: '函数单调性', attribution: 'unexpected_gap', guiltFree: false, label: '值得回看的失分点' },
        ],
        onOpenCorrection: () => {},
      }),
    );
    expect(postExamHtml).toContain('计划内取舍');
    expect(postExamHtml).toContain('值得回看的失分点');
    expect(postExamHtml).toContain('圆锥压轴');
    expect(postExamHtml).toContain('函数单调性');

    const packHtml = renderToStaticMarkup(
      createElement(OfflinePackCard, {
        pack: { id: 'pack/reading', rev: 1, source: '内置包', title: '读一条借阅规则', prompt: '周三下午可做什么？', choices: ['还书', '借书'] },
        submitting: false,
        result: null,
        onSubmit: () => {},
        onClose: () => {},
      }),
    );
    expect(packHtml).toContain('读一条借阅规则');
    expect(packHtml).toContain('提交检查');

    const arrangeHtml = renderToStaticMarkup(
      createElement(TodayArrangementPanel, {
        day: '2026-12-03',
        summary: '调整今日安排',
        locks: [],
        exams: [{ id: 'e1', rev: 1, data: { kind: 'exam', date: '2026-12-10', title: '期末数学' } as never }],
        tasksById: new Map(),
        adjustableEntries: [
          {
            candidate: {
              kind: 'exam', id: 'heavy-task', title: '物理大题压轴', minutes: 25, topic: '物理',
              open: { kind: 'activity', id: 'P1', rev: 1 }, reason: '进阶训练',
            },
            why: [], actions: ['defer', 'replace'],
          },
        ],
        alternateChoices: [
          {
            kind: 'review', id: 'alt-heavy', title: '电磁综合 20 分', minutes: 20, topic: '物理',
            open: { kind: 'activity', id: 'P2', rev: 1 }, reason: '备选',
          },
          {
            kind: 'review', id: 'alt-light', title: '受力三分钟快检', minutes: 3, topic: '物理',
            open: { kind: 'pack', id: 'pack/mech', rev: 1 }, reason: '低负荷',
          },
        ],
        planActions: ['rest'],
        locked: false,
        defaultOpen: true,
        onApplyRule: () => {},
        onPromptExamSchedule: () => {},
      }),
    );
    expect(arrangeHtml).toContain('期末数学');
    expect(arrangeHtml).toContain('2026-12-10');
    expect(arrangeHtml).toContain('对同伴说一句');
    expect(arrangeHtml).toContain('换个轻点的');
    expect(arrangeHtml).not.toContain('<input type="date"');
    expect(arrangeHtml).not.toContain('<select');
    expect(
      pickLighterAlternative(
        {
          kind: 'exam', id: 'heavy-task', title: '物理大题压轴', minutes: 25, topic: '物理',
          open: { kind: 'activity', id: 'P1', rev: 1 }, reason: '',
        },
        [
          {
            kind: 'review', id: 'alt-heavy', title: '电磁综合 20 分', minutes: 20, topic: '物理',
            open: { kind: 'activity', id: 'P2', rev: 1 }, reason: '',
          },
          {
            kind: 'review', id: 'alt-light', title: '受力三分钟快检', minutes: 3, topic: '物理',
            open: { kind: 'pack', id: 'pack/mech', rev: 1 }, reason: '',
          },
        ],
      )?.id,
    ).toBe('alt-light');

  });

  it('MAN-152 离开 14 天先稳资产，只提供一枚教材回温入口', () => {
    const reentryHtml = renderToStaticMarkup(createElement(TodayReentryCard, {
      reentryPlan: {
        triggered: true, inactiveDays: 14, headline: '欢迎回来', reassuranceMessage: '旧日程已自动收起。',
        buckets: {
          likelyStillSolid: [{ conceptId: 'c1', title: '牛顿第二定律' }, { conceptId: 'c2', title: '能量守恒' }],
          likelyFaded: [{ conceptId: 'c3', title: '电磁感应' }],
        },
        probeItems: ['c3', 'c4', 'c5'].map(conceptId => ({ conceptId, title: '电磁感应' })),
        suppressedOverdueCount: 48,
        warmStartAnchor: { kind: 'thoughtPin', minutes: 2, pageId: 'p', blockId: 'b', conceptId: 'c3' },
      },
      offline: false,
    }));
    expect(reentryHtml).toContain('离开这 14 天，【牛顿第二定律】【能量守恒】的底子都还稳着');
    expect(reentryHtml).toContain('2 分钟');
    expect(reentryHtml).toContain('/textbooks/page#textbook=p&amp;block=b&amp;warmStart=c3');
    expect(reentryHtml.match(/<(?:a|button)\b/g)).toHaveLength(1);
    expect(reentryHtml).not.toMatch(/逾期|48|摸底|连胜|中断|电磁感应/);
  });

  it('MAN-111 partitions cached offline items first, mutes online-only items, and shows honest pending-grade state', () => {
    const onlineOnlyEntry = {
      candidate: {
        kind: 'review' as const, id: 'paper-uncached', title: '需联网物理新卷', minutes: 15, topic: '物理',
        open: { kind: 'activity' as const, id: 'PAPER_REMOTE', rev: 1 }, reason: '需要联网拉取',
      },
      why: [], actions: [], isProtected: false,
    };
    const cachedPackEntry = {
      candidate: {
        kind: 'review' as const, id: 'pack-cached', title: '离线三分钟小练', minutes: 3, topic: '力学',
        open: { kind: 'pack' as const, id: 'pack/mech', rev: 2 }, reason: '本机已缓存',
      },
      why: [], actions: [], isProtected: false,
    };
    const cachedPaperEntry = {
      candidate: {
        kind: 'exam' as const, id: 'paper-cached', title: '缓存真题', minutes: 10, topic: '数学',
        open: { kind: 'activity' as const, id: 'PAPER_LOCAL', rev: 1 }, reason: '本机已缓存',
      },
      why: [], actions: [], isProtected: false,
    };
    const cachedKeys = new Set([offlinePackCacheKey('pack/mech', 2), offlinePaperCacheKey('PAPER_LOCAL')]);
    const partitioned = partitionOfflineEntries([onlineOnlyEntry, cachedPackEntry, cachedPaperEntry], cachedKeys);
    expect(partitioned.ready.map(e => e.candidate.id)).toEqual(['pack-cached', 'paper-cached']);
    expect(partitioned.onlineOnly.map(e => e.candidate.id)).toEqual(['paper-uncached']);

    const mutedFocusHtml = renderToStaticMarkup(
      createElement(FocusTaskCard, {
        entry: onlineOnlyEntry, mode: 'one-hand', duration: '3min', issuingConceptId: '', offlineUnavailable: true,
        onStartConceptPractice: () => {},
      }),
    );
    expect(mutedFocusHtml).toContain('联网后可用');
    expect(mutedFocusHtml).toContain('disabled');

    const mutedReadyHtml = renderToStaticMarkup(
      createElement(ReadyTaskItem, {
        entry: onlineOnlyEntry, mode: 'one-hand', duration: '3min', issuingConceptId: '', offlineUnavailable: true,
        onStartConceptPractice: () => {},
      }),
    );
    expect(mutedReadyHtml).toContain('data-offline-unavailable="true"');
    expect(mutedReadyHtml).toContain('联网后可用');

    const pendingPackHtml = renderToStaticMarkup(
      createElement(OfflinePackCard, {
        pack: { id: 'pack/mech', rev: 2, source: '内置包', title: '受力分析三分钟', prompt: '斜面上物块受几个力？', choices: ['2个', '3个'] },
        submitting: false,
        queuedOffline: true,
        result: null,
        onSubmit: () => {},
        onClose: () => {},
      }),
    );
    expect(pendingPackHtml).toContain('作答已保存在本机');
    expect(pendingPackHtml).toContain('联网后会自动提交并判分');
    expect(pendingPackHtml).not.toContain('判断准确');
    expect(pendingPackHtml).not.toContain('已定位偏差');
  });

  it('MAN-132: hides TodayEmptyStart practice prompt during examTaper and preserves full long subject names in post-exam debrief', () => {
    const emptyBase = {
      emptyLibrary: false,
      hasGoal: true,
      roamActive: false,
      authoringToday: false,
      authoringTodayError: null,
      onAuthorTodayPaper: () => {},
      navigateTo: () => {},
    };
    expect(renderToStaticMarkup(createElement(TodayEmptyStart, { ...emptyBase, examTaperStage: 'quiet' }))).toBe('');
    expect(renderToStaticMarkup(createElement(TodayEmptyStart, { ...emptyBase, examTaperStage: 'steady' }))).toBe('');
    expect(renderToStaticMarkup(createElement(TodayEmptyStart, { ...emptyBase, examTaperStage: 'exam_day' }))).toBe('');
    expect(renderToStaticMarkup(createElement(TodayEmptyStart, { ...emptyBase, examTaperStage: null }))).toContain('生成一份练习');

    const longScopes = classifyExamLossScopes(
      [
        { scopeId: '多元微积分', label: '多元微积分' },
        { scopeId: '大学物理·波动光学', label: '大学物理·波动光学' },
        { scopeId: 'Rust 异步并发', label: 'Rust 异步并发' },
      ],
      [],
    );
    const debriefHtml = renderToStaticMarkup(
      createElement(PostExamRecoveryCard, {
        offline: false,
        plannedConcessions: longScopes.plannedConcessions,
        unexpectedGaps: longScopes.unexpectedGaps,
        onOpenCorrection: () => {},
      }),
    );
    expect(debriefHtml).toContain('多元微积分、大学物理·波动光学、Rust 异步并发');
  });
});

describe('MAN-122 反雪崩：Today 积压态轻回温卡片', () => {
  const backlogOverview: Overview = {
    day: '2026-12-09',
    personal: [],
    decks: [{
      id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', title: 'TOEFL 高频', lang: 'en', entryCount: 500, mediaCount: 0,
      enabled: true, learned: 40, hasAudio: false, hasExamples: false, deckKind: 'vocab', dueCount: 96,
    }],
    backlog: { active: true, sweetZoneCount: 41 },
  };

  it('积压态零原始逾期总数、温和 5 分钟轻回温文案、无推迟表单与 FSRS 参数弹窗', () => {
    const summary = summarizeTodayMemorize(backlogOverview);
    expect(summary).not.toBeNull();
    expect(summary!.count).toBeLessThanOrEqual(8);
    expect(summary!.focusTitle).toContain('5 分钟轻回温');
    expect(summary!.focusWhy).toContain('没有欠债');
    expect(summary!.focusTitle).not.toContain('96');
    expect(summary!.focusWhy).not.toContain('96');
    expect(summary!.rowWhy).not.toContain('96');

    const html = renderToStaticMarkup(createElement(ReadyMemorizeItem, { summary: summary!, featured: true }));
    expect(html).toContain('5 分钟轻回温');
    expect(html).toContain('没有欠债');
    expect(html).not.toContain('96');
    expect(html).not.toContain('逾期');
    expect(html).not.toContain('推迟');
    expect(html).not.toMatch(/FSRS|参数|设置排序/);
    expect(html).not.toMatch(/type="date"|<form/);

    const rowHtml = renderToStaticMarkup(createElement(ReadyMemorizeItem, { summary: summary! }));
    expect(rowHtml).toContain('记忆轻回温');
    expect(rowHtml).not.toContain('逾期');
    expect(rowHtml).not.toContain('96');

    const calm = summarizeTodayMemorize({
      day: '2026-12-09',
      personal: [{ kind: 'personal', key: 'a', language: 'en', head: 'a', title: 'a', occurrences: [] }],
    });
    expect(calm).not.toBeNull();
    expect(calm!.focusTitle).not.toContain('轻回温');
  });
});

it('MAN-334 考后恢复卡把中英重复学科归并，保留取舍和自定义学科标题', () => {
  const scopes = ['physics', 'CHEMISTRY', 'biology', '物理', 'math', 'mathematics', 'astro']
    .map(scopeId => ({ scopeId, label: scopeId }));
  const result = classifyExamLossScopes(scopes, [
    { scopeId: '数学', tier: 'parked' }, { scopeId: 'astro', tier: 'core', label: '天文学' },
  ]);
  expect(result.plannedConcessions.map(item => item.scopeLabel)).toEqual(['数学']);
  expect(result.unexpectedGaps.map(item => item.scopeLabel)).toEqual(['物理', '化学', '生物', '天文学']);
  const html = renderToStaticMarkup(createElement(PostExamRecoveryCard, {
    ...result, offline: false, originalHref: '', correction: null, onOpenCorrection: () => {},
  }));
  expect(html).toContain('物理、化学、生物');
  expect(html).not.toMatch(/physics|chemistry|biology|math|astro/i);
});
