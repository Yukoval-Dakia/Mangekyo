import { describe, expect, it } from 'vitest';
import { indexRecordFlowSnapshot } from '@mangekyo/module-learner/views/record-flow';
import { flowEdge, flowFact } from '../learner/test/evidence.ts';
import { buildAuthoringBasis, type ConceptAuthoringOptions, type ConceptAuthoringQuery } from '../learner/views/authoring-basis.ts';

const buildConceptAuthoringContext = (
  query: ConceptAuthoringQuery, snap: Parameters<typeof buildAuthoringBasis>[0]['snap'], options: ConceptAuthoringOptions = {},
) => buildAuthoringBasis({ ...query, ...options, snap, heldFactIds: options.heldFactIds ?? new Set() });
import {
  buildMaintenanceContext, budgetYellowProposals, computeMaintenanceBasisDigest, extractMaintenanceInputFromFlow,
  chooseTextbookMaintenanceTarget, isMaintenanceCircuitOpen, planMaintenanceActions,
  type MaintenanceBuildInput, type MaintenanceConceptInput,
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

describe('MAN-278 首批活教材按学科选取概念', () => {
  const concept = (id: string, title: string, data = {}) =>
    flowFact(id, 'content.asset', '1', { kind: 'concept', title, ...data });
  function bootstrap(facts: ReturnType<typeof flowFact>[]) {
    const snap = indexRecordFlowSnapshot(facts, []);
    const input = extractMaintenanceInputFromFlow(snap, { currentDate: '2026-11-24', nowMs: NOW });
    const goal = { id: 'goal', rev: 1, text: '复习动量守恒' };
    const textbookTarget = chooseTextbookMaintenanceTarget(snap, input, true, goal)!;
    return buildMaintenanceContext({ ...input, textbookTarget })!;
  }

  it('优先匹配学科节点，跳过排名靠前的生物、化学与未标注概念', () => {
    const context = bootstrap([
      flowFact('p', 'content.asset', '1', { kind: 'discipline', title: '物理' }),
      flowFact('b', 'content.asset', '1', { kind: 'discipline', title: '生物' }),
      concept('a1', '动量守恒', { basis: [{ id: 'p' }] }),
      concept('a2', '免疫调节', { subject: '物理' }), concept('a3', '氧化还原', { subject: '化学' }),
      concept('a4', '未标注'), concept('a5', '冲量'),
      flowEdge('e1', '2', 'derived_from', 'concept', 'a2', 'discipline', 'b'),
      flowEdge('e2', '2', 'related_to', 'concept', 'a5', 'discipline', 'p'),
      flowEdge('e3', '2', 'related_to', 'concept', 'a1', 'concept', 'a2'),
      { ...flowFact('m', 'activity.textMaterial', '3', { title: '动量守恒例题', text: '碰撞' }), purpose: ['teaching'] },
      { ...flowFact('x', 'activity.textMaterial', '3', {
        title: '动量守恒与化学反应', text: '反应', subject: '化学',
      }), purpose: ['teaching'] },
    ]);
    expect(context.trigger).toBe('empty_textbook_bootstrap');
    expect(context.textbookTarget).toMatchObject({ conceptIds: ['a1', 'a5'], sourceIds: ['m'] });
    expect(context.concepts.map(c => c.id).sort()).toEqual(['a1', 'a5']);
    expect(context.edges).toEqual([]);
    expect(context.recentSignals.map(s => s.id)).toEqual(['m']);
  });

  it('单个物理概念仍能启动，兼容中英文学科名、学科 ID 和没有标注的旧概念', () => {
    const facts = [
      concept('a', '动量守恒', { subject: ' PHYSICS ' }), concept('b', '免疫调节', { discipline: 'biology' }),
      concept('c', '氧化还原', { subject: '化学' }), concept('d', '无学科'),
    ];
    expect(bootstrap(facts).textbookTarget?.conceptIds).toEqual(['a']);
    expect(bootstrap([...facts, concept('e', '碰撞', { discipline: '物理' })]).textbookTarget?.conceptIds).toEqual(['a', 'e']);
    const byId = ['p', 'b', 'p'].map((disciplineId, i) => concept(String(i), '概念' + i, { disciplineId }));
    expect(bootstrap(byId).textbookTarget?.conceptIds).toEqual(['0', '2']);
    expect(bootstrap([concept('a', '导数'), concept('b', '微分')]).textbookTarget?.conceptIds).toEqual(['a', 'b']);
  });
});

describe('modules/plan/maintenance-policy (Track AO-2A)', () => {
  it('gates triggers strictly on carePaused, empty concepts, cooldowns, new signals, and idle backlog', () => {
    const newSig = { latestSignalTick: '15', recentSignals: [{ id: 's-new', kind: 'misconception' as const, title: '新错因', excerpt: '受力漏画', tick: '15' }] };
    for (const o of [
      { carePaused: true }, { concepts: [] }, { lastRunAtMs: NOW - 10 * 60_000 },
      { lastRunAtMs: NOW - 2 * 60_000, ...newSig },
      { concepts: [mkConcept('c1', { masteryLevel: 'solid', summary: '' }), mkConcept('c2', { masteryLevel: 'solid' })], edges: [{ fromId: 'c1', toId: 'c2', kind: 'prereq_of' as const }] },
    ]) expect(buildMaintenanceContext(baseInput(o))).toBeNull();

    const onSignal = buildMaintenanceContext(baseInput({ lastRunAtMs: NOW - 6 * 60_000, ...newSig }));
    expect(onSignal?.trigger).toBe('new_signal');
    expect(onSignal?.concepts.map(c => c.id)).toEqual(['c-err', 'c-weak', 'c-iso', 'c-nosum', 'c-solid']);
    expect(buildMaintenanceContext(baseInput())?.trigger).toBe('idle_cruise');
  });

  it('enforces anti-hallucination, dedup, self-loop removal, <=3 edge cap, and traceable idempotent prepNote', () => {
    const context = buildMaintenanceContext(baseInput())!;
    const conceptUses = new Map([['c-err', 2, '5'], ['c-weak', 3, '6'], ['c-iso', 1, '1'], ['c-nosum', 1, '2'], ['c-solid', 4, '7']].map(([id, rev, accessEpoch]) => [id as string, { id: id as string, rev: rev as number, accessEpoch: accessEpoch as string }]));
    const noop = planMaintenanceActions({ shouldAct: false, rationale: '无需维护', suggestedEdges: [{ fromId: 'c-iso', toId: 'c-err', kind: 'prereq_of', rationale: 'ignored' }] }, context);
    expect(noop.edgeProposals).toEqual([]);
    expect(noop.questionGap?.id).toBe('c-err');

    const plan=planMaintenanceActions({shouldAct:true,rationale:'补齐孤立概念关系并生成薄弱复盘备课单',suggestedEdges:[{fromId:'ghost',toId:'c-err',kind:'prereq_of',rationale:'幻觉端点应丢弃'},{fromId:'c-err',toId:'c-err',kind:'related_to',rationale:'自环应丢弃'},{fromId:'c-solid',toId:'c-weak',kind:'prereq_of',rationale:'已有边应去重'},{fromId:'c-iso',toId:'c-err',kind:'prereq_of',rationale:'前置关系 1'},{fromId:'c-iso',toId:'c-weak',kind:'related_to',rationale:'相关关系 2'},{fromId:'c-weak',toId:'c-err',kind:'prereq_of',rationale:'前置关系 3'},{fromId:'c-nosum',toId:'c-iso',kind:'related_to',rationale:'超出 3 条上限应裁掉'},],suggestedPrepNote:{title:'力学错因专项备课',focusConceptIds:['c-weak','ghost','c-err','c-err'],summary:'聚焦建模阶段受力分析漏项',actionSteps:['先画隔离体受力图','复核正交分解方程']},},context,{conceptUses});
    expect([plan.shouldAct, plan.edgeProposals.length, plan.rejectedCount]).toEqual([true, 3, 5]);
    expect(plan.edgeProposals[0]).toMatchObject({commandType:'content.createKnowledgeEdge',fromId:'c-iso',toId:'c-err',kind:'prereq_of',payload:{purpose:'teaching',edge:{kind:'prereq_of',from:{kind:'concept',sourceUse:{id:'c-iso',rev:1,accessEpoch:'1'}},to:{kind:'concept',sourceUse:{id:'c-err',rev:2,accessEpoch:'5'}}}},});
    expect(plan.prepNote).toEqual({dedupKey:'maintenance-prep:2026-11-24:c-err,c-weak',title:'力学错因专项备课',focusConceptIds:['c-err','c-weak'],basis:[{id:'c-err',rev:2,accessEpoch:'5'},{id:'c-weak',rev:3,accessEpoch:'6'}],summary:'聚焦建模阶段受力分析漏项',actionSteps:['先画隔离体受力图','复核正交分解方程'],});
  });

  it('extracts maintenance context directly from FlowGraphSnapshot and excludes D10 carePause crisis turns', () => {
    const c1 = '01ARZ3NDEKTSV4RRFFQ69G5FAV', c2 = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
    const snap=indexRecordFlowSnapshot([flowFact(c1,'content.asset','20',{kind:'concept',title:'动量守恒'},'companion'),flowFact(c2,'content.asset','21',{kind:'concept',title:'冲量定理'},'companion'),],[]);
    const ctx = buildMaintenanceContext(extractMaintenanceInputFromFlow(snap, { currentDate: '2026-11-24', nowMs: NOW, lastRunAtMs: null }));
    expect(ctx?.trigger).toBe('new_signal');
    expect(ctx?.concepts.map(c => c.id).sort()).toEqual([c1, c2]);
    expect(ctx?.recentSignals).toHaveLength(2);

    const e1 = '01ARZ3NDEKTSV4RRFFQ69G5FE1', e2 = '01ARZ3NDEKTSV4RRFFQ69G5FE2', tCrisis = '01ARZ3NDEKTSV4RRFFQ69G5FE3';
    const crisisSnap=indexRecordFlowSnapshot([flowFact(e1,'content.asset','10',{kind:'concept',title:'A',summary:'ok'},'companion'),flowFact(e2,'content.asset','10',{kind:'concept',title:'B',summary:'ok'},'companion'),flowEdge('01ARZ3NDEKTSV4RRFFQ69G5FE4','10','prereq_of','concept',e1,'concept',e2,'companion'),flowFact(tCrisis,'activity.studyTurn','99',{sessionId:tCrisis,answer:'绝不送给后台LLM的危机原话'},'learner'),],[{id:'d-c',slotType:'activity.teachingFeedback',slotKey:tCrisis,value:{message:'危机支持',carePause:{active:true}}}]);
    const input = extractMaintenanceInputFromFlow(crisisSnap, { currentDate: '2026-11-24', nowMs: NOW, lastRunAtMs: NOW - 10 * 60_000, lastRunTick: '10' });
    expect(input.recentSignals.some(s => s.id === tCrisis || s.excerpt.includes('危机原话'))).toBe(false);
    expect({ tick: input.latestSignalTick, ctx: buildMaintenanceContext(input) }).toEqual({ tick: '10', ctx: null });
  });

  it('bounds textbook updates and question drafts, rejecting blank/unknown/NaN quotas', () => {
    const context = buildMaintenanceContext(baseInput({ concepts: baseInput().concepts.map(c => c.id === 'c-solid' ? { ...c, linkedQuestionCount: 1 } : c), textbookPages: [{ id: 'page-1', title: '受力教材', conceptIds: ['c-err'] }] }))!;
    const plan = planMaintenanceActions({ shouldAct: true, rationale: '补充教材与零题练习', suggestedEdges: [], suggestedTextbookUpdates: [{ pageId: 'ghost', changeSummary: '幻觉', rationale: '拒绝' }, { pageId: 'page-1', conceptIds: ['c-err', 'ghost'], changeSummary: '补充建模示例', rationale: '错因证据', suggestedAddition: '先画受力图' }, { pageId: 'page-1', changeSummary: '重复', rationale: '拒绝' }], suggestedQuestions: [{ conceptId: 'c-err', prompt: '  如何画受力图？ ', answer: '先隔离物体', explanation: '避免漏力', difficulty: 'foundation', rationale: '建模薄弱' }, { conceptId: 'c-err', prompt: '如何画受力图？', answer: '重复', explanation: '重复', rationale: '拒绝' }, { conceptId: 'c-solid', prompt: '超纲题', answer: '答案', explanation: '解析', rationale: '拒绝' }] }, context, { pageUses: new Map([['page-1', { id: 'page-1', rev: 4, accessEpoch: '9' }]]) });
    expect(plan.textbookUpdates).toEqual([{ commandType: 'content.reviseTextbookPage', dedupKey: 'maintenance-textbook:2026-11-24:page-1', pageId: 'page-1', pageUse: { id: 'page-1', rev: 4, accessEpoch: '9' }, basis: [{ id: 'c-err', rev: 1, accessEpoch: '0' }], changeSummary: '补充建模示例', rationale: '错因证据', suggestedAddition: '先画受力图' }]);
    expect(plan.questionDrafts).toMatchObject([{ conceptId: 'c-err', prompt: '如何画受力图？', difficulty: 'foundation' }]);
    expect(plan.rejectedCount).toBe(4);

    const guardCtx = buildMaintenanceContext(baseInput({ textbookPages: [{ id: 'page-1', title: '受力教材', conceptIds: ['c-err'] }] }))!;
    const guard = planMaintenanceActions({ shouldAct: true, rationale: '守卫', suggestedEdges: [], suggestedTextbookUpdates: [{ pageId: 'page-1', changeSummary: '空补充', rationale: '拒绝', suggestedAddition: '   ' }, { pageId: 'page-1', changeSummary: '无依据回退', rationale: '接受', suggestedAddition: '补充受力图示例' }], suggestedQuestions: [{ conceptId: 'c-nosum', prompt: '未知题数不得补题', answer: 'a', explanation: 'e', rationale: '拒绝' }, { conceptId: 'c-err', prompt: '如何画受力图？', answer: '先隔离物体', explanation: '避免漏力', rationale: '建模薄弱' }] }, guardCtx, { maxTextbookUpdates: Number.NaN, maxQuestionDrafts: Number.NaN });
    expect(guard.textbookUpdates).toHaveLength(1);
    expect(guard.textbookUpdates[0]).toMatchObject({ changeSummary: '无依据回退', basis: [{ id: 'c-err', rev: 1, accessEpoch: '0' }] });
    expect(guard.questionDrafts.map(d => d.conceptId)).toEqual(['c-err']);
  });

  it('breaks bootstrap deadlock with subset match, fallback creation, goal skeleton basis, backoff, and 3-strike circuit breaker', () => {
    const target = { title: '概念-c-iso', conceptIds: ['c-iso', 'c-nosum'], sourceIds: [], goalId: 'goal-1', goalRevision: 1, reason: 'goal' as const };
    const bootInput = baseInput({ lastRunAtMs: NOW - 10_000, textbookTarget: target, eventTrigger: 'goal_established' });
    const bootCtx = buildMaintenanceContext(bootInput)!;
    expect(bootCtx.trigger).toBe('empty_textbook_bootstrap');
    const digest = computeMaintenanceBasisDigest(bootInput);
    expect(bootCtx.basisDigest).toBe(digest);
    expect(buildMaintenanceContext(baseInput({ lastRunAtMs: NOW - 8 * 60_000, textbookTarget: target, lastBasisDigest: digest, zeroOutputStreak: 1 }))).toBeNull();
    expect(buildMaintenanceContext(baseInput({ lastRunAtMs: NOW - 11 * 60_000, textbookTarget: target, lastBasisDigest: digest, zeroOutputStreak: 1 }))?.trigger).toBe('empty_textbook_bootstrap');
    const trippedInput = baseInput({ lastRunAtMs: NOW - 60 * 60_000, textbookTarget: target, lastBasisDigest: digest, zeroOutputStreak: 3 });
    expect(isMaintenanceCircuitOpen(trippedInput)).toBe(true);
    expect(buildMaintenanceContext(trippedInput)).toBeNull();
    expect(buildMaintenanceContext(baseInput({ ...trippedInput, textbookTarget: { ...target, goalRevision: 2 } }))?.trigger).toBe('empty_textbook_bootstrap');

    const subsetPlan=planMaintenanceActions({shouldAct:true,rationale:'仅提议主概念',suggestedEdges:[],suggestedTextbookPages:[{mode:'full',title:'概念-c-iso',conceptIds:['c-iso'],basis:'目标',sourceIds:[]}],},bootCtx);
    expect(subsetPlan.textbookCreations).toMatchObject([{ mode: 'full', conceptIds: ['c-iso'] }]);
    const fallbackPlan = planMaintenanceActions({ shouldAct: false, rationale: '模型未提议', suggestedEdges: [], suggestedTextbookPages: [] }, bootCtx);
    expect(fallbackPlan.shouldAct).toBe(true);
    expect(fallbackPlan.textbookCreations).toMatchObject([{ mode: 'full', conceptIds: ['c-iso', 'c-nosum'] }]);

    const cFresh = '01ARZ3NDEKTSV4RRFFQ69G5FB1', gFresh = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
    const freshSnap = indexRecordFlowSnapshot([flowFact(cFresh, 'content.asset', '1', { kind: 'concept', title: '微积分入门' }, 'companion')], []);
    expect(buildConceptAuthoringContext({ conceptId: cFresh, topic: '微积分入门', mode: 'full' }, freshSnap).hasSufficientBasis).toBe(false);
    const skeletonCtx = buildConceptAuthoringContext({ conceptId: cFresh, topic: '微积分入门', mode: 'full' }, freshSnap, { goalBasis: { id: gFresh, title: '微积分入门' } });
    expect(skeletonCtx.hasSufficientBasis).toBe(true);
    expect(skeletonCtx.witnessFactIds).toContain(gFresh);
  });

  it('reads real mastery from snapshot, enforces daily cap, and applies failure backoff on same basis (MAN-69)', () => {
    const c1 = '01ARZ3NDEKTSV4RRFFQ69G5FC1';
    const baseSnap = indexRecordFlowSnapshot([flowFact(c1, 'content.asset', '1', { kind: 'concept', title: '电磁感应' }, 'companion')], []);
    const snapWithMastery = {
      ...baseSnap,
      masteryByConcept: new Map([[c1, { level: 'fragile' as const, score: 0.35, retrievability: 0.4, evidenceCount: 2 }]]),
    };
    const extracted = extractMaintenanceInputFromFlow(snapWithMastery, { currentDate: '2026-11-24', nowMs: NOW });
    expect(extracted.concepts[0]?.masteryLevel).toBe('fragile');

    const target = { title: '概念-c-iso', conceptIds: ['c-iso'], sourceIds: [], goalId: 'goal-1', goalRevision: 1, reason: 'goal' as const };
    const bootInput = baseInput({ textbookTarget: target, eventTrigger: 'goal_established' });
    const digest = computeMaintenanceBasisDigest(bootInput);
    expect(buildMaintenanceContext(baseInput({ lastRunAtMs: NOW - 8 * 60_000, textbookTarget: target, lastBasisDigest: digest, zeroOutputStreak: 1, lastFailureCode: 'model_failed', eventTrigger: 'goal_established' }))).toBeNull();
    expect(buildMaintenanceContext(baseInput({ lastRunAtMs: NOW - 15 * 60_000, textbookTarget: target, lastBasisDigest: digest, zeroOutputStreak: 2, lastFailureCode: 'model_failed' }))).toBeNull();
    expect(buildMaintenanceContext(baseInput({ lastRunAtMs: NOW - 12 * 60_000, textbookTarget: target, lastBasisDigest: digest, zeroOutputStreak: 1, lastFailureCode: 'model_failed' }))?.trigger).toBe('empty_textbook_bootstrap');
    expect(buildMaintenanceContext(baseInput({ runsToday: 6 }))).toBeNull();
    expect(buildMaintenanceContext(baseInput({ runsToday: 6 }), { force: true })?.trigger).toBe('idle_cruise');
  });
});

describe('modules/plan budgetYellowProposals (MAN-113 Horvitz 注意力预算硬顶)', () => {
  it('keeps at most one proposal expanded, ranks by priority then recency then id, and parks the rest as dots', () => {
    const nowMs = Date.parse('2026-12-09T12:00:00Z');
    const mk = (id: string, createdAtMs: number, priority = 0) => ({ id, title: `提议-${id}`, createdAtMs, priority });
    const out = budgetYellowProposals(
      [mk('p-low', nowMs - 60_000, 1), mk('p-high', nowMs - 120_000, 9), mk('p-mid', nowMs - 30_000, 5), mk('p-mid-older', nowMs - 90_000, 5)],
      { nowMs },
    );
    expect(out.suppressed).toBe(false);
    expect(out.expanded.length).toBeLessThanOrEqual(1);
    expect(out.expanded.map(p => p.id)).toEqual(['p-high']);
    expect(out.dots.map(p => p.id)).toEqual(['p-mid', 'p-mid-older', 'p-low']);
    expect(out.expanded.length + out.dots.length).toBe(4);
  });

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

  it('returns an empty calm result for empty input and ignores entries without an id', () => {
    const nowMs = Date.parse('2026-12-09T12:00:00Z');
    const empty = budgetYellowProposals([], { nowMs });
    expect([empty.expanded, empty.dots, empty.expired, empty.suppressed]).toEqual([[], [], [], false]);
    const mixed = budgetYellowProposals(
      [{ id: '', createdAtMs: nowMs }, { id: 'p-real', createdAtMs: nowMs - 1000 } as const],
      { nowMs },
    );
    expect(mixed.expanded.map(p => p.id)).toEqual(['p-real']);
    expect(mixed.dots).toEqual([]);
  });
});

describe('MAN-91/212 维护触发与实际动作', () => {
  it('区分孤立、零库存和缺证，保留去重后方向、来源优先级与分数预算', () => {
    const input = baseInput({
      concepts: [mkConcept('a', { linkedQuestionCount: 0 }), mkConcept('b'), mkConcept('c')],
      edges: [
        { fromId: ' a ', toId: 'b', kind: 'custom' },
        { fromId: 'a', toId: 'b', kind: 'custom' },
        { fromId: 'c', toId: 'c', kind: 'related_to' },
      ],
      recentSignals: [
        { id: 'low', kind: 'concept', title: '', excerpt: '第一条', tick: '1' },
        { id: 'low', kind: 'concept', title: '重复', excerpt: '', tick: '100' },
        { id: 'hi', kind: 'misconception', title: '高优先', excerpt: '', tick: '100' },
      ],
      lastRunTick: '100',
    });
    expect(buildMaintenanceContext(input)).toBeNull();
    expect(buildMaintenanceContext({ ...input, edges: [] })?.trigger).toBe('idle_cruise');
    const context = buildMaintenanceContext({
      ...input, eventTrigger: 'material_ingested', lastRunAtMs: NOW,
      textbookTarget: { title: '材料', reason: 'material', conceptIds: ['b'], sourceIds: ['low'] },
    }, { maxSignals: 1 })!;
    expect(context.trigger).toBe('new_signal');
    expect(context.concepts.map(c => c.id)).toEqual(['b', 'c', 'a']);
    expect(context.edges).toEqual([{ fromId: 'a', toId: 'b', kind: 'custom' }]);
    expect(context.recentSignals).toEqual([{ id: 'low', kind: 'concept', title: '第一条', excerpt: '第一条' }]);
    const question = { prompt: 'ABC', answer: '答', explanation: '析', rationale: '证' };
    const edge = { fromId: 'a', toId: 'b', kind: 'related_to', rationale: '关联' } as const;
    const plan = planMaintenanceActions({
      shouldAct: true, rationale: '', suggestedEdges: [edge, edge, { ...edge, toId: 'c' }],
      suggestedQuestions: [
        { ...question, conceptId: 'b' }, { ...question, conceptId: 'a' }, { ...question, conceptId: 'a', prompt: ' abc ' },
      ],
    }, context, { maxEdges: 0.5, purpose: 'storage' });
    expect(plan.edgeProposals).toMatchObject([{ payload: { purpose: 'storage' } }]);
    expect(plan.questionDrafts.map(q => q.conceptId)).toEqual(['a']);
    expect(plan.rejectedCount).toBe(4);
  });

  it('启动时拒绝越界来源后回退，保持目标顺序、拒绝计数与页自身见证', () => {
    const context = buildMaintenanceContext(baseInput({
      textbookTarget: { title: '目标', reason: 'goal', conceptIds: ['c-weak', 'c-err'], sourceIds: [] },
      textbookPages: [{ id: 'p', title: '页', conceptIds: ['c-solid'] }],
    }), { maxConcepts: 2 })!;
    const page = { id: 'p', rev: 8, accessEpoch: '9' };
    const update = { pageId: 'p', rationale: '补', changeSummary: '补充', suggestedAddition: '例题' };
    const plan = planMaintenanceActions({
      shouldAct: false, rationale: '', suggestedEdges: [],
      suggestedPrepNote: { title: '备课', summary: '摘要', actionSteps: [], focusConceptIds: ['未知', '未知'] },
      suggestedTextbookUpdates: [update, update],
      suggestedTextbookPages: [{ title: '越界', mode: 'full', conceptIds: ['c-err'], sourceIds: ['x'], basis: '无效' }],
    }, context, { pageUses: new Map([['p', page]]) });
    expect(plan.textbookCreations).toMatchObject([{
      dedupKey: 'no-goal:c-err,c-weak:full', conceptIds: ['c-weak', 'c-err'], title: '目标',
    }]);
    expect(plan.textbookUpdates).toMatchObject([{ pageUse: page, basis: [page] }]);
    expect(plan.rejectedCount).toBe(5);
  });
});

it('MAN-212 维护水位只计入适用事实，保留空信号目标、题卷标题、部分错误与页授权版本', () => {
  const id = (suffix: string) => `01ARZ3NDEKTSV4RRFFQ69G5F${suffix}`;
  const snap = indexRecordFlowSnapshot([
    flowFact(id('01'), 'activity.studyGoal', '21', { text: '目标' }),
    flowFact(id('02'), 'activity.workbookPaper', '30', { title: '力学卷' }),
    flowFact(id('03'), 'activity.workbookAttempt', '20', {
      paperId: id('02'), feedback: [{ questionId: 'a', result: 'correct' }, { itemId: 'b', result: 'partial' }],
    }),
    flowFact(id('04'), 'content.textbookPage', '10', { title: '力学页' }, 'companion', 3),
    flowFact(id('05'), 'content.textbookPage', '40', { title: '已归档', archived: true }),
    flowFact(id('06'), 'content.asset', '9', { kind: 'concept', title: '力学' }),
    flowEdge(id('07'), '50', 'explains', 'textbookPage', id('04'), 'concept', id('06')),
  ], []);
  const input = extractMaintenanceInputFromFlow(snap, {
    currentDate: '2026-11-24', nowMs: NOW, accessEpochs: new Map([[id('04'), '8']]),
  });
  expect(input.latestSignalTick).toBe('21');
  expect(input.recentSignals.find(s => s.kind === 'attempt')).toMatchObject({
    title: '力学卷', excerpt: '近期提交作答，发现 1 道待复盘/错题', tick: '20',
  });
  expect(input.textbookPages).toMatchObject([{ id: id('04'), rev: 3, accessEpoch: '8', conceptIds: [id('06')] }]);
});

it('MAN-212 新水位须有新鲜信号或有效页，缺失时间与无效时间沿用不同语义', () => {
  const input = baseInput({
    latestSignalTick: '11', concepts: [mkConcept('a'), mkConcept('b')],
    edges: [{ fromId: 'a', toId: 'b', kind: 'related_to' }],
  });
  const signal = { kind: 'attempt' as const, id: 's', title: '卷', excerpt: '答' };
  const page = { id: 'p', title: '教材', conceptIds: ['a'] };
  expect(buildMaintenanceContext(input)).toBeNull();
  expect(buildMaintenanceContext({ ...input, recentSignals: [{ ...signal, tick: '??' }] })).toBeNull();
  expect(buildMaintenanceContext({ ...input, recentSignals: [signal] })?.trigger).toBe('new_signal');
  expect(buildMaintenanceContext({ ...input, textbookPages: [page] })?.trigger).toBe('new_signal');
  expect(buildMaintenanceContext({ ...input, textbookPages: [{ ...page, conceptIds: ['ghost'] }] })).toBeNull();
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

  it('目标页优先于备课焦点，缺正文或整条增补时只提议', () => {
    const textbookTarget = { ...other, pageId: other.id, reason: 'material' as const, sourceIds: [] };
    const target = { ...context, textbookTarget };
    const proposal = {
      shouldAct: true, rationale: '双杆受力需复盘', suggestedEdges: [],
      suggestedPrepNote: { title: '双杆', focusConceptIds: ['c-err'], summary: '检查速度差', actionSteps: ['画图'] },
    };
    expect(planMaintenanceActions(proposal, target).textbookUpdates).toMatchObject([{ pageId: other.id, forceProposal: true }]);
    expect(planMaintenanceActions(noop, target).textbookUpdates).toMatchObject([{ pageId: other.id, forceProposal: true }]);
    const inferred = planMaintenanceActions(proposal, context);
    expect(inferred.textbookUpdates).toMatchObject([{
      pageId: page.id, forceProposal: true, changeSummary: expect.stringContaining('建模'),
      suggestedAddition: expect.stringContaining('检查速度差'),
    }]);
    const update = { pageId: page.id, changeSummary: '补充受力分析', rationale: '电流方向容易判错' };
    const partial = planMaintenanceActions({ ...proposal, suggestedTextbookUpdates: [update] }, context);
    expect(partial.textbookUpdates).toMatchObject([{
      ...update, forceProposal: true, suggestedAddition: '补充受力分析 电流方向容易判错',
    }]);
    expect(planMaintenanceActions(proposal, target, { maxTextbookUpdates: 0 }).textbookUpdates).toEqual([]);
    expect(planMaintenanceActions({ ...proposal, rationale: '补强 biology 页' }, context).textbookUpdates[0]?.pageId).toBe(other.id);
  });

  it('无对应页只对明确缺口补题，服从额度和停机', () => {
    const weak = mkConcept('weak', { masteryLevel: 'fragile', linkedQuestionCount: 0 });
    const input = { ...context, concepts: [weak], textbookPages: [other] };
    expect(planMaintenanceActions(noop, input)).toMatchObject({ questionGap: weak, textbookUpdates: [] });
    expect(planMaintenanceActions(noop, input, { maxQuestionDrafts: 0 }).shouldAct).toBe(false);
    expect(planMaintenanceActions(noop, { ...input, concepts: [mkConcept('c-solid')] }).shouldAct).toBe(false);
    expect(buildMaintenanceContext(baseInput({ carePaused: true }), { force: true })).toBeNull();
  });
});
