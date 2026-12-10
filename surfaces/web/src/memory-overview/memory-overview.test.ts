import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryOverviewPanel } from './MemoryOverviewPanel';
import {
  normalizeOverview,
  submitCognitiveRebuttal,
  summarizeCalibrationScorecard,
} from './memory-overview-data';
import type { MemoryOverviewResponse, RetentionComparisonReport } from './types';

afterEach(() => {
  vi.restoreAllMocks();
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
      beliefState: 'prior_belief',
      priorBelief: { priorReason: 'fire', probability: 0.72 },
      stabilityDays: null,
      retrievability: 0.72,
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
    '01J00000000000000000000002': 'prior_belief',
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

  it('renders observed vs FIRe prior_belief badges, calibration scorecard, quiet mirror, and 4-key rebuttal buttons', () => {
    const overview: MemoryOverviewResponse = normalizeOverview(SAMPLE_OVERVIEW_RAW);
    const html = renderToStaticMarkup(
      createElement(MemoryOverviewPanel, { initialOverview: overview, initialComparisons: SAMPLE_COMPARISONS }),
    );
    expect(html).toContain('AI 预测校准成绩单');
    expect(html).toContain('过去一段时间，系统说有 79% 把握的地方，你实际做对了 70%。');
    expect(html).toContain('静默成长镜 · 链式求导');
    expect(html).toContain('3 周前卡壳原迹');
    expect(html).toContain('独立写出外层与内层导数乘积并化简。');
    expect(html).toContain('实测');
    expect(html).toContain('由相关题推估');
    expect(html).toContain('记忆稳态约 18 天');
    expect(html).toContain('考前预计回落至 58%');
    expect(html).toContain('FIRe 隐式保鲜 +75%（省 1 次基础复习）');
    expect(html).toContain('支撑证据原题（1）');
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
    expect(html).toContain('那些曾经卡住、后来静静走通的蜕变');
  });

  it('dispatches cognitive rebuttal actions against real rebuttal and memory endpoints', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: true, status: 'recorded', undo_token: 'cmd-1' }), {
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
    const r4 = await submitCognitiveRebuttal({ kind: 'exclude_for_now', conceptId: cid, title: '链式求导', primaryHeld: false });
    const r5 = await submitCognitiveRebuttal({ kind: 'feel_shaky', conceptId: cid, title: '链式求导' });
    const r6 = await submitCognitiveRebuttal({ kind: 'feel_solid_verify', conceptId: cid, title: '链式求导' });

    expect(r1).toContain('下次自然练习中验真');
    expect(r2).toContain('证据权重');
    expect(r3).toContain('概念惩罚权重');
    expect(r4).toContain('暂不计入');
    expect(r5).toContain('不确定度');
    expect(r6).toContain('不直接抬高');
    expect(calls[0]).toMatchObject({ url: `/api/memory/claims/${cid}`, body: { action: 'mastered_mute' } });
    expect(calls[1]).toMatchObject({ url: '/api/memory/rebuttals', body: { kind: 'lucky_guess', conceptId: cid, targetSubmissionId: subId } });
    expect(calls[2]).toMatchObject({ url: '/api/memory/rebuttals', body: { kind: 'execution_slip', conceptId: cid, targetSubmissionId: subId } });
    expect(calls[3]).toMatchObject({ url: `/api/memory/claims/${cid}`, body: { action: 'hold' } });
    expect(calls[4]).toMatchObject({ url: '/api/memory/rebuttals', body: { kind: 'feel_shaky', conceptId: cid } });
    expect(calls[5]).toMatchObject({ url: '/api/memory/rebuttals', body: { kind: 'feel_solid_verify', conceptId: cid } });
  });

  it('MAN-171: renders no exam percentage at all when stabilityDays and crossingAt are both unknown', () => {
    const overview: MemoryOverviewResponse = normalizeOverview({
      ...SAMPLE_OVERVIEW_RAW,
      conceptProfiles: SAMPLE_OVERVIEW_RAW.conceptProfiles.map(p =>
        p.conceptId === '01J00000000000000000000001'
          ? { ...p, stabilityDays: null, crossingAt: null, examProjectedRetrievability: null, examWillCrossBeforeTarget: false }
          : p,
      ),
      stabilityDays: {},
      examDecay: {
        ...SAMPLE_OVERVIEW_RAW.examDecay,
        alertTone: 'calm', crossingBeforeTargetCount: 0,
        nodes: SAMPLE_OVERVIEW_RAW.examDecay.nodes.map(n =>
          n.id === '01J00000000000000000000001'
            ? { ...n, projectedRetrievability: null, projectedStatus: 'unknown', crossingAt: null, willCrossBeforeTarget: false }
            : n,
        ),
      },
    });
    const html = renderToStaticMarkup(
      createElement(MemoryOverviewPanel, { initialOverview: overview, initialComparisons: null }),
    );
    expect(html).not.toContain('考前预计回落至');
    expect(html).not.toContain('考前预计保持');
    expect(html).not.toContain('记忆稳态约');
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
