import { describe, expect, it } from 'vitest';
import {
  applyCampaignPhaseGate,
  isScopeDormant,
  normalizeCampaignArcPhase,
  resolveCampaignArc,
  toLegacyCampaignPhase,
} from './views/campaign-arc.ts';
import { evaluateCapacityLedger } from './views/capacity-ledger.ts';
import { applySchoolPulseRelief, computeSchoolPulse, type RecentSchoolIngest } from './views/school-pulse.ts';
import { detectStrategicInflection, MAX_YEARLY_ALIGNMENT_CARDS, projectStrategicAlignment } from './views/strategic-alignment.ts';
import {
  applyTriageToCandidates,
  attributeExamLoss,
  createEmptyTriagePolicy,
  getStrategicBlankScopeIds,
  proposeStopLossTriage,
  upsertTriageEntry,
} from './views/triage-policy.ts';

describe('MAN-19 Cross-Semester Strategic Director', () => {
  it('walks virtual clock sync -> integrate -> converge -> shield -> reset and gates blind spots & dormant scopes', () => {
    const exams = [{ ref: 'final-1', date: '2026-06-20', title: '期末大考', major: true }];
    const dormantScopes = [{ scopeId: 'last-sem-trig', label: '上学期三角函数', wakeupDaysBeforeExam: 30 }];

    const atSync = resolveCampaignArc({ now: '2026-05-01T09:00:00Z', exams, dormantScopes });
    expect(atSync.phase).toBe('sync');
    expect(isScopeDormant('last-sem-trig', dormantScopes, atSync.daysToMajorExam)).toBe(true);
    expect(atSync.activeDormantScopeIds).toEqual(['last-sem-trig']);

    const atIntegrate = resolveCampaignArc({ now: '2026-05-25T09:00:00Z', exams, dormantScopes });
    expect(atIntegrate.phase).toBe('integrate');
    expect(atIntegrate.wokenScopeIds).toEqual(['last-sem-trig']);

    const atConverge = resolveCampaignArc({ now: '2026-06-08T09:00:00Z', exams, dormantScopes });
    expect(atConverge.phase).toBe('converge');
    expect(atConverge.policy.allowNewBlindSpots).toBe(false);
    expect(atConverge.policy.midTierConvergenceRatio).toBe(0.8);
    const gated = applyCampaignPhaseGate(
      [
        { id: 'known-mid', scopeId: 'calculus', masteryState: 'observed' },
        { id: 'new-blind', scopeId: 'conic', isNewBlindSpot: true, masteryState: 'unknown' },
      ],
      atConverge,
    );
    expect(gated.admitted.map(c => c.id)).toEqual(['known-mid']);
    expect(gated.blocked).toEqual([{ id: 'new-blind', reason: 'converge_no_new_blind_spot' }]);

    const atShield = resolveCampaignArc({ now: '2026-06-19T09:00:00Z', exams, dormantScopes });
    expect(atShield.phase).toBe('shield');
    expect(atShield.policy.calmShield).toBe(true);
    expect(atShield.policy.suppressDiffs).toBe(true);

    const atReset = resolveCampaignArc({ now: '2026-06-22T09:00:00Z', exams, dormantScopes });
    expect(atReset.phase).toBe('reset');
    expect(toLegacyCampaignPhase(atReset.phase)).toBe('decompress');
    expect(normalizeCampaignArcPhase('foundation')).toBe('sync');
    expect(normalizeCampaignArcPhase('taper')).toBe('shield');
  });

  it('enforces 4-tier triage, max 3 focus fronts, zero urgency & planned concession for capped/parked', () => {
    let policy = createEmptyTriagePolicy();
    for (const [idx, id] of ['f1', 'f2', 'f3', 'f4'].entries()) {
      policy = upsertTriageEntry(policy, { scopeId: id, tier: 'invest', updatedAt: `2026-05-0${idx + 1}T00:00:00Z` }).policy;
    }
    expect(policy.entries.filter(e => e.tier === 'focus')).toHaveLength(3);

    policy = upsertTriageEntry(policy, {
      scopeId: 'conic-last',
      tier: 'capped',
      capBoundary: '只拿前 4 分',
      updatedAt: '2026-05-05T00:00:00Z',
    }).policy;
    policy = upsertTriageEntry(policy, {
      scopeId: 'olympiad-opt',
      tier: 'strategic_blank',
      revisitCondition: '暑假复议',
      updatedAt: '2026-05-06T00:00:00Z',
    }).policy;
    expect([...getStrategicBlankScopeIds(policy)].sort()).toEqual(['conic-last', 'olympiad-opt']);

    const triaged = applyTriageToCandidates(
      [
        { id: 'c1', scopeId: 'f2', schedulingUrgency: 1 },
        { id: 'c2', scopeId: 'conic-last', schedulingUrgency: 2 },
        { id: 'c3', scopeId: 'olympiad-opt', schedulingUrgency: 3 },
      ],
      policy,
    );
    expect(triaged.admitted.map(c => c.id)).toEqual(['c1']);
    expect(triaged.suppressed.every(c => c.effectiveUrgency === 0)).toBe(true);
    expect(attributeExamLoss('conic-last', policy)).toMatchObject({ attribution: 'planned_concession', guiltFree: true });

    const proposal = proposeStopLossTriage(
      [{ scopeId: 'hard-proof', label: '导数放缩压轴', minutesSpentRecent: 120, masteryGainRecent: 0.02, examWeight: 6 }],
      policy,
      'converge',
    );
    expect(proposal?.suggestedTier).toBe('capped');
  });

  it('evaluates $0 capacity ledger with zero burndown charts and 3-line stop-loss order above 1.5x', () => {
    const healthy = evaluateCapacityLedger({
      subjects: [
        { subjectId: 'math', label: '数学', posture: 'attack', requiredHours: 16 },
        { subjectId: 'chem', label: '化学', posture: 'passive', requiredHours: 20 },
      ],
      weeklyAvailableHours: 6,
      weeksRemaining: 2,
    });
    expect(healthy.status).toBe('healthy');
    expect(healthy.stopLossOrder).toBeNull();
    expect(healthy.showBurndownChart).toBe(false);

    const overbooked = evaluateCapacityLedger({
      subjects: [
        { subjectId: 'math', label: '数学', posture: 'attack', requiredHours: 24, roiScore: 0.9 },
        { subjectId: 'phys', label: '物理', posture: 'attack', requiredHours: 20, roiScore: 0.7 },
        { subjectId: 'bio', label: '生物', posture: 'hold', requiredHours: 16, roiScore: 0.3 },
      ],
      weeklyAvailableHours: 6,
      weeksRemaining: 2,
    });
    expect(overbooked.status).toBe('overbooked');
    expect(overbooked.stopLossOrder?.lines).toHaveLength(3);
    expect(overbooked.stopLossOrder?.optionA.targetSubjectId).toBe('bio');
    expect(overbooked.stopLossOrder?.optionB.targetSubjectId).toBe('phys');
  });

  it('MAN-312 未确认来源的练习不改变校内进度，也不能和一次纸卷交入凑够减负阈值', () => {
    const now = '2026-05-10T12:00:00Z';
    const digital = { id: 'attempt', chapterId: '数列', ingestedAt: now, itemCount: 12 };
    const paper = { id: 'scan', chapterId: '数列', ingestedAt: now, sourceKind: 'paper' as const };
    const pulse = (items: readonly RecentSchoolIngest[]) =>
      computeSchoolPulse({ now, recentIngests10d: items });
    expect(pulse([digital])).toMatchObject({ activeChapterId: null, relievedChapters: [], autoRelievedChapterIds: [] });
    expect(pulse([digital, paper]).relievedChapters).toEqual([]);
    expect(pulse([digital, { ...paper, itemCount: 5 }]).relievedChapters).toMatchObject([{ chapterId: '数列', hitsLast5d: 2 }]);
  });

  it('computes silent school pulse: 5d high-freq auto-relief + 1-unit weak-prereq paving with zero unknown probing', () => {
    const pulse = computeSchoolPulse({
      now: '2026-05-10T12:00:00Z',
      recentIngests10d: [
        { id: 'i1', sourceKind: 'notes', chapterId: 'ch3', chapterLabel: '数列', ingestedAt: '2026-05-07T10:00:00Z' },
        { id: 'i2', sourceKind: 'homework', chapterId: 'ch3', chapterLabel: '数列', ingestedAt: '2026-05-09T10:00:00Z' },
      ],
      chapterSequence: [
        { chapterId: 'ch3', label: '数列', prerequisiteIds: [] },
        { chapterId: 'ch4', label: '导数应用', prerequisiteIds: ['p-func', 'p-ineq', 'p-unknown', 'p-steady'] },
      ],
      knownWeakPrereqs: [
        { conceptId: 'p-func', label: '函数单调性', state: 'observed', status: 'fragile', retention: 0.45 },
        { conceptId: 'p-ineq', label: '均值不等式', state: 'observed', status: 'fading', retention: 0.52 },
        { conceptId: 'p-unknown', label: '未摸底先修', state: 'unknown', status: 'unknown' },
        { conceptId: 'p-steady', label: '基础求导', state: 'observed', status: 'steady', retention: 0.94 },
      ],
    });
    expect(pulse.autoRelievedChapterIds).toEqual(['ch3']);
    expect(pulse.lookaheadPaving.map(p => p.conceptId)).toEqual(['p-func', 'p-ineq']);

    const relief = applySchoolPulseRelief(
      [
        { id: 'extra-1', chapterId: 'ch3', kind: 'practice' },
        { id: 'hw-1', chapterId: 'ch3', kind: 'schoolwork' },
      ],
      pulse,
    );
    expect(relief.relieved.map(c => c.id)).toEqual(['extra-1']);
    expect(relief.kept.map(c => c.id)).toEqual(['hw-1']);
  });

  it('emits quiet L2 3-min alignment brief only at real inflection points and respects yearly cap', () => {
    const snap = projectStrategicAlignment({
      now: '2026-06-08T09:00:00Z',
      campaign: { exams: [{ ref: 'e1', date: '2026-06-20', major: true }] },
      capacity: {
        subjects: [{ subjectId: 'math', label: '数学', posture: 'attack', requiredHours: 10 }],
        weeklyAvailableHours: 10,
        weeksRemaining: 2,
      },
      schoolPulse: { recentIngests10d: [] },
    });
    expect(snap.alignmentBrief?.inflection).toBe('d14_converge');
    expect(snap.alignmentBrief?.parkLayer).toBe('L2');
    expect(snap.alignmentBrief?.undoWindowMs).toBe(10_000);
    expect(
      detectStrategicInflection({
        now: '2026-06-08T09:00:00Z',
        arc: snap.campaignArc,
        ledger: snap.capacityLedger,
        shownCountThisYear: MAX_YEARLY_ALIGNMENT_CARDS,
      }),
    ).toBeNull();
  });
});
