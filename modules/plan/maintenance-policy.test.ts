import { describe, expect, it } from 'vitest';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { projectMetacognitivePatterns } from './views/metacognitive-patterns.ts';
import { flowFact } from '../learner/test/evidence.ts';
import {
  buildMaintenanceContext,
  budgetYellowProposals,
  extractMaintenanceInputFromFlow,
  chooseTextbookMaintenanceTarget,
  planMaintenanceActions,
  type MaintenanceBuildInput,
  type MaintenanceConceptInput,
} from './views/maintenance-policy.ts';

const NOW = Date.parse('2026-11-24T12:00:00Z');
const mkConcept = (id: string, o: Partial<MaintenanceConceptInput> = {}): MaintenanceConceptInput => (
  { id, title: `概念-${id}`, summary: '已有摘要', masteryLevel: 'developing', attemptCount: 0, errorStages: [], ...o }
);
const baseInput = (o: Partial<MaintenanceBuildInput> = {}): MaintenanceBuildInput => ({
  currentDate: '2026-11-24', nowMs: NOW, lastRunAtMs: NOW - 40 * 60_000, lastRunTick: '10', latestSignalTick: '10',
  concepts: [
    mkConcept('c-solid', { masteryLevel: 'solid', attemptCount: 3 }), mkConcept('c-nosum', { summary: '' }),
    mkConcept('c-iso', { masteryLevel: 'unknown' }), mkConcept('c-weak', { masteryLevel: 'fragile', attemptCount: 1 }),
    mkConcept('c-err', { masteryLevel: 'fragile', attemptCount: 2, errorStages: ['modeling'] }),
  ],
  edges: [{ fromId: 'c-solid', toId: 'c-weak', kind: 'prereq_of' }, { fromId: 'c-nosum', toId: 'c-err', kind: 'related_to' }],
  recentSignals: [{ id: 's-1', kind: 'attempt', title: '力学卷', excerpt: '有 1 道错题', tick: '10' }],
  ...o,
});

describe('modules/plan/maintenance-policy (Track AO-2A)', () => {
  it('gates triggers strictly on carePaused, empty concepts, cooldowns, new signals, and idle backlog', () => {
    const newSig = {
      latestSignalTick: '15',
      recentSignals: [{ id: 's-new', kind: 'misconception' as const, title: '新错因', excerpt: '受力漏画', tick: '15' }],
    };
    for (const o of [
      { carePaused: true },
      { concepts: [] },
      { lastRunAtMs: NOW - 10 * 60_000 },
      { lastRunAtMs: NOW - 2 * 60_000, ...newSig },
      {
        concepts: [mkConcept('c1', { masteryLevel: 'solid', summary: '' }), mkConcept('c2', { masteryLevel: 'solid' })],
        edges: [{ fromId: 'c1', toId: 'c2', kind: 'prereq_of' as const }],
      },
    ])
      expect(buildMaintenanceContext(baseInput(o))).toBeNull();

    const onSignal = buildMaintenanceContext(baseInput({ lastRunAtMs: NOW - 6 * 60_000, ...newSig }));
    expect(onSignal?.trigger).toBe('new_signal');
    expect(onSignal?.concepts.map(c => c.id)).toEqual(['c-err', 'c-weak', 'c-iso', 'c-nosum', 'c-solid']);
    expect(buildMaintenanceContext(baseInput())?.trigger).toBe('idle_cruise');
  });
});

describe('modules/plan budgetYellowProposals (MAN-113 Horvitz 注意力预算硬顶)', () => {
  it('goes fully silent during shield phase, carePaused or suppressDiffs without surfacing even dots or expired entries', () => {
    const nowMs = Date.parse('2026-12-09T12:00:00Z');
    const proposals = [{ id: 'p-1', createdAtMs: nowMs - 1000 }, { id: 'p-old', createdAtMs: nowMs - 20 * 86_400_000 }];
    for (const guard of [
      { nowMs, campaignPhase: 'shield' },
      { nowMs, carePaused: true },
      { nowMs, suppressDiffs: true },
    ]) {
      const out = budgetYellowProposals(proposals, guard);
      expect([out.expanded, out.dots, out.expired]).toEqual([[], [], []]);
      expect(out.suppressed).toBe(true);
    }
    expect(budgetYellowProposals(proposals, { nowMs, campaignPhase: 'converge' }).suppressed).toBe(false);
    expect(budgetYellowProposals(proposals, { nowMs, campaignPhase: 'shield', suppressDiffs: false }).expanded).toEqual([]);
  });

  it('expires low-priority unattended proposals after exactly 14 days and treats unknown timestamps as fresh', () => {
    const nowMs = Date.parse('2026-12-09T12:00:00Z');
    const exact = nowMs - 14 * 86_400_000;
    const out = budgetYellowProposals(
      [
        { id: 'p-boundary-alive', createdAtMs: exact },
        { id: 'p-expired', createdAtMs: exact - 1 },
        { id: 'p-ancient', createdAtMs: 0 },
        { id: 'p-unknown' },
        { id: 'p-nan', createdAtMs: Number.NaN },
        { id: 'p-future', createdAtMs: nowMs + 86_400_000 },
      ],
      { nowMs },
    );
    expect(out.expired.map(p => p.id).sort()).toEqual(['p-ancient', 'p-expired']);
    expect([...out.expanded, ...out.dots].map(p => p.id).sort()).toEqual(['p-boundary-alive', 'p-future', 'p-nan', 'p-unknown'].sort());
    expect(out.expired.some(p => p.id === 'p-boundary-alive')).toBe(false);
  });
});

it('MAN-129 新鲜碎片优先，已入教材不重复选，不触碰自留页，不读取私密标题', () => {
  const grant = ['teaching'];
  const material = (id: string, savedAt: number, title = '速度') => ({
    ...flowFact(id, 'activity.textMaterial', '3', { title, savedAt: new Date(savedAt).toISOString(), text: '方向' }), purpose: grant,
  });
  const snap = indexRecordFlowSnapshot([
    flowFact('c', 'content.asset', '1', { kind: 'concept', title: '速度' }),
    material('old', NOW - 74 * 3600000), material('fresh', NOW - 1), material('absorbed', NOW - 2),
    { ...flowFact('private', 'activity.textMaterial', '5', {
      purposePreset: 'turn_only', get title(): string { throw new Error('读取私密标题'); },
      get text(): string { throw new Error('读取私密正文'); },
    }), purpose: grant },
    flowFact('page', 'content.textbookPage', '2', { title: '讲义', basis: [{ id: 'c' }, { id: 'absorbed' }] }),
  ], []);
  const flow = extractMaintenanceInputFromFlow(snap, { currentDate: '2026-11-24', nowMs: NOW, lastRunTick: '5' });
  expect(chooseTextbookMaintenanceTarget(snap, flow, false)).toMatchObject({ pageId: 'page', sourceIds: ['fresh', 'old'] });
  expect(chooseTextbookMaintenanceTarget(snap, flow, false, undefined, new Set(['page']))).toBeUndefined();
  expect(flow.recentSignals.map(s => s.id)).not.toContain('private');
});

describe('MAN-272 教研维护从研判到行动', () => {
  const page = { id: 'physics', title: '双杆', conceptIds: ['c-err'] };
  const other = { id: 'biology', title: '免疫调节', conceptIds: ['c-solid'] };
  const context = buildMaintenanceContext(baseInput({ textbookPages: [other, page] }))!;
  const noop = { shouldAct: false, rationale: '无需维护', suggestedEdges: [] };

  it('无对应页只对明确缺口补题，服从额度和停机', () => {
    const weak = mkConcept('weak', { masteryLevel: 'fragile', linkedQuestionCount: 0 });
    const input = { ...context, concepts: [weak], textbookPages: [other] };
    expect(planMaintenanceActions(noop, input)).toMatchObject({ questionGap: weak, textbookUpdates: [] });
    expect(planMaintenanceActions(noop, input, { maxQuestionDrafts: 0 }).shouldAct).toBe(false);
    expect(planMaintenanceActions(noop, { ...input, concepts: [mkConcept('c-solid')] }).shouldAct).toBe(false);
    expect(buildMaintenanceContext(baseInput({ carePaused: true }), { force: true })).toBeNull();
  });
});

it('MAN-385 只计关联到当前作答的会话，概念标签区分学科，主题和重复提交不补门槛', () => {
  const flow = (tags: string[], sessions: string[] = ['a', 'b', 'c'], posttest = false) => {
    const attempts = tags.map((tag, i) => {
      const cid = 'c' + i;
      const type = posttest ? 'activity.retentionPosttestSubmission' : 'activity.workbookAttempt';
      return [
        flowFact(cid, 'content.asset', '1', { kind: 'concept', title: cid, tags: [tag] }),
        flowFact(String(i), type, '2', {
          paper: { questions: [{ id: 'q', conceptIds: [cid] }] }, feedback: [{ questionId: 'q', result: 'incorrect' }],
        }),
        flowFact('turn' + i, 'activity.studyTurn', '3', {
          sessionId: sessions[i], currentObject: { kind: 'attempt', id: String(i), rev: 1 },
        }),
      ];
    });
    const snap = indexRecordFlowSnapshot(attempts.flat(), tags.map((_, i) => ({
      id: 'g' + i, slotKey: String(i), slotType: 'activity.workbookRubricAssessment',
      value: { attemptId: String(i), questionId: 'q', verdict: 'incorrect', errorStage: 'reading' },
    })));
    const workbookEvidence = new Map(tags.map((_, i) => [i + ':1:q', { helpLevel: 'independent', concepts: new Set(['c' + i]) }]));
    return { ...snap, workbookEvidence };
  };
  const habits = (snap: ReturnType<typeof flow>) => projectMetacognitivePatterns({ snap }).metacognitiveHabits;
  const a = '学科：Ａ', b = 'discipline:B';
  expect(habits(flow([a]))).toEqual([]);
  const single = projectMetacognitivePatterns({
    snap: flow([]), observations: [{ id: 'one', itemId: 'q', confidence: 'high', helpLevel: 'independent', verdict: 'incorrect' }],
  });
  expect(single.metacognitiveHabits).toEqual([]);
  expect(single.masteryIllusionAlerts[0]).toMatchObject({ recommendedAction: 'discriminator_probe', evidenceIds: ['one'] });
  expect(habits(flow([a, a, a], []))).toEqual([]);
  expect(habits(flow([a, b], ['s', 's']))).toEqual([]);
  expect(habits(flow([a, 'subject:a']))).toEqual([]);
  expect(habits(flow(['主题：x', '主题：y']))).toEqual([]);
  expect(habits(flow([a, b]))[0]).toMatchObject({ crossSubject: true, subjects: ['a', 'b'], sessionCount: 2 });
  expect(habits(flow(['', '学科：未知', ''], ['a', 'b', 'c'], true))[0]).toMatchObject({ crossSubject: false, subjects: [] });
  const snap = flow([a, a, a, a], ['x', 'y', 'z', 'z']);
  expect(habits(snap)[0]).toMatchObject({ crossSubject: false, subjects: ['a'], sessionCount: 3, evidenceCount: 4 });
  expect(habits({ ...snap, suppressedConceptIds: new Set(['c0']) })).toEqual([]);
  expect(habits({ ...snap, suppressedErrorKeys: new Set(['c0:0:q']) })).toEqual([]);
  expect(habits({ ...snap, suppressedErrorKeys: new Set(['old:0:q']) })).toEqual([]);
});
