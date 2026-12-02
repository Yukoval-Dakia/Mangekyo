import { describe, expect, it } from 'vitest';
import {
  allocateAsymmetricTracks, projectFaultMicrocardDrips, RECIPE_TEMPLATES,
  type RecipeCandidate, type SubjectTrackRecipe,
} from './asymmetric-recipe.ts';
import { projectBacktraceFaultDrips } from './backtrace-drip-host.ts';
import { planRule, revokedDripIdsFromRules } from './rules.ts';
import { planToday, type PlanCandidate } from './today.ts';
import { projectTodayTrackAllocation, resolveTodayHostView } from './today-host-extras.ts';

describe('Wave C-3 asymmetric track recipe & N6.2 fault microcard dripping', () => {
  const pool: readonly RecipeCandidate[] = [
    { id: 'm1', title: '易混概念最小对立提取', topic: 'terms', track: 'memory', minutes: 10, priority: 90 },
    { id: 'c1', title: '原典/案例语篇输入', topic: 'cases', track: 'context_input', minutes: 12, priority: 85 },
    { id: 'f1', title: '结构化变式微练', topic: 'drill', track: 'fluency', minutes: 10, priority: 80 },
    { id: 'k1', title: '核心机理综合建构', topic: 'synthesis', track: 'construction', minutes: 18, priority: 95 },
    { id: 'k2', title: '未开课超纲章节', topic: 'future-unit', track: 'construction', minutes: 15, priority: 99 },
  ];

  it('produces distinct schedules from domain-agnostic templates and protects scope & passive reading', () => {
    const immersion = allocateAsymmetricTracks({ ...RECIPE_TEMPLATES.immersion_output, inScopeTopics: ['terms', 'cases', 'drill', 'synthesis'] }, pool);
    const mechanism = allocateAsymmetricTracks({ ...RECIPE_TEMPLATES.mechanism_synthesis, inScopeTopics: ['terms', 'drill', 'synthesis'] }, pool);
    const derivation = allocateAsymmetricTracks({ ...RECIPE_TEMPLATES.derivation_heavy, inScopeTopics: ['terms', 'drill', 'synthesis'] }, pool);
    expect(immersion.outOfScopeCandidateIds).toEqual(['k2']);
    expect(immersion.minutesByTrack.context_input).toBe(12);
    expect(immersion.items.find(i => i.id === 'c1')?.grantsMasteryEvidence).toBe(false);
    expect([mechanism.minutesByTrack.memory, mechanism.minutesByTrack.construction, mechanism.minutesByTrack.context_input]).toEqual([10, 18, 0]);
    expect([derivation.minutesByTrack.memory, derivation.minutesByTrack.construction]).toEqual([0, 18]);
    expect(derivation.supplyGapTracks).toContain('memory');
    const emptyScope = allocateAsymmetricTracks({ ...RECIPE_TEMPLATES.derivation_heavy, inScopeTopics: [] }, pool);
    expect(emptyScope.items).toEqual([]);
    expect(emptyScope.outOfScopeCandidateIds).toHaveLength(pool.length);
  });

  it('drips <=2 revocable microcards strictly from witnessed faults without locking advanced tasks', () => {
    const drips = projectFaultMicrocardDrips([
      { attemptId: 'a1', questionId: 'q1', conceptId: 'kc-unloc', conceptTitle: '联合未定位', errorStage: 'modeling', witnessKind: 'unlocalized_joint', occurredAt: '2026-11-28T00:00:00Z' },
      { attemptId: 'a2', questionId: 'q2', conceptId: 'kc-rev', conceptTitle: '已撤权概念', errorStage: 'execution', witnessKind: 'direct_criterion', occurredAt: '2026-11-28T00:00:00Z' },
      { attemptId: 'a3', questionId: 'q3', conceptId: 'kc-domain', conceptTitle: '换元定义域约束', errorStage: 'modeling', witnessKind: 'direct_criterion', occurredAt: '2026-11-28T00:00:00Z', stabilizedCardCount: 2 },
    ], { revokedIds: new Set(['kc-rev']) });
    expect(drips).toHaveLength(1);
    expect(drips[0]).toMatchObject({ conceptId: 'kc-domain', cardCount: 2, revocable: true, locksAdvancedTasks: false, autoWritesMastery: false });
    expect(drips[0]?.reentrySuggestion?.kind).toBe('reentry_isomorphic_variant');
  });

  it('projects single-KC backtrace drips and refuses unlocalized multi-KC or stage-only clues', () => {
    const bt = {
      target: { conceptIds: ['kc-domain'], errorStage: 'modeling' as const },
      similarMistakes: [{ evidence: { attemptId: 'a1', questionId: 'q1', chapterTitle: '换元定义域', submittedAt: '2026-11-28T00:00:00Z' }, inference: { errorStage: 'modeling' as const, matchBasis: ['concept', 'error_stage'] as ('concept' | 'error_stage')[], matchStrength: 'same_cause' as const } }],
    };
    const single = projectBacktraceFaultDrips(bt);
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({ conceptId: 'kc-domain', conceptTitle: '换元定义域', cardCount: 2, revocable: true, locksAdvancedTasks: false });
    const revokeRule = planRule({ kind: 'drip_revoke', dripId: single[0]!.dripId, conceptId: 'kc-domain' });
    expect(revokeRule).toEqual({ kind: 'drip_revoke', dripId: 'drip:a1:kc-domain', conceptId: 'kc-domain' });
    expect(projectBacktraceFaultDrips(bt, { revokedIds: revokedDripIdsFromRules([revokeRule]) })).toEqual([]);
    expect(projectBacktraceFaultDrips({
      target: { conceptIds: ['kc-domain'], errorStage: 'modeling' },
      similarMistakes: [{ evidence: { attemptId: 'a3', questionId: 'q3', submittedAt: '2026-11-28T00:00:00Z' }, inference: { errorStage: 'modeling', matchBasis: ['error_stage'], matchStrength: 'similar_clue' } }],
    })).toEqual([]);
    expect(projectBacktraceFaultDrips({
      target: { conceptIds: ['kc-1', 'kc-2'], errorStage: 'modeling' },
      similarMistakes: [{ evidence: { attemptId: 'a2', questionId: 'q2', submittedAt: '2026-11-28T00:00:00Z' }, inference: { errorStage: 'modeling', matchBasis: ['concept'], matchStrength: 'same_cause' } }],
    })).toEqual([]);
  });

  it('persists arbitrary data-driven discipline recipes without hardcoded subject enums and projects live allocations', () => {
    const quantumPhysics: SubjectTrackRecipe = {
      recipeId: 'custom-quantum-physics', subjectLabel: '量子力学与统计物理', totalBudgetMinutes: 60,
      tracks: [
        { track: 'memory', maxMinutes: 8, revisitDays: 2, enabled: true },
        { track: 'fluency', maxMinutes: 18, minMinutes: 6, revisitDays: 1, enabled: true },
        { track: 'construction', maxMinutes: 26, minMinutes: 10, revisitDays: 2, enabled: true },
        { track: 'context_input', maxMinutes: 8, revisitDays: 3, enabled: true },
      ],
    };
    const rule = planRule({ kind: 'recipe', recipe: quantumPhysics });
    expect(rule).toEqual({ kind: 'recipe', recipe: quantumPhysics });
    for (const bad of [
      { recipeId: 'bad', subjectLabel: '无效配方', totalBudgetMinutes: 30, tracks: [{ track: 'memory' as const, maxMinutes: 0, revisitDays: 1, enabled: true }] },
      { recipeId: 'dup', subjectLabel: '重复轨道', totalBudgetMinutes: 30, tracks: [{ track: 'memory' as const, maxMinutes: 10, revisitDays: 1, enabled: true }, { track: 'memory' as const, maxMinutes: 10, revisitDays: 1, enabled: true }] },
      { recipeId: 'bounds', subjectLabel: '上下限倒挂', totalBudgetMinutes: 30, tracks: [{ track: 'memory' as const, maxMinutes: 5, minMinutes: 10, revisitDays: 1, enabled: true }] },
    ]) expect(() => planRule({ kind: 'recipe', recipe: bad })).toThrow();

    const clock = { now: '2026-11-29T09:00:00Z', timeZone: 'Asia/Shanghai' };
    const goals = [{ id: 'g1', text: '民法典与商法案例实务', status: 'active' as const }];
    const defaultView = resolveTodayHostView(clock, [], goals, []);
    expect(defaultView.asymmetricRecipe.recipeId).toBe('default-goal-balanced');
    expect(defaultView.asymmetricRecipe.subjectLabel).toContain('民法典与商法案例实务');
    expect(resolveTodayHostView(clock, [rule], goals, []).asymmetricRecipe).toEqual(quantumPhysics);

    const alloc = projectTodayTrackAllocation(RECIPE_TEMPLATES.immersion_output, [
      { id: 'l1', title: '原典/案例讲义', topic: 'cases', kind: 'lesson', minutes: 12 },
      { id: 'r1', title: '易混术语速记', topic: 'terms', kind: 'review', minutes: 8 },
      { id: 'p1', title: '3分钟摸底', topic: 'terms', kind: 'probe', minutes: 5 },
    ]);
    expect(alloc).toMatchObject({ totalMinutesUsed: 25, supplyGapTracks: ['construction'], minutesByTrack: { context_input: 12, memory: 8, fluency: 5 } });
  });

  it('enforces saved recipe track switches, per-track caps & budgets inside planToday and mirrors scheduled items', () => {
    const mk = (id: string, topic: string, kind: PlanCandidate['kind'], minutes: number, retention = 0.4): PlanCandidate => ({
      id, title: id, topic, kind, minutes, durationBasis: 'test', input: 'write',
      open: { kind: 'activity', id, rev: 1 }, reason: 'r', evidence: ['e1'], delayImpact: 'low', retention,
    });
    const base = { now: '2026-11-29T09:00:00Z', timeZone: 'Asia/Shanghai', includeBuiltinPacks: false, constraints: { budget_min: null as number | null, locks: [] as string[], deadlines: [] as never[] } };
    const candidates = [mk('l1', 'cases', 'lesson', 10), mk('f1', 'drill-a', 'probe', 10), mk('f2', 'drill-b', 'probe', 10), mk('k1', 'synth', 'exam', 18)];
    const noContextRecipe: SubjectTrackRecipe = {
      recipeId: 'custom-no-context', subjectLabel: '无语境推导', totalBudgetMinutes: 35,
      tracks: [
        { track: 'memory', maxMinutes: 6, revisitDays: 2, enabled: true },
        { track: 'fluency', maxMinutes: 15, revisitDays: 1, enabled: true },
        { track: 'construction', maxMinutes: 20, revisitDays: 2, enabled: true },
        { track: 'context_input', maxMinutes: 0, revisitDays: 7, enabled: false },
      ],
    };
    const planned = planToday({ ...base, rules: [{ kind: 'recipe', recipe: noContextRecipe }], candidates });
    const scheduledIds = planned.items.map(i => i.candidate.id);
    expect(scheduledIds).not.toContain('l1');
    expect(scheduledIds.filter(id => id === 'f1' || id === 'f2')).toHaveLength(1);
    expect(scheduledIds).toContain('k1');
    expect(planned.budgetMinutes).toBe(35);

    const deferredPlan = planToday({
      ...base, constraints: { budget_min: 15, locks: ['l1'], deadlines: [] },
      rules: [{ kind: 'recipe', recipe: noContextRecipe }, { kind: 'defer', until: '2026-12-02', activityId: 'k1' }, { kind: 'defer', until: '2026-12-02', activityId: 'concept:c1' }],
      candidates: [...candidates, mk('concept:c1@2', 'reentry-c1', 'probe', 5)],
    });
    expect(deferredPlan.protectedItems.map(c => c.id)).toContain('l1');
    expect(deferredPlan.items.map(i => i.candidate.id)).not.toEqual(expect.arrayContaining(['k1']));
    expect(deferredPlan.items.map(i => i.candidate.id)).not.toContain('concept:c1@2');
    const mirrored = projectTodayTrackAllocation(noContextRecipe, [...deferredPlan.protectedItems, ...deferredPlan.items.map(i => i.candidate)], deferredPlan.budgetMinutes);
    expect(mirrored).toMatchObject({ totalBudgetMinutes: 15, minutesByTrack: { context_input: 10, construction: 0 } });
    expect(mirrored.supplyGapTracks).toContain('construction');

    const floorRecipe: SubjectTrackRecipe = {
      recipeId: 'floor-and-cadence', subjectLabel: '保底与复访测试', totalBudgetMinutes: 20,
      tracks: [{ track: 'memory', maxMinutes: 10, minMinutes: 10, revisitDays: 3, enabled: true }, { track: 'fluency', maxMinutes: 20, revisitDays: 1, enabled: true }],
    };
    const floorCandidates = [mk('m1', 'mem', 'review', 10, 0.8), mk('f1', 'fl1', 'probe', 10), mk('f2', 'fl2', 'probe', 10)];
    expect(planToday({ ...base, rules: [{ kind: 'recipe', recipe: floorRecipe }], candidates: floorCandidates }).items.map(i => i.candidate.id)).toContain('m1');
    expect(planToday({ ...base, rules: [{ kind: 'recipe', recipe: floorRecipe }], lastCompletedByTrack: { memory: '2026-11-28' }, candidates: floorCandidates }).items.map(i => i.candidate.id)).not.toContain('m1');
  });
});
