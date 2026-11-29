import { describe, expect, it } from 'vitest';
import {
  allocateAsymmetricTracks,
  projectFaultMicrocardDrips,
  SUBJECT_RECIPE_PRESETS,
  type RecipeCandidate,
} from './asymmetric-recipe.ts';
import { projectBacktraceFaultDrips } from './backtrace-drip-host.ts';
import { planRule } from './rules.ts';
import { projectTodayTrackAllocation, resolveTodayHostView } from './today-host-extras.ts';

describe('Wave C-3 asymmetric subject recipe & N6.2 fault microcard dripping', () => {
  const pool: readonly RecipeCandidate[] = [
    { id: 'm1', title: '易混词最小对立提取', topic: 'vocab', track: 'memory', minutes: 10, priority: 90 },
    { id: 'c1', title: '原版短语篇阅读', topic: 'reading', track: 'context_input', minutes: 12, priority: 85 },
    { id: 'f1', title: '结构化变式微练', topic: 'drill', track: 'fluency', minutes: 10, priority: 80 },
    { id: 'k1', title: '实验原理综合建构', topic: 'lab', track: 'construction', minutes: 18, priority: 95 },
    { id: 'k2', title: '未开课超纲章节', topic: 'future-unit', track: 'construction', minutes: 15, priority: 99 },
  ];

  it('produces three distinct schedules from data-only presets and protects scope & passive reading', () => {
    const lang = allocateAsymmetricTracks(
      { ...SUBJECT_RECIPE_PRESETS.language, inScopeTopics: ['vocab', 'reading', 'drill', 'lab'] },
      pool,
    );
    const chem = allocateAsymmetricTracks(
      { ...SUBJECT_RECIPE_PRESETS.chemistry, inScopeTopics: ['vocab', 'drill', 'lab'] },
      pool,
    );
    const math = allocateAsymmetricTracks(
      { ...SUBJECT_RECIPE_PRESETS.mathematics, inScopeTopics: ['vocab', 'drill', 'lab'] },
      pool,
    );

    expect(lang.outOfScopeCandidateIds).toEqual(['k2']);
    expect(lang.minutesByTrack.context_input).toBe(12);
    expect(lang.items.find((i) => i.id === 'c1')?.grantsMasteryEvidence).toBe(false);
    expect(chem.minutesByTrack.memory).toBe(10);
    expect(chem.minutesByTrack.construction).toBe(18);
    expect(chem.minutesByTrack.context_input).toBe(0);
    expect(math.minutesByTrack.memory).toBe(0); // 10m exceeds math 6m cap -> honest supply gap
    expect(math.supplyGapTracks).toContain('memory');
    expect(math.minutesByTrack.construction).toBe(18);

    const emptyScope = allocateAsymmetricTracks(
      { ...SUBJECT_RECIPE_PRESETS.mathematics, inScopeTopics: [] },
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

  it('honors persisted recipe rule over goal text regex and projects live track allocations', () => {
    const rule = planRule({ kind: 'recipe', preset: 'chemistry' });
    expect(rule).toEqual({ kind: 'recipe', preset: 'chemistry' });
    expect(() => planRule({ kind: 'recipe', preset: 'physics' })).toThrow();

    const view = resolveTodayHostView(
      { now: '2026-11-29T09:00:00Z', timeZone: 'Asia/Shanghai' },
      [rule],
      [{ id: 'g1', text: '雅思英语阅读冲刺', status: 'active' }],
      [],
    );
    expect(view.asymmetricRecipe.recipeId).toBe('preset-chemistry');

    const alloc = projectTodayTrackAllocation(SUBJECT_RECIPE_PRESETS.language, [
      { id: 'l1', title: '原版短文讲义', topic: 'reading', kind: 'lesson', minutes: 12 },
      { id: 'r1', title: '易混词速记', topic: 'vocab', kind: 'review', minutes: 8 },
      { id: 'p1', title: '3分钟摸底', topic: 'vocab', kind: 'probe', minutes: 5 },
    ]);
    expect(alloc.minutesByTrack.context_input).toBe(12);
    expect(alloc.minutesByTrack.memory).toBe(8);
    expect(alloc.minutesByTrack.fluency).toBe(5);
    expect(alloc.totalMinutesUsed).toBe(25);
    expect(alloc.supplyGapTracks).toEqual(['construction']);
  });
});
