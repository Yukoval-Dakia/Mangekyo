// @vitest-environment happy-dom
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clickElement, flushMicrotasks, mountComponent, setInputValue } from '../__tests__/dom-harness.ts';
import { CarePauseContext } from '../shell/care-pause';
import { UndoToastHost } from '../ui/UndoToast';
import { MemoryOverviewPanel } from './MemoryOverviewPanel';
import { ThreadCardsSection } from './ThreadCardsSection';
import {
  normalizeOverview,
  submitCognitiveRebuttal,
  summarizeCalibrationScorecard,
} from './memory-overview-data';
import type { MemoryOverviewResponse, RetentionComparisonReport } from './types';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.removeItem('mangekyo.memory-overview.anthology.dismissed');
});

it('MAN-243 脉络时间线使用统一阶段短名并省略未知阶段芯片', () => {
  const stages = ['reading', 'comprehension', 'modeling', 'strategy', 'execution', 'expression', 'unknown_slug'];
  const markup = renderToStaticMarkup(createElement(ThreadCardsSection, {
    threads: [{
      conceptId: 'c1', title: '链式求导', status: 'fragile', statusText: '待复盘',
      attempts: stages.map((errorStage, i) => ({ ordinal: i + 1, verdict: 'incorrect' as const, occurredAt: null, errorStage })),
      misconceptions: [], neighbors: [], evidenceHrefs: [],
    }],
    hypothesisActions: new Map(), onToggleHold: async () => {}, onCorrect: async () => {}, onForget: async () => {},
  }));
  const section = new DOMParser().parseFromString(markup, 'text/html').body;
  expect([...section.querySelectorAll('.mn-attempt')].map(row => row.querySelector('.mn-tag')?.textContent)).toEqual([
    '审题漏条件', '审题漏条件', '概念与建模', '思路与策略', '计算与执行', '表达规范', undefined,
  ]);
  expect(section.textContent).not.toContain('unknown_slug');
});

it.each([
  ['incorrect', '这期间你忘了它一次'],
  ['partial', '这期间你卡住过一次'],
] as const)('MAN-170 仅在展开演变记录后原位显示 %s 刻度', async (verdict, fall) => {
  const [base] = SAMPLE_OVERVIEW_RAW.memoryNetwork.threads;
  const attempts = (['correct', verdict, 'correct'] as const).map((outcome, index) => ({
    ordinal: index + 1, verdict: outcome, occurredAt: `2026-11-${index + 10}T10:00:00Z`,
  }));
  const rhythm = { fellOrdinal: 2, recoveredOrdinal: 3, text: `· 隔 1 天 · ${fall} → 第 3 次自己想起来了` };
  const overview = normalizeOverview({
    ...SAMPLE_OVERVIEW_RAW,
    memoryNetwork: {
      ...SAMPLE_OVERVIEW_RAW.memoryNetwork,
      threads: [
        { ...base, status: 'unknown', attempts, recoveryRhythm: rhythm },
        { ...base, conceptId: 'without-rhythm', attempts: attempts.slice(-2) },
      ],
    },
  });
  const section = createElement(ThreadCardsSection, {
    threads: overview.memoryNetwork!.threads,
    hypothesisActions: new Map(), onToggleHold: async () => {}, onCorrect: async () => {}, onForget: async () => {},
  });
  const withCarePause = (active: boolean) => createElement(CarePauseContext.Provider, {
    value: { active, apply: () => {}, refresh: () => {} },
  }, section);
  const view = await mountComponent(withCarePause(false));
  try {
    expect(view.container.querySelector('.mn-recovery-rhythm')).toBeNull();
    const toggles = [...view.container.querySelectorAll('button')].filter(button => button.textContent === '演变记录');
    for (const toggle of toggles) await clickElement(toggle);
    const strips = view.container.querySelectorAll('.mn-timeline > .mn-recovery-rhythm');
    expect(strips).toHaveLength(1);
    const [strip] = strips;
    expect(strip?.previousElementSibling?.textContent).toContain('第2次');
    expect(strip?.nextElementSibling?.textContent).toContain('第3次');
    expect(strip?.textContent).toContain(fall);
    expect(strip?.textContent).not.toMatch(/[%％]|排名|连续|打卡|落后/u);
    if (verdict === 'partial') expect(strip?.textContent).not.toContain('忘了');
    await view.rerender(withCarePause(true));
    expect(view.container.querySelector('.mn-recovery-rhythm')).toBeNull();
  } finally { await view.unmount(); }
});

it('MAN-170 截断窗口下时间线显式标注近期序号而非累计次数', async () => {
  const [base] = SAMPLE_OVERVIEW_RAW.memoryNetwork.threads;
  const attempts = (['correct', 'incorrect', 'correct'] as const).map((outcome, index) => ({
    ordinal: index + 1, verdict: outcome, occurredAt: `2026-11-${index + 10}T10:00:00Z`,
  }));
  const rhythm = {
    fellOrdinal: 2, recoveredOrdinal: 3, windowTruncated: true,
    text: '· 隔 1 天 · 这期间你忘了它一次 → 之后自己想起来了',
  };
  const overview = normalizeOverview({
    ...SAMPLE_OVERVIEW_RAW,
    memoryNetwork: { ...SAMPLE_OVERVIEW_RAW.memoryNetwork, threads: [{ ...base, status: 'unknown', attempts, recoveryRhythm: rhythm }] },
  });
  const view = await mountComponent(createElement(ThreadCardsSection, {
    threads: overview.memoryNetwork!.threads,
    hypothesisActions: new Map(), onToggleHold: async () => {}, onCorrect: async () => {}, onForget: async () => {},
  }));
  try {
    const toggle = [...view.container.querySelectorAll('button')].find(button => button.textContent === '演变记录')!;
    await clickElement(toggle);
    const strip = view.container.querySelector('.mn-timeline > .mn-recovery-rhythm');
    expect(strip?.textContent).toBe(rhythm.text);
    expect(strip?.previousElementSibling?.textContent).toContain('近期第2次');
    expect(strip?.nextElementSibling?.textContent).toContain('近期第3次');
  } finally { await view.unmount(); }
});

const SAMPLE_OVERVIEW_RAW = {
  asOf: '2026-11-20T08:00:00.000Z',
  calibration: { status: 'available', totalReconciliations: 4, confirmed: 3, missed: 1, recent: [] },
  conceptProfiles: [
    {
      conceptId: '01J00000000000000000000001',
      title: '链式求导',
      beliefState: 'observed',
      priorBelief: null,
      stabilityDays: 18.4,
      retrievability: 0.82,
      crossingAt: '2026-11-28T08:00:00.000Z',
      independentCount: 3,
      fireBadge: null,
      examProjectedRetrievability: 0.58,
      examWillCrossBeforeTarget: true,
      evidenceRefs: [{ id: '01J00000000000000000000091', rev: 1, href: '/papers/01J00000000000000000000081' }],
    },
    {
      conceptId: '01J00000000000000000000002',
      title: '复合函数拆解',
      beliefState: 'unknown',
      priorBelief: null,
      stabilityDays: null,
      retrievability: null,
      crossingAt: null,
      independentCount: 0,
      fireBadge: 'FIRe 隐式保鲜 +75%（省 1 次基础复习）',
      examProjectedRetrievability: null,
      examWillCrossBeforeTarget: false,
      evidenceRefs: [],
    },
  ],
  beliefState: {
    '01J00000000000000000000001': 'observed',
    '01J00000000000000000000002': 'unknown',
  },
  stabilityDays: { '01J00000000000000000000001': 18.4 },
  weaknessSummary: {
    asOf: '2026-11-20T08:00:00.000Z',
    status: 'ready',
    sampleCount: 3,
    neededCount: 2,
    summary: '近期最常卡在「计算与过程执行」（2 次独立错题），优先巩固「链式求导」。',
    topErrorStages: [
      { stage: 'execution', label: '计算与过程执行', count: 2, advice: '多写一步中间量', evidenceRefs: [] },
    ],
    priorityConcepts: [
      {
        conceptId: '01J00000000000000000000001', title: '链式求导', status: 'weak', retrievability: 0.58,
        uncorrectedErrorCount: 1, nextAction: 'review_mistake', reason: '仍有 1 道未订正',
        evidenceRefs: [{ id: '01J00000000000000000000091', rev: 1, href: '/papers/01J00000000000000000000081' }],
      },
    ],
  },
  metacognitiveHabits: [
    {
      id: 'habit-1', label: '跨科共性：计算与执行容易出现细节偏差', errorStageLabel: '计算与执行',
      preStartHint: '每步核对符号与系数。', confidenceNote: '跨 2 门学科证实',
    },
  ],
  masteryIllusionAlerts: [
    {
      id: 'alert-1', conceptTitle: '链式求导', errorStageLabel: '计算与执行',
      counterexampleTarget: '围绕链式求导设计最小反例辨别题。',
    },
  ],
  suppressedSingletonsCount: 1,
  examDecay: {
    targetDateIso: '2026-11-30T09:00:00.000Z', daysToTarget: 10, calmShieldActive: false, calmShieldNotice: null,
    alertTone: 'watch', crossingBeforeTargetCount: 1,
    nodes: [
      {
        id: '01J00000000000000000000001', title: '链式求导', currentRetrievability: 0.82, projectedRetrievability: 0.58,
        projectedStatus: 'fading', crossingAt: '2026-11-28T08:00:00.000Z', willCrossBeforeTarget: true,
        daysUntilCrossing: 8, suppressedByCalmShield: false, suppressedByStrategicBlank: false,
      },
    ],
  },
  fireEdges: [
    {
      edgeId: 'e1', kind: 'prereq_of', prereqConceptId: '01J00000000000000000000002',
      higherConceptId: '01J00000000000000000000001', appliedCredit: 0.75, savedReviews: 1,
      promotesToObserved: false, badgeLabel: 'FIRe 隐式保鲜 +75%（省 1 次基础复习）',
    },
  ],
  quietMasteryMirror: {
    status: 'ready',
    card: {
      id: 'mirror:1', conceptId: '01J00000000000000000000001', conceptTitle: '链式求导',
      generatedAt: '2026-11-20T08:00:00.000Z', weeksAgo: 3,
      past: {
        workRefId: 'p1', occurredAt: '2026-10-25T09:00:00.000Z', weeksAgoLabel: '3 周前卡壳原迹',
        stuckExcerpt: '求 sin(2x^2) 时漏乘内层导数。', href: '/papers/01J00000000000000000000080',
      },
      present: {
        workRefId: 'n1', occurredAt: '2026-11-18T09:00:00.000Z',
        independentStepExcerpt: '独立写出外层与内层导数乘积并化简。', href: '/papers/01J00000000000000000000081',
      },
      badges: [], toneVerified: true,
    },
  },
  memoryNetwork: {
    heldIds: [], keypoints: [], keypointOmissions: [], graph: { nodeCount: 2, edgeCount: 1, capped: false },
    manageActions: [], directives: { goal: null, items: [] }, unknowns: { count: 0, items: [] },
    recentActivity: { corrections: 0, forgotten: 0 },
    threads: [
      {
        conceptId: '01J00000000000000000000001', title: '链式求导', status: 'steady', statusText: '近期独立作答稳定。',
        attempts: [{ ordinal: 1, verdict: 'correct', occurredAt: '2026-11-18T09:00:00.000Z', href: '/papers/01J00000000000000000000081' }],
        misconceptions: [], neighbors: [], evidenceHrefs: ['/papers/01J00000000000000000000081'],
      },
    ],
  },
};

const SAMPLE_COMPARISONS: RetentionComparisonReport = {
  verdict: 'keep_active',
  verdictReason: '样本已齐备',
  nextEvidenceNeeded: 0,
  recorded: { eligible: 10, scored: 10, brier: 0.142, calibrationError: 0.065 },
  shadow: { eligible: 10, scored: 10, brier: 0.128, calibrationError: 0.052 },
  calibrationCurve: [
    {
      binIndex: 3, from: 0.6, through: 0.8, label: '60%–80%',
      recordedCount: 6, recordedMeanPredicted: 0.72, recordedObservedRate: 0.67,
      shadowCount: 6, shadowMeanPredicted: 0.7, shadowObservedRate: 0.67,
    },
    {
      binIndex: 4, from: 0.8, through: 1, label: '80%–100%',
      recordedCount: 4, recordedMeanPredicted: 0.9, recordedObservedRate: 0.75,
      shadowCount: 4, shadowMeanPredicted: 0.86, shadowObservedRate: 0.75,
    },
  ],
};

describe('memory-overview glass-box calibration, 4-key rebuttal, and quiet mirror', () => {
  it('un-truncates all glass-box fields cleanly in normalizeOverview', () => {
    const normalized = normalizeOverview(SAMPLE_OVERVIEW_RAW);
    expect(normalized.beliefState).toEqual(SAMPLE_OVERVIEW_RAW.beliefState);
    expect(normalized.stabilityDays).toEqual({ '01J00000000000000000000001': 18.4 });
    expect(normalized.weaknessSummary?.status).toBe('ready');
    expect(normalized.metacognitivePatterns?.metacognitiveHabits).toHaveLength(1);
    expect(normalized.metacognitivePatterns?.masteryIllusionAlerts).toHaveLength(1);
    expect(normalized.examDecay?.crossingBeforeTargetCount).toBe(1);
    expect(normalized.fireEdges).toHaveLength(1);
    expect(normalized.quietMasteryMirror?.status).toBe('ready');
  });

  it('summarizes AI calibration scorecard into plain-language copy and calm empty state', () => {
    const ready = summarizeCalibrationScorecard(SAMPLE_COMPARISONS);
    expect(ready.state).toBe('ready');
    expect(ready.headline).toBe('过去一段时间，系统说有 79% 把握的地方，你实际做对了 70%。');
    expect(ready.bars).toHaveLength(2);
    expect(ready.ecePct).toBe(6.5);
    expect(ready.brier).toBe(0.142);

    const empty = summarizeCalibrationScorecard(null, { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] });
    expect(empty.state).toBe('empty');
    expect(empty.headline).toBe('做完几轮复测后，这里会公开我预测得准不准。');
  });

  it('renders FIRe badges without a prior belief, calibration, quiet mirror, and rebuttal buttons', () => {
    const overview: MemoryOverviewResponse = normalizeOverview({ ...SAMPLE_OVERVIEW_RAW, fireEdges: [] });
    const html = renderToStaticMarkup(
      createElement(MemoryOverviewPanel, { initialOverview: overview, initialComparisons: SAMPLE_COMPARISONS }),
    );
    expect(html).toContain('AI 预测校准成绩单');
    expect(html).toContain('过去一段时间，系统说有 79% 把握的地方，你实际做对了 70%。');
    expect(html).toContain('我的进步 · 链式求导');
    expect(html).toContain('3 周前卡壳原迹');
    expect(html).toContain('独立写出外层与内层导数乘积并化简。');
    expect(html).toContain('实测');
    expect(html).toContain('尚待实测');
    expect(html).not.toContain('由相关题推估');
    expect(html).toContain('记忆稳态约 18 天');
    expect(html).toContain('考前预计回落至 58%');
    expect(html).toContain('FIRe 隐式保鲜 +75%（省 1 次基础复习）');
    expect(html).toContain('支撑证据原题（1）');
    expect(html).toContain('计算与执行 · 2 次');
    expect(html).toContain('我其实会了');
    expect(html).toContain('这题我是蒙的，请下调');
    expect(html).toContain('只是粗心手滑');
    expect(html).toContain('先别算这块');
    expect(html).toContain('跨科共性：计算与执行容易出现细节偏差');
    expect(html).toContain('高把握失误提醒');
  });

  it('renders calm empty calibration copy when no comparison samples exist', () => {
    const overview: MemoryOverviewResponse = normalizeOverview({
      ...SAMPLE_OVERVIEW_RAW,
      calibration: { status: 'unknown', totalReconciliations: 0, confirmed: 0, missed: 0, recent: [] },
      quietMasteryMirror: { status: 'no_eligible_pair', reason: 'missing_witness' },
    });
    const html = renderToStaticMarkup(
      createElement(MemoryOverviewPanel, { initialOverview: overview, initialComparisons: null }),
    );
    expect(html).toContain('做完几轮复测后，这里会公开我预测得准不准。');
    expect(html).toContain('隔两周再独立做一次，这里就有机会看到你从卡住到学会的过程。');
  });

  it('dispatches cognitive rebuttal actions against real rebuttal and memory endpoints', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        return new Response(JSON.stringify({ status: 'recorded', ref: { id: 'rebuttal-1', rev: 1 }, undo_token: 'cmd-1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    const cid = '01J00000000000000000000001';
    const subId = '01J00000000000000000000099';
    const r1 = await submitCognitiveRebuttal({ kind: 'already_mastered', conceptId: cid, title: '链式求导' });
    const r2 = await submitCognitiveRebuttal({ kind: 'guessed_downgrade', conceptId: cid, targetSubmissionId: subId, title: '链式求导' });
    const r3 = await submitCognitiveRebuttal({ kind: 'careless_slip', conceptId: cid, targetSubmissionId: subId, title: '链式求导' });
    const r4 = await submitCognitiveRebuttal({ kind: 'exclude_for_now', conceptId: cid, title: '链式求导', held: false });
    const r5 = await submitCognitiveRebuttal({ kind: 'feel_shaky', conceptId: cid, title: '链式求导' });
    const r6 = await submitCognitiveRebuttal({ kind: 'feel_solid_verify', conceptId: cid, title: '链式求导' });

    await expect(submitCognitiveRebuttal({
      kind: 'exclude_for_now', conceptId: cid, title: '链式求导', holdTargetId: `error:${subId}:q1`,
    })).rejects.toThrow('暂时找不到');
    expect(calls).toHaveLength(6);
    expect(r1.message).toContain('不直接抬高');
    expect(r1.undo).toEqual({ id: 'rebuttal-1', undoToken: 'cmd-1' });
    expect(r4.undo).toEqual({ id: cid, held: false });
    expect(r2.message).toContain('证据权重');
    expect(r2.undo).toEqual({ id: 'rebuttal-1', undoToken: 'cmd-1' });
    expect(r3.message).toContain('惩罚权重');
    expect(r4.message).toContain('暂不计入');
    expect(r5.message).toContain('不确定度');
    expect(r6.message).toContain('不直接抬高');
    expect(calls[0]).toMatchObject({ url: '/api/memory/rebuttals', body: { kind: 'feel_solid_verify', conceptId: cid } });
    expect(calls[1]).toMatchObject({ url: '/api/memory/rebuttals', body: { kind: 'lucky_guess', conceptId: cid, targetSubmissionId: subId } });
    expect(calls[2]).toMatchObject({ url: '/api/memory/rebuttals', body: { kind: 'execution_slip', conceptId: cid, targetSubmissionId: subId } });
    expect(calls[3]).toMatchObject({ url: `/api/memory/claims/${cid}`, body: { action: 'hold' } });
    expect(calls[4]).toMatchObject({ url: '/api/memory/rebuttals', body: { kind: 'feel_shaky', conceptId: cid } });
    expect(calls[5]).toMatchObject({ url: '/api/memory/rebuttals', body: { kind: 'feel_solid_verify', conceptId: cid } });
  });

  it('MAN-130: uses updated 目标与教研团 label and keeps closed StatusDrawer hidden & non-focusable', () => {
    const overview: MemoryOverviewResponse = normalizeOverview({
      ...SAMPLE_OVERVIEW_RAW,
      memoryNetwork: {
        ...SAMPLE_OVERVIEW_RAW.memoryNetwork,
        directives: { goal: null, items: [] },
      },
    });
    const html = renderToStaticMarkup(
      createElement(MemoryOverviewPanel, { initialOverview: overview, initialComparisons: null }),
    );
    expect(html).toContain('可以在「目标与教研团」页写下。');
    expect(html).not.toContain('目标与节奏');
    expect(html).toMatch(/<aside[^>]*aria-hidden="true"[^>]*hidden=""[^>]*inert=""/);
    expect(html).toMatch(/<button[^>]*aria-label="关闭"[^>]*tabindex="-1"/);
  });
});

describe('MAN-136 门槛跃迁实证录', () => {
  const entryId = 'anthology:ABCDEF01234567890123456789';
  const ANTHOLOGY_RAW = {
    asOf: '2026-11-20T08:00:00.000Z', totalEntries: 1,
    quarters: [{
      key: '20', label: '2026 年 10 月 – 2026 年 12 月',
      entries: [{
        id: entryId, conceptId: 'kc-deriv', conceptTitle: '导数几何意义',
        past: {
          workRefId: 'old-1', occurredAt: '2026-08-20T09:00:00.000Z', monthLabel: '8 月',
          stuckExcerpt: '切线斜率与割线极限混淆。', href: '/papers/01J00000000000000000000080?attempt=old&item=q1',
        },
        present: {
          workRefId: 'new-1', occurredAt: '2026-11-18T09:00:00.000Z', monthLabel: '11 月', excerpt: '独立写出 Δy/Δx 极限并求出切线方程。',
          kind: 'independent', href: '/papers/01J00000000000000000000081?attempt=new&item=q2',
        },
        pin: { text: '先问定义域', href: '/textbook/x' }, playbook: { id: 'pb-1', strategyId: 'PB' }, note: null, toneVerified: true,
      }],
    }],
  };

  it('normalizeOverview 解析季度分组与左右原件引用，过滤非法 href', () => {
    const n = normalizeOverview({ ...SAMPLE_OVERVIEW_RAW, thresholdAnthology: ANTHOLOGY_RAW });
    expect(n.thresholdAnthology?.totalEntries).toBe(1);
    expect(n.thresholdAnthology?.quarters[0]?.label).toBe('2026 年 10 月 – 2026 年 12 月');
    expect(n.thresholdAnthology?.quarters[0]?.entries[0]?.present.kind).toBe('independent');
    const entry = ANTHOLOGY_RAW.quarters[0]!.entries[0]!;
    const bad = normalizeOverview({
      ...SAMPLE_OVERVIEW_RAW,
      thresholdAnthology: {
        ...ANTHOLOGY_RAW,
        quarters: [{ key: '1', label: 'x', entries: [{ ...entry, past: { ...entry.past, href: 'javascript:alert(1)' } }] }],
      },
    });
    expect(bad.thresholdAnthology?.quarters[0]?.entries[0]?.past.href).toBeUndefined();
    expect(normalizeOverview({ ...SAMPLE_OVERVIEW_RAW, thresholdAnthology: { quarters: 'nope' } }).thresholdAnthology).toBeUndefined();
  });

  it('为空时整段隐藏，不留占位；有数据时渲染双栏原件对照与可点击溯源链接', () => {
    const emptyHtml = renderToStaticMarkup(createElement(MemoryOverviewPanel, {
      initialOverview: normalizeOverview({ ...SAMPLE_OVERVIEW_RAW, thresholdAnthology: { quarters: [] } }), initialComparisons: null,
    }));
    expect(emptyHtml).not.toContain('门槛跃迁实证录');
    const html = renderToStaticMarkup(createElement(MemoryOverviewPanel, {
      initialOverview: normalizeOverview({ ...SAMPLE_OVERVIEW_RAW, thresholdAnthology: ANTHOLOGY_RAW }), initialComparisons: null,
    }));
    expect(html).toContain('门槛跃迁实证录');
    expect(html).toContain('2026 年 10 月 – 2026 年 12 月');
    expect(html).toContain('那时候卡在这里（8 月）');
    expect(html).toContain('后来在这里通了（11 月）');
    expect(html).toContain('切线斜率与割线极限混淆。');
    expect(html).toContain('独立写出 Δy/Δx 极限并求出切线方程。');
    expect(html).toContain('[pin] 先问定义域');
    expect(html).toContain('已验证讲法 · PB');
    expect(html).toContain('href="/papers/01J00000000000000000000080?attempt=old&amp;item=q1&amp;from=');
    expect(html).toContain('href="/papers/01J00000000000000000000081?attempt=new&amp;item=q2&amp;from=');
    expect(html).toContain('回看当时的原卷');
    expect(html).toContain('查看这次作答');
    expect(html).not.toMatch(/radar|xp-bar|streak|连胜|经验值|总分|!<\/|！/);
  });

  it('「留一句我自己的话」写入本人声明并提供一键撤回；「收起这条」静默隐去并持久化', async () => {
    const onNavigate = vi.fn();
    const quarter = ANTHOLOGY_RAW.quarters[0]!;
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes('/api/memory/preferences')) return new Response(JSON.stringify({ error: 'unavailable in test' }), { status: 503 });
      calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
      return new Response(JSON.stringify({ ref: { id: '01J00000000000000000000077', rev: 1 }, undo_token: 'note-token' }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }));
    const panel = createElement(MemoryOverviewPanel, {
      onNavigate, initialComparisons: null,
      fetchJson: async () => {
        const note = calls.length === 1 ? calls[0]!.body.text : null;
        const quarters = [{ ...quarter, entries: [{ ...quarter.entries[0], note }] }];
        return normalizeOverview({ ...SAMPLE_OVERVIEW_RAW, thresholdAnthology: { quarters } });
      },
    });
    const view = await mountComponent(createElement('div', null, panel, createElement(UndoToastHost)));
    for (const link of view.container.querySelectorAll('.mn-anthology-entry a')) await clickElement(link);
    expect(onNavigate.mock.calls.map(([href]) => href.split('?')[0])).toEqual([
      '/papers/01J00000000000000000000080', '/papers/01J00000000000000000000081',
    ]);
    const button = (text: string) => [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes(text))!;
    await clickElement(button('留一句我自己的话'));
    const input = view.container.querySelector<HTMLInputElement>('input[aria-label="留一句我自己的话"]')!;
    await setInputValue(input, '原来要先看定义域');
    await clickElement(button('保存'));
    await flushMicrotasks();
    expect(calls[0]).toMatchObject({
      url: '/api/memory/preferences', body: { text: '原来要先看定义域', anthologyEntryId: entryId },
    });
    expect(view.container.textContent).toContain('我自己的话：原来要先看定义域');
    expect(document.body.textContent).toContain('已记下你自己的话');
    expect(document.querySelector('.m3-toast-undo')?.textContent).toContain('撤回这句话');
    await clickElement(document.querySelector<HTMLButtonElement>('.m3-toast-undo')!);
    await flushMicrotasks();
    expect(calls[1]).toMatchObject({
      url: '/api/memory/preferences/01J00000000000000000000077',
      body: { action: 'retract', expectedRev: 1, undo_token: 'note-token' },
    });
    expect(view.container.textContent).not.toContain('原来要先看定义域');
    await clickElement(button('收起这条'));
    expect(view.container.textContent).not.toContain('门槛跃迁实证录');
    expect(window.localStorage.getItem('mangekyo.memory-overview.anthology.dismissed')).toContain(entryId);
    await view.unmount();
    const remount = await mountComponent(panel);
    expect(remount.container.textContent).not.toContain('门槛跃迁实证录');
    await remount.unmount();
  });

  it('收起一条时将本机排除项传给 /memory/overview，以便服务端在每季五条上限前补入候补条目', async () => {
    const requestedPaths: string[] = [];
    const quarter = ANTHOLOGY_RAW.quarters[0]!;
    const sixth = { ...quarter.entries[0]!, id: 'anthology:SIXTH01234567890123456789', conceptTitle: '分部积分' };
    const panel = createElement(MemoryOverviewPanel, {
      initialComparisons: null,
      fetchJson: async (path: string) => {
        requestedPaths.push(path);
        const dismissed = new URL(path, 'http://local').searchParams.getAll('dismissedAnthologyId');
        const entries = dismissed.includes(entryId) ? [sixth] : [quarter.entries[0]!];
        return normalizeOverview({ ...SAMPLE_OVERVIEW_RAW, thresholdAnthology: { quarters: [{ ...quarter, entries }] } });
      },
    });
    const view = await mountComponent(panel);
    try {
      const requested = (path: string) => new URL(path, 'http://local');
      expect(requested(requestedPaths[0]!).pathname).toBe('/memory/overview');
      expect(requested(requestedPaths[0]!).searchParams.get('timeZone')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
      expect(view.container.textContent).toContain('链式求导');
      const dismissBtn = [...view.container.querySelectorAll('button')].find(b => b.textContent?.includes('收起这条'))!;
      await clickElement(dismissBtn);
      await flushMicrotasks();
      expect(requested(requestedPaths.at(-1)!).searchParams.getAll('dismissedAnthologyId')).toEqual([entryId]);
      const anthologyText = view.container.querySelector('.mn-anthology')?.textContent ?? '';
      expect(anthologyText).not.toContain('链式求导');
      expect(anthologyText).toContain('分部积分');
    } finally {
      await view.unmount();
    }
  });
});
