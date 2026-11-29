import { describe, expect, it } from 'vitest';
import {
  allocateAsymmetricTracks,
  projectFaultMicrocardDrips,
  RECIPE_TEMPLATES,
  type RecipeCandidate,
  type SubjectTrackRecipe,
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
    const immersion = allocateAsymmetricTracks(
      { ...RECIPE_TEMPLATES.immersion_output, inScopeTopics: ['terms', 'cases', 'drill', 'synthesis'] },
      pool,
    );
    const mechanism = allocateAsymmetricTracks(
      { ...RECIPE_TEMPLATES.mechanism_synthesis, inScopeTopics: ['terms', 'drill', 'synthesis'] },
      pool,
    );
    const derivation = allocateAsymmetricTracks(
      { ...RECIPE_TEMPLATES.derivation_heavy, inScopeTopics: ['terms', 'drill', 'synthesis'] },
      pool,
    );

    expect(immersion.outOfScopeCandidateIds).toEqual(['k2']);
    expect(immersion.minutesByTrack.context_input).toBe(12);
    expect(immersion.items.find((i) => i.id === 'c1')?.grantsMasteryEvidence).toBe(false);
    expect(mechanism.minutesByTrack.memory).toBe(10);
    expect(mechanism.minutesByTrack.construction).toBe(18);
    expect(mechanism.minutesByTrack.context_input).toBe(0);
    expect(derivation.minutesByTrack.memory).toBe(0); // 10m exceeds 6m cap -> honest supply gap
    expect(derivation.supplyGapTracks).toContain('memory');
    expect(derivation.minutesByTrack.construction).toBe(18);

    const emptyScope = allocateAsymmetricTracks(
      { ...RECIPE_TEMPLATES.derivation_heavy, inScopeTopics: [] },
      pool,
    );
    expect(emptyScope.items).toEqual([]);
    expect(emptyScope.outOfScopeCandidateIds).toHaveLength(pool.length);
  });

  it('drips <=2 revocable microcards strictly from witnessed faults without locking advanced tasks', () => {
    const drips = projectFaultMicrocardDrips(
      [
        { attemptId: 'a1', questionId: 'q1', conceptId: 'kc-unloc', conceptTitle: '联合未定位', errorStage: 'modeling', witnessKind: 'unlocalized_joint', occurredAt: '2026-11-28T00:00:00Z' },
        { attemptId: 'a2', questionId: 'q2', conceptId: 'kc-rev', conceptTitle: '已撤权概念', errorStage: 'execution', witnessKind: 'direct_criterion', occurredAt: '2026-11-28T00:00:00Z' },
        { attemptId: 'a3', questionId: 'q3', conceptId: 'kc-domain', conceptTitle: '换元定义域约束', errorStage: 'modeling', witnessKind: 'direct_criterion', occurredAt: '2026-11-28T00:00:00Z', stabilizedCardCount: 2 },
      ],
      { revokedIds: new Set(['kc-rev']) },
    );
    expect(drips).toHaveLength(1);
    expect(drips[0]).toMatchObject({
      conceptId: 'kc-domain',
      cardCount: 2,
      revocable: true,
      locksAdvancedTasks: false,
      autoWritesMastery: false,
    });
    expect(drips[0]?.reentrySuggestion?.kind).toBe('reentry_isomorphic_variant');
  });

  it('projects single-KC backtrace drips and refuses unlocalized multi-KC or stage-only clues', () => {
    const single = projectBacktraceFaultDrips({
      target: { conceptIds: ['kc-domain'], errorStage: 'modeling' },
      similarMistakes: [
        { evidence: { attemptId: 'a1', questionId: 'q1', chapterTitle: '换元定义域', submittedAt: '2026-11-28T00:00:00Z' }, inference: { errorStage: 'modeling', matchBasis: ['concept', 'error_stage'], matchStrength: 'same_cause' } },
      ],
    });
    expect(single).toHaveLength(1);
    expect(single[0]).toMatchObject({ conceptId: 'kc-domain', conceptTitle: '换元定义域', cardCount: 2, revocable: true, locksAdvancedTasks: false });

    const revokeRule = planRule({ kind: 'drip_revoke', dripId: single[0]!.dripId, conceptId: 'kc-domain' });
    expect(revokeRule).toEqual({ kind: 'drip_revoke', dripId: 'drip:a1:kc-domain', conceptId: 'kc-domain' });
    const filtered = projectBacktraceFaultDrips(
      {
        target: { conceptIds: ['kc-domain'], errorStage: 'modeling' },
        similarMistakes: [
          { evidence: { attemptId: 'a1', questionId: 'q1', chapterTitle: '换元定义域', submittedAt: '2026-11-28T00:00:00Z' }, inference: { errorStage: 'modeling', matchBasis: ['concept', 'error_stage'], matchStrength: 'same_cause' } },
        ],
      },
      { revokedIds: revokedDripIdsFromRules([revokeRule]) },
    );
    expect(filtered).toEqual([]);

    const stageOnlyClue = projectBacktraceFaultDrips({
      target: { conceptIds: ['kc-domain'], errorStage: 'modeling' },
      similarMistakes: [
        { evidence: { attemptId: 'a3', questionId: 'q3', submittedAt: '2026-11-28T00:00:00Z' }, inference: { errorStage: 'modeling', matchBasis: ['error_stage'], matchStrength: 'similar_clue' } },
      ],
    });
    expect(stageOnlyClue).toEqual([]);

    const multi = projectBacktraceFaultDrips({
      target: { conceptIds: ['kc-1', 'kc-2'], errorStage: 'modeling' },
      similarMistakes: [
        { evidence: { attemptId: 'a2', questionId: 'q2', submittedAt: '2026-11-28T00:00:00Z' }, inference: { errorStage: 'modeling', matchBasis: ['concept'], matchStrength: 'same_cause' } },
      ],
    });
    expect(multi).toEqual([]);
  });

  it('persists arbitrary data-driven discipline recipes without hardcoded subject enums and projects live allocations', () => {
    const quantumPhysics: SubjectTrackRecipe = {
      recipeId: 'custom-quantum-physics',
      subjectLabel: '量子力学与统计物理',
      totalBudgetMinutes: 60,
      tracks: [
        { track: 'memory', maxMinutes: 8, revisitDays: 2, enabled: true },
        { track: 'fluency', maxMinutes: 18, minMinutes: 6, revisitDays: 1, enabled: true },
        { track: 'construction', maxMinutes: 26, minMinutes: 10, revisitDays: 2, enabled: true },
        { track: 'context_input', maxMinutes: 8, revisitDays: 3, enabled: true },
      ],
    };
    const rule = planRule({ kind: 'recipe', recipe: quantumPhysics });
    expect(rule).toEqual({ kind: 'recipe', recipe: quantumPhysics });

    // Rejects structurally invalid recipes (duplicate track, all disabled, min > max).
    expect(() =>
      planRule({
        kind: 'recipe',
        recipe: {
          recipeId: 'bad',
          subjectLabel: '无效配方',
          totalBudgetMinutes: 30,
          tracks: [{ track: 'memory', maxMinutes: 0, revisitDays: 1, enabled: true }],
        },
      }),
    ).toThrow();
    expect(() =>
      planRule({
        kind: 'recipe',
        recipe: {
          recipeId: 'dup',
          subjectLabel: '重复轨道',
          totalBudgetMinutes: 30,
          tracks: [
            { track: 'memory', maxMinutes: 10, revisitDays: 1, enabled: true },
            { track: 'memory', maxMinutes: 10, revisitDays: 1, enabled: true },
          ],
        },
      }),
    ).toThrow();
    expect(() =>
      planRule({
        kind: 'recipe',
        recipe: {
          recipeId: 'bounds',
          subjectLabel: '上下限倒挂',
          totalBudgetMinutes: 30,
          tracks: [{ track: 'memory', maxMinutes: 5, minMinutes: 10, revisitDays: 1, enabled: true }],
        },
      }),
    ).toThrow();

    // Without an explicit recipe rule, active goals get an honest balanced starter instead of a hardcoded subject guess.
    const defaultView = resolveTodayHostView(
      { now: '2026-11-29T09:00:00Z', timeZone: 'Asia/Shanghai' },
      [],
      [{ id: 'g1', text: '民法典与商法案例实务', status: 'active' }],
      [],
    );
    expect(defaultView.asymmetricRecipe.recipeId).toBe('default-goal-balanced');
    expect(defaultView.asymmetricRecipe.subjectLabel).toContain('民法典与商法案例实务');

    // Explicit custom recipe rule overrides the balanced default for any discipline.
    const customView = resolveTodayHostView(
      { now: '2026-11-29T09:00:00Z', timeZone: 'Asia/Shanghai' },
      [rule],
      [{ id: 'g1', text: '民法典与商法案例实务', status: 'active' }],
      [],
    );
    expect(customView.asymmetricRecipe).toEqual(quantumPhysics);

    const alloc = projectTodayTrackAllocation(RECIPE_TEMPLATES.immersion_output, [
      { id: 'l1', title: '原典/案例讲义', topic: 'cases', kind: 'lesson', minutes: 12 },
      { id: 'r1', title: '易混术语速记', topic: 'terms', kind: 'review', minutes: 8 },
      { id: 'p1', title: '3分钟摸底', topic: 'terms', kind: 'probe', minutes: 5 },
    ]);
    expect(alloc.minutesByTrack.context_input).toBe(12);
    expect(alloc.minutesByTrack.memory).toBe(8);
    expect(alloc.minutesByTrack.fluency).toBe(5);
    expect(alloc.totalMinutesUsed).toBe(25);
    expect(alloc.supplyGapTracks).toEqual(['construction']);
  });

  it('enforces saved recipe track switches, per-track caps & budgets inside planToday and mirrors scheduled items', () => {
    const mk = (id: string, topic: string, kind: PlanCandidate['kind'], minutes: number): PlanCandidate => ({
      id, title: id, topic, kind, minutes, durationBasis: 'test', input: 'write',
      open: { kind: 'activity', id, rev: 1 }, reason: 'r', evidence: ['e1'], delayImpact: 'low', retention: 0.4,
    });
    const candidates = [
      mk('l1', 'cases', 'lesson', 10),
      mk('f1', 'drill-a', 'probe', 10),
      mk('f2', 'drill-b', 'probe', 10),
      mk('k1', 'synth', 'exam', 18),
    ];
    const noContextRecipe: SubjectTrackRecipe = {
      recipeId: 'custom-no-context', subjectLabel: '无语境推导', totalBudgetMinutes: 35,
      tracks: [
        { track: 'memory', maxMinutes: 6, revisitDays: 2, enabled: true },
        { track: 'fluency', maxMinutes: 15, revisitDays: 1, enabled: true },
        { track: 'construction', maxMinutes: 20, revisitDays: 2, enabled: true },
        { track: 'context_input', maxMinutes: 0, revisitDays: 7, enabled: false },
      ],
    };
    const planned = planToday({
      now: '2026-11-29T09:00:00Z', timeZone: 'Asia/Shanghai', includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      rules: [{ kind: 'recipe', recipe: noContextRecipe }],
      candidates,
    });
    const scheduledIds = planned.items.map((i) => i.candidate.id);
    expect(scheduledIds).not.toContain('l1'); // context_input disabled
    expect(scheduledIds.filter((id) => id === 'f1' || id === 'f2')).toHaveLength(1); // fluency cap 15m blocks both 10m probes
    expect(scheduledIds).toContain('k1');
    expect(planned.budgetMinutes).toBe(35);

    // Deferring k1 + capping session to 15m + locking l1 must be mirrored honestly by track allocation.
    const deferredPlan = planToday({
      now: '2026-11-29T09:00:00Z', timeZone: 'Asia/Shanghai', includeBuiltinPacks: false,
      constraints: { budget_min: 15, locks: ['l1'], deadlines: [] },
      rules: [
        { kind: 'recipe', recipe: noContextRecipe },
        { kind: 'defer', until: '2026-12-02', activityId: 'k1' },
        { kind: 'defer', until: '2026-12-02', activityId: 'concept:c1' },
      ],
      candidates: [...candidates, mk('concept:c1@2', 'reentry-c1', 'probe', 5)],
    });
    expect(deferredPlan.protectedItems.map((c) => c.id)).toContain('l1'); // protected lock preserved
    expect(deferredPlan.items.map((i) => i.candidate.id)).not.toContain('k1');
    expect(deferredPlan.items.map((i) => i.candidate.id)).not.toContain('concept:c1@2');
    const mirrored = projectTodayTrackAllocation(
      noContextRecipe,
      [...deferredPlan.protectedItems, ...deferredPlan.items.map((i) => i.candidate)],
      deferredPlan.budgetMinutes,
    );
    expect(mirrored.totalBudgetMinutes).toBe(15);
    expect(mirrored.minutesByTrack.context_input).toBe(10); // protected lock counted
    expect(mirrored.minutesByTrack.construction).toBe(0);
    expect(mirrored.supplyGapTracks).toContain('construction');

    // Track minMinutes floor is respected under budget contention, and revisitDays cools down recently completed tracks.
    const floorRecipe: SubjectTrackRecipe = {
      recipeId: 'floor-and-cadence', subjectLabel: '保底与复访测试', totalBudgetMinutes: 20,
      tracks: [
        { track: 'memory', maxMinutes: 10, minMinutes: 10, revisitDays: 3, enabled: true },
        { track: 'fluency', maxMinutes: 20, revisitDays: 1, enabled: true },
      ],
    };
    const floorCandidates = [
      { ...mk('m1', 'mem', 'review', 10), retention: 0.8 },
      { ...mk('f1', 'fl1', 'probe', 10), retention: 0.4 },
      { ...mk('f2', 'fl2', 'probe', 10), retention: 0.4 },
    ];
    const withFloor = planToday({
      now: '2026-11-29T09:00:00Z', timeZone: 'Asia/Shanghai', includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      rules: [{ kind: 'recipe', recipe: floorRecipe }],
      candidates: floorCandidates,
    });
    expect(withFloor.items.map((i) => i.candidate.id)).toContain('m1'); // minMinutes floor satisfied despite lower score
    const cooledDown = planToday({
      now: '2026-11-29T09:00:00Z', timeZone: 'Asia/Shanghai', includeBuiltinPacks: false,
      constraints: { budget_min: null, locks: [], deadlines: [] },
      rules: [{ kind: 'recipe', recipe: floorRecipe }],
      lastCompletedByTrack: { memory: '2026-11-28' }, // 1 day < revisitDays=3
      candidates: floorCandidates,
    });
    expect(cooledDown.items.map((i) => i.candidate.id)).not.toContain('m1'); // yields to due fluency tracks
  });
});
