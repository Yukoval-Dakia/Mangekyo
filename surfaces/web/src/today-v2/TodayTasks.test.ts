import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  classifyExamLossScopes,
  OfflinePackCard,
  PostExamRecoveryCard,
  TodayArrangementPanel,
  TodayReentryCard,
  TomorrowWarmupCard,
} from './TodayTasks.tsx';

describe('TodayTasks warmup, exam loss attribution, offline pack, and exam rules', () => {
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
      ['conic-last', true, '计划内放行'],
      ['opt-proof', true, '计划内放行'],
    ]);
    expect(result.unexpectedGaps.map(i => [i.scopeId, i.guiltFree, i.label])).toEqual([
      ['func-mono', false, '核心盘失分'],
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
          { scopeId: 'conic', scopeLabel: '圆锥压轴', attribution: 'planned_concession', guiltFree: true, label: '计划内放行' },
        ],
        unexpectedGaps: [
          { scopeId: 'func', scopeLabel: '函数单调性', attribution: 'unexpected_gap', guiltFree: false, label: '核心盘失分' },
        ],
        onOpenCorrection: () => {},
      }),
    );
    expect(postExamHtml).toContain('计划内放行');
    expect(postExamHtml).toContain('核心盘失分');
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
        adjustableEntries: [],
        alternateChoices: [],
        planActions: ['rest'],
        locked: false,
        defaultOpen: true,
        onApplyRule: () => {},
      }),
    );
    expect(arrangeHtml).toContain('期末数学');
    expect(arrangeHtml).toContain('2026-12-10');
    expect(arrangeHtml).toContain('登记考试');

    const reentryHtml = renderToStaticMarkup(
      createElement(TodayReentryCard, {
        reentryPlan: {
          triggered: true,
          headline: '欢迎回来，按今天的状态接着走就行',
          reassuranceMessage: '长假旧日程已自动收起。',
          buckets: {
            likelyStillSolid: [{ conceptId: 'c1', title: '牛顿第二定律' }, { conceptId: 'c2', title: '能量守恒' }],
            likelyFaded: [{ conceptId: 'c3', title: '电磁感应' }],
          },
          probeItems: [],
          suppressedOverdueCount: 4,
        },
        offline: false,
        locked: false,
        probeOptIn: false,
        issuingConceptId: '',
        onEnableProbe: () => {},
        onIssueConcept: () => {},
      }),
    );
    expect(reentryHtml).toContain('还稳着：牛顿第二定律、能量守恒');
    expect(reentryHtml).toContain('值得 5 分钟热身：电磁感应');
  });
});
