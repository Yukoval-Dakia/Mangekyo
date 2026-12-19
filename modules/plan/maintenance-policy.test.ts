import { describe, expect, it } from 'vitest';
import {
  collectGraphConceptSources, conceptQuestionInventory, indexRecordFlowSnapshot, projectRecordFlow,
} from '@mangekyo/module-learner/views/record-flow';
import { projectGraphAndBankCandidates } from './views/graph-candidates.ts';
import { projectTodayCandidates } from './views/today.ts';
import { resolveTodayHostView } from './views/today-extras.ts';
import { projectStrategicAlignment } from './views/strategic-alignment.ts';
import { projectMetacognitivePatterns } from './views/metacognitive-patterns.ts';
import { flowEdge, flowFact } from '../learner/test/evidence.ts';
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

  it('MAN-675 空决策、无效建议都不补教材或调用出题，显式草稿受库存和冷却约束', () => {
    const weak = mkConcept('weak', { masteryLevel: 'fragile', linkedQuestionCount: 0 });
    for (const input of [context, { ...context, concepts: [weak], textbookPages: [other] }]) {
      for (const shouldAct of [false, true]) {
        const plan = planMaintenanceActions({ ...noop, shouldAct }, input);
        expect(plan).toMatchObject({ shouldAct: false, textbookUpdates: [], questionDrafts: [] });
        expect(plan).not.toHaveProperty('questionGap');
      }
    }
    const question = { conceptId: weak.id, prompt: '1+1', answer: '2', explanation: '相加', rationale: '检查' };
    const proposal = { ...noop, shouldAct: true, suggestedQuestions: [question, { ...question, prompt: '3+1' }] };
    const draft = (linkedQuestionCount: number, consumedQuestionCount: number, recent = false) => {
      const concept = {
        ...weak, linkedQuestionCount, consumedQuestionCount, attemptCount: 42, errorStages: ['reading'],
      };
      return planMaintenanceActions(proposal, { ...context, concepts: [concept] }, {
        recentQuestionConcepts: new Set(recent ? [weak.id] : []),
      }).questionDrafts;
    };
    expect(draft(0, 0)).toHaveLength(1);
    expect(draft(2, 1)).toHaveLength(1);
    expect([draft(41, 41), draft(1, 0), draft(3, 1), draft(0, 0, true)]).toEqual([[], [], [], []]);
    expect(buildMaintenanceContext(baseInput({ carePaused: true }), { force: true })).toBeNull();
  });
});

it('MAN-675 题版引用与考查边只计一次，作答时间进入今日排序，轮换不挤掉复学主题', () => {
  const snap = indexRecordFlowSnapshot([
    flowFact('old', 'content.asset', '1', { kind: 'concept', title: '旧概念' }),
    flowFact('q', 'content.asset', '2', { kind: 'question', title: '题', basis: [{ id: 'old' }] }),
    flowEdge('e', '3', 'targets_concept', 'question', 'q', 'concept', 'old'),
    flowFact('a', 'activity.workbookAttempt', '4', {
      submittedAt: '2026-03-01T10:00:00Z', feedback: [{ questionId: 'item', result: 'correct' }],
      paper: { questions: [{ id: 'item', sourceQuestionRef: { id: 'q', rev: 1 }, conceptIds: ['old'] }] },
    }),
  ], []);
  const flow = extractMaintenanceInputFromFlow(snap, {
    currentDate: '2026-11-24', nowMs: NOW, questionInventory: conceptQuestionInventory(snap, new Set(['q'])),
  });
  expect(flow.concepts[0]).toMatchObject({ linkedQuestionCount: 1, consumedQuestionCount: 1 });
  const source = collectGraphConceptSources(snap)[0]!;
  const hot = Array.from({ length: 8 }, (_, i) => ({
    ...source, id: 'hot' + i, subject: '数学', lastAttemptAt: '2026-11-23',
    masteryLevel: 'fragile' as const, retrievability: 0.9,
  }));
  const old = { ...source, masteryLevel: 'solid' as const, subject: '数学' };
  const sources = [...hot, old, ...['物理', '历史'].map(subject => ({ ...hot[0]!, id: subject, subject }))];
  const pick = (day: string) => projectGraphAndBankCandidates(sources, [], { day, motifConceptId: 'hot7' })
    .map(c => c.open?.id);
  const a = pick('2026-11-24'), b = pick('2026-11-25');
  expect(a).toHaveLength(6);
  expect(a[0]).toBe('hot7');
  expect(a).toContain('old');
  expect(new Set([a.at(-1), b.at(-1)])).toEqual(new Set(['物理', '历史']));
  const month = Array.from({ length: 28 }, (_, i) => pick(new Date(NOW + i * 86_400_000).toISOString().slice(0, 10)));
  expect(new Set(month.flat()).size).toBe(sources.length);
});

it('MAN-675 重做同一题 20 次不会挤掉更早的消费记录，旧版和待批题不算消费', () => {
  const ids = ['a', 'b', 'c', 'd'];
  const snap = indexRecordFlowSnapshot([
    flowFact('k', 'content.asset', '1', { kind: 'concept', title: '速度' }),
    ...ids.map(id => flowFact(id, 'content.asset', '2', { kind: 'question', title: id, basis: [{ id: 'k' }] })),
    ...['a', 'c', 'd', ...Array<string>(20).fill('b')].map((id, i) =>
      flowFact('attempt' + i, 'activity.workbookAttempt', String(3 + i), {
        submittedAt: new Date(NOW - 100000 + i).toISOString(),
        feedback: [{ questionId: 'q', result: id === 'd' ? 'pending' : 'incorrect' }],
        paper: { questions: [{ id: 'q', sourceQuestionRef: { id, rev: id === 'c' ? 2 : 1 }, conceptIds: ['k'] }] },
      })),
  ], []);
  expect(projectRecordFlow('k', snap)?.attempts).toHaveLength(20);
  expect(conceptQuestionInventory(snap, new Set(ids)).get('k')).toEqual({
    linkedQuestionCount: 4, consumedQuestionCount: 2,
  });
});

it('MAN-675 图谱 4+2 轮换的未知摸底题在收敛和护航阶段都让路', () => {
  const now = new Date(NOW).toISOString(), day = now.slice(0, 10);
  const view = resolveTodayHostView({ now, day }, [], [], []);
  const pool = projectGraphAndBankCandidates(Array.from({ length: 8 }, (_, i) => ({
    id: String(i), rev: 1, title: '概念' + i, masteryLevel: i < 4 ? 'fragile' : 'unknown',
    linkedAttemptCount: 0, linkedQuestionCount: 1, retrievability: null, errorStageCount: 0,
  })), [], { day });
  const signals = {
    carePaused: false, refusedTopics: [], refusalNotices: [], preferredFormat: null, preferRoam: false,
    eveningCutoffHour: null, goalText: null, ruleDirectives: [], rubricTopics: [], mistakeCrystals: [],
    cognitionCues: [], optimalStopMinutes: null, fatigue: null, totalEstimatedTokens: 0,
  };
  const pick = (manualOverride: 'sync' | 'shield' | 'converge') =>
    projectTodayCandidates(pool, view, [], day, null, signals, projectStrategicAlignment({
      now, campaign: { manualOverride }, capacity: { subjects: [] }, schoolPulse: { recentIngests10d: [] },
    })).candidates;
  expect(pick('sync').filter(c => c.kind === 'probe')).toHaveLength(2);
  for (const phase of ['shield', 'converge'] as const) {
    expect(pick(phase)).toEqual(pool.filter(c => c.kind === 'review'));
  }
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
