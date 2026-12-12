import { expect, it } from 'vitest';
import type { EvidenceEventV1 } from '@mangekyo/kernel';
import { indexRecordFlowSnapshot, type RawFlowFact } from './views/record-flow.ts';
import {
  assignSelectionEventNovelty, buildSelectionEvidenceSlice, buildUnifiedExposureLocks, finalizeQuestionSelection,
  recallSelectionCandidates, type QuestionSelectionPlan,
} from './views/question-selection.ts';
const use = (id: string) => ({ sourceUse: { id } });
const fact = (id: string, type: string, tick: string, data: unknown): RawFlowFact => ({ id, type, rev: 1, author: 'test', createdTick: tick, data });
const edge = (id: string, tick: string, kind: string, fromKind: string, from: string, toKind: string, to: string, extra: Record<string, unknown> = {}) =>
  fact(id, 'content.knowledgeEdge', tick, { kind, from: { kind: fromKind, ...use(from) }, to: { kind: toKind, ...use(to) }, ...extra });
const facts = [
  fact('c1', 'content.asset', '1', { kind: 'concept', title: '时间加权平均速度' }),
  edge('t1', '2', 'targets_concept', 'question', 'q1', 'concept', 'c1'), edge('v1', '3', 'variant_of', 'question', 'q1', 'question', 'q2', { variant: { spoilsNext: 'latter' } }), edge('v2', '4', 'variant_of', 'question', 'q1', 'question', 'q3', { variant: { spoilsNext: 'none' } }),
  fact('p1', 'activity.workbookPaper', '5', { title: '测', questions: [{ id: 'i1', prompt: '题', sourceQuestionRef: { id: 'q1', rev: 1 } }] }), fact('a1', 'activity.workbookAttempt', '6', { paperId: 'p1', feedback: [{ questionId: 'i1', result: 'incorrect' }] }),
  fact('m1', 'companion.memoryAssertion', '7', { errorStage: 'execution', links: [{ id: 'c1' }], evidence: [] }),
];
const snap = indexRecordFlowSnapshot(facts, []); const questions = ['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q9'].map(id => ({ id, rev: 1, title: `${id} 均速`, prompt: `${id} 速度时间加权`, ...(id === 'q9' ? { status: 'restricted' } : {}), ...(id === 'q6' ? {} : { conceptIds: id === 'q2' ? ['c1', 'c2'] : ['c1'] }), ...(id === 'q3' ? { estMin: 3 } : id === 'q4' ? { estMin: 6 } : id === 'q5' ? { estMin: 4 } : {}) }));

it('resolves help exposure across mount, target and answer target, including issuance and direct item ids', () => {
  const papers = ['a', 'b', 'c', 'd'].map(id => fact(id, 'activity.workbookPaper', '1', {
    questions: [{ id, sourceQuestionRef: { id: `source-${id}` } }],
  }));
  const help = fact('help', 'activity.helpExposure', '2', {
    kind: 'displayed', itemId: 'd',
    mount: { activityId: 'a', item: { itemId: 'a' } },
    target: { activityId: 'a', issuance: { id: 'b' }, item: { itemId: 'b' } },
    answer: { target: { activityId: 'c', issuance: { id: 'd' }, item: { itemId: 'c' } } },
  });
  const rows = ['a', 'b', 'c', 'd', 'other'].map(id => ({
    questionId: `source-${id}`, occurredAt: '2026-11-21T00:00:00Z', recordedTick: '3',
  }));
  expect(assignSelectionEventNovelty(rows, indexRecordFlowSnapshot([...papers, help], [])))
    .toEqual(['same', 'same', 'same', 'same', 'transfer']);
});

it('accepts canonical UTC seconds and fractions through the cutoff and ignores invalid dates and offsets', () => {
  const attempts = [
    '2026-11-20T01:00:00Z', '2026-11-20T01:00:00.1Z', '2026-11-20T01:00:00.12Z', '2026-11-20T01:00:00.123Z',
    '2026-11-20T01:00:00.124Z', '2026-02-29T01:00:00Z', '2026-11-20T01:00:00+00:00', '2026-11-20T01:00:00.1000Z',
  ].map((submittedAt, i) => fact(`utc-${i}`, 'activity.workbookAttempt', String(10 + i), {
    paperId: 'p1', submittedAt, helpLevel: 'independent', feedback: [{ questionId: 'i1', result: 'correct' }],
  }));
  const { slice } = buildSelectionEvidenceSlice({
    clockWatermark: '20', asOfAt: '2026-11-20T01:00:00.123Z', exposureLocks: [], candidates: [],
    snap: indexRecordFlowSnapshot([...facts, ...attempts], []),
  });
  expect(slice.events.map(event => event.ref)).toEqual(['utc-0#i1', 'utc-1#i1', 'utc-2#i1', 'utc-3#i1']);
});

const metas = new Map([['q4', { tags: [{ kind: 'target_skill' as const, term: '时间加权' }, { kind: 'discriminator' as const, term: '最小条件改变', scope: '时间加权' }], solutions: [{ method: '面积法' }], estimatedMinutes: 6, representation: '图像', context: '行程' }]]); const request = { need: '时间加权', coverage: ['时间加权'], conceptIds: ['c1', 'c2', 'c9'], durationMinutes: 4, errorStageFocus: ['execution'] } as const;
const candidates = recallSelectionCandidates(request, { snap, questions, questionMetas: metas }); it.each([['q1', '直接命中目标概念'], ['q3', '同族安全变式题'], ['q4', '语义标签命中辨别条件'], ['q5', '题面自由词项命中']] as const)('recalls %s', (id, reason) => expect(candidates.find(c => c.id === id)?.matchReasons).toContain(reason));
it('recalls, locks, and slices safely', () => { expect(candidates.map(c => c.id)).not.toContain('q9'); expect(candidates.find(c => c.id === 'q3')).toMatchObject({ novelty: 'isomorphic', conceptIds: ['c1'] }); expect(candidates.find(c => c.id === 'q4')).toMatchObject({ method: '面积法', representation: '图像', estMin: 6 }); const locks = buildUnifiedExposureLocks({ snap }); expect(locks.lockById.get('q1')?.reason).toBe('attempted'); expect(locks.lockById.get('q2')).toMatchObject({ reason: 'variant_spoiled', spoiledBy: 'q1', reasonLabel: '同族题解法已剧透' }); expect(locks.lockIds).not.toContain('q3');
  const event = (ref: string): EvidenceEventV1 => ({ ref, rev: 1, occurred_at: '2026-11-20T00:00:00.000Z', concept_ids: ['c1'], item_novelty: 'same', help_level: 'independent', outcome: 'incorrect', claim_ids: [] }); const crisisSnap = { ...snap, feedbackByTurnId: new Map([['turn-crisis', { turnId: 'turn-crisis', message: '', referencedIds: [], writtenIds: [], isCrisis: true }]]) }; const built = buildSelectionEvidenceSlice({ clockWatermark: '9', asOfAt: '2026-11-21T00:00:00.000Z', events: [event('ok'), event('turn-crisis')], exposureLocks: locks, candidates, snap: crisisSnap });
  expect([built.slice.events.map(e => e.ref), built.slice.constraints, built.slice.candidate_pool.find(c => c.ref === 'q4'), built.unmappedCandidateIds]).toEqual([['ok'], { budget_min: null, locks: locks.lockIds, deadlines: [] }, expect.objectContaining({ concept_ids: ['c1'], representation: '图像', method: '面积法' }), ['q6']]);
});
const okGain = {
  method_version: 'learner/cognition@6.1' as const,
  ranked_probes: [
    { ref: 'q4', concept_ids: ['c1'], mi_bits: 4.8, mi_per_min: .8, est_min: 6, lane: 'high_uncertainty' as const, reason_code: 'reduce-uncertainty' },
    { ref: 'q3', concept_ids: ['c1'], mi_bits: 1.5, mi_per_min: .5, est_min: 3, lane: 'high_uncertainty' as const, reason_code: 'probe-unknown' },
  ],
};
const readPlan = (plan: QuestionSelectionPlan) => [plan.selected.map(s => [s.id, s.infoGain, s.reasonCode]), plan.eliminated.map(e => [e.id, e.reasonCode]), plan.coverageReport.map(r => [r.target, r.status]), plan.gaps.map(g => g.kind), plan.deriverStatus.kind] as const;
it.each([[okGain, [[['q3', .5, 'probe-unknown']], [['q1', 'exposed_attempted'], ['q2', 'variant_spoiled'], ['q6', 'unmapped_concepts'], ['q4', 'over_budget'], ['q5', 'over_budget']], [['c1', 'covered_high_gain'], ['c2', 'uncovered_all_exposed'], ['c9', 'uncovered_no_question'], ['时间加权', 'covered_high_gain']], ['all_exposed_need_variant', 'zero_question_concept', 'budget_shortfall'], 'ok']], [{ kind: 'unavailable' as const, reason: 'python worker offline' }, [[['q3', null, 'semantic-fallback']], [['q1', 'exposed_attempted'], ['q2', 'variant_spoiled'], ['q6', 'unmapped_concepts'], ['q4', 'over_budget'], ['q5', 'over_budget']], [['c1', 'covered_low_evidence'], ['c2', 'uncovered_all_exposed'], ['c9', 'uncovered_no_question'], ['时间加权', 'covered_low_evidence']], ['all_exposed_need_variant', 'zero_question_concept', 'budget_shortfall', 'deriver_unavailable'], 'unavailable']]] as const)('finalizes mode %#', (infoGain, expected) => {
  const plan = finalizeQuestionSelection({ request, candidates, exposureLocks: buildUnifiedExposureLocks({ snap }), infoGain, snap });
  expect(plan.estimatedMinutes).toBe(plan.selected.reduce((sum, item) => sum + item.estMin, 0));
  expect(plan.eliminated.length).toBeLessThanOrEqual(16);
  expect(readPlan(plan)).toEqual(expected);
  if (!('ranked_probes' in infoGain)) expect(plan.selected.every(s => s.infoGain === null && s.uncertainty === null)).toBe(true);
});
it('未知方向边双向加锁、剧透链传递闭包、explicit 重叠仍作传播源', () => { const chain = [edge('vn', '5', 'variant_of', 'question', 'q1', 'question', 'q4', { variant: { spoilsNext: 'unknown' } }), edge('vt', '6', 'variant_of', 'question', 'q4', 'question', 'q5', { variant: { spoilsNext: 'latter' } }), ...facts]; const locks = buildUnifiedExposureLocks({ snap: indexRecordFlowSnapshot(chain, []), sources: { explicitExclude: ['q1'] } }); expect([locks.lockById.get('q1')?.reason, locks.lockById.get('q4')?.reason, locks.lockById.get('q5')?.reason, locks.lockById.get('q5')?.spoiledBy, locks.lockById.get('q2')?.reason, locks.lockById.get('q3')]).toEqual(['explicit_exclude', 'variant_spoiled', 'variant_spoiled', 'q1', 'variant_spoiled', undefined]); const back = buildUnifiedExposureLocks({ snap: indexRecordFlowSnapshot(facts, []), variantEdges: [{ fromId: 'q4', toId: 'q6', spoilsNext: 'unknown' }], sources: { attempted: ['q6'] } }); expect(back.lockById.get('q4')?.reason).toBe('variant_spoiled'); });
it('事件 ref 按作答-题项唯一且字节预算先裁最旧事件保留候选池', () => { const chainFacts = [...facts, fact('a2', 'activity.workbookAttempt', '7', { paperId: 'p1', submittedAt: '2026-11-20T01:00:00.000Z', helpLevel: 'independent', feedback: [{ questionId: 'i1', result: 'correct' }] }), fact('a4', 'activity.workbookAttempt', '9', { paperId: 'p1', sessionId: 'sx', submittedAt: '2026-11-20T03:00:00.000Z', helpLevel: 'independent', feedback: [{ questionId: 'i1', result: 'incorrect' }] }), fact('t1x', 'activity.studyTurn', '10', { sessionId: 'sx' }), fact('t2x', 'activity.studyTurn', '11', { sessionId: 'sx' })]; const csnap = indexRecordFlowSnapshot(chainFacts, [{ id: 'dc', slotType: 'activity.teachingFeedback', slotKey: 't1x', value: { carePause: true } }]); const cand = { id: 'q2', rev: 1, title: 't', prompt: 'p', conceptIds: ['c1'], novelty: 'same' as const, estMin: 3, semanticScore: 0.5, matchReasons: [] as string[] }; const built = buildSelectionEvidenceSlice({ clockWatermark: '9', asOfAt: '2026-11-21T00:00:00.000Z', exposureLocks: [], candidates: [cand], snap: csnap }); expect([built.slice.events.map(e => e.ref), built.slice.events.map(e => e.outcome), built.slice.candidate_pool.map(c => c.ref)]).toEqual([['a2#i1'], ['correct'], ['q2']]); const ev = (ref: string, at: string): EvidenceEventV1 => ({ ref, rev: 1, occurred_at: at, concept_ids: ['c1'], item_novelty: 'same', help_level: 'independent', outcome: 'correct', claim_ids: [] }); const hist = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].map((ref, index) => ev(ref, `2026-11-20T0${index + 1}:00:00.000Z`)).reverse(); const args = { clockWatermark: '9', asOfAt: '2026-11-21T00:00:00.000Z', events: hist, exposureLocks: [] as string[], candidates: [cand], snap }; const sizeFull = Buffer.byteLength(JSON.stringify(buildSelectionEvidenceSlice(args).slice), 'utf8'); const tight = buildSelectionEvidenceSlice({ ...args, maxInputBytes: sizeFull - 1 }); expect([tight.slice.events.map(e => e.ref), tight.slice.candidate_pool.length > 0]).toEqual([['e2', 'e3', 'e4', 'e5', 'e6'], true]); });

it('orders exposure by instant first, uses exact fallback ticks, and keeps simultaneous variants independent', () => {
  const at = '2026-12-01T00:00:00Z';
  const later = '2026-12-01T00:00:00.001Z';
  const snapshot = indexRecordFlowSnapshot([
    edge('family', '1', 'variant_of', 'question', 'x', 'question', 'y'),
    fact('same-time', 'activity.recallSubmission', '1', { itemId: 'x', occurredAt: at }),
    fact('no-date', 'activity.recallSubmission', '9007199254740992', { itemId: 'z' }),
    fact('future', 'activity.recallSubmission', '1', { itemId: 'w', occurredAt: later }),
  ], []);
  const row = (questionId: string, occurredAt: string, recordedTick = '9007199254740993') =>
    ({ questionId, occurredAt, recordedTick });
  expect(assignSelectionEventNovelty([
    row('y', later), row('x', at), row('y', at), row('w', at), row('w', later),
    row('z', at), row('z', at, '9007199254740992'),
  ], snapshot)).toEqual(['same', 'transfer', 'transfer', 'transfer', 'same', 'same', 'transfer']);
  expect(assignSelectionEventNovelty([row('y', later), row('w', '')], snapshot)).toEqual(['isomorphic', 'same']);
});

it('prefers live paper over submission fallback, resolves issuance before fallback, and excludes unanswered items', () => {
  const item = (id: string, source: string) => ({ id, sourceQuestionRef: { id: source } });
  const snapshot = indexRecordFlowSnapshot([
    fact('post', 'activity.retentionPosttest', '1', { paper: { id: 'paper' } }),
    fact('submit', 'activity.retentionPosttestSubmission', '2', {
      paperId: 'post', paper: { questions: [item('i', 'wrong')] }, answers: { i: 'ok' },
    }),
    fact('paper', 'activity.retentionPaper', '3', { questions: [item('i', 'live'), item('j', 'unanswered')] }),
    fact('other', 'activity.retentionPosttestSubmission', '4', {
      paperId: 'missing', paper: { questions: [item('k', 'fallback'), { id: 'm' }] },
      questionAttachments: { k: ['file'], m: ['file'] },
    }),
  ], []);
  const rows = ['wrong', 'live', 'unanswered', 'fallback', 'missing#m'].map(questionId =>
    ({ questionId, occurredAt: '2026-12-01T00:00:00Z', recordedTick: '5' }));
  expect(assignSelectionEventNovelty(rows, snapshot)).toEqual(['transfer', 'same', 'transfer', 'same', 'same']);
});

it('keeps authorization local to the selection snapshot even when the same question has several concepts', () => {
  const basisId = '01KFS4AAA00000000000000000';
  const question = fact('q1', 'content.asset', '5', { kind: 'question', basis: [{ id: basisId }] });
  const selected = [
    ...facts, question, fact('c2', 'content.asset', '7', { kind: 'concept' }),
    edge('t2', '8', 'targets_concept', 'question', 'q1', 'concept', 'c2'),
    fact('answer', 'activity.workbookAttempt', '9', {
      paperId: 'p1', submittedAt: '2026-11-20T01:00:00Z', helpLevel: 'independent', feedback: [{ questionId: 'i1', result: 'correct' }],
    }),
  ];
  const events = (rows: RawFlowFact[]) => buildSelectionEvidenceSlice({
    clockWatermark: '10', asOfAt: '2026-12-01T00:00:00Z', exposureLocks: [], candidates: [],
    snap: indexRecordFlowSnapshot(rows, []),
  }).slice.events.map(event => event.concept_ids);
  expect(events([...selected, fact(basisId, 'content.asset', '1', {})])).toEqual([['c1', 'c2']]);
  expect(events(selected)).toEqual([]);
});

it('uses transitive family links for novelty without propagating exposure against the spoil direction', () => {
  const snapshot = indexRecordFlowSnapshot([
    fact('alias', 'content.asset', '1', { kind: 'question', variantOf: { id: 'end' } }),
    fact('end', 'content.asset', '2', { kind: 'question', familyId: 'A' }),
    edge('v', '3', 'variant_of', 'question', 'q', 'question', 'x', { variant: { familyId: 'A', spoilsNext: 'former' } }),
    fact('seen', 'activity.recallSubmission', '4', { itemId: 'q', occurredAt: '2026-12-01T00:00:00Z' }),
  ], []);
  const rows = ['q', 'alias', 'x', 'new'].map(questionId => ({ questionId, occurredAt: '2026-12-01T00:00:01Z' }));
  expect(assignSelectionEventNovelty(rows, snapshot)).toEqual(['same', 'isomorphic', 'isomorphic', 'transfer']);
  expect(buildUnifiedExposureLocks({ snap: snapshot, exposedQuestionIds: ['q'] }).lockIds).toEqual(['q']);
  expect(buildUnifiedExposureLocks({ snap: snapshot, exposedQuestionIds: ['x'] }).lockIds).toEqual(['q', 'x']);
});

it('正式评卷的概念撤回后，选题证据和错因均不回退到题目映射', () => {
  const submittedAt = '2026-11-20T01:00:00Z';
  const base = [
    fact('c1', 'content.asset', '1', { kind: 'concept' }),
    edge('target', '2', 'targets_concept', 'question', 'q1', 'concept', 'c1'),
    fact('p', 'activity.workbookPaper', '3', {
      questions: [{ id: 'i', sourceQuestionRef: { id: 'q1' } }],
      assessmentRelease: { items: [{ itemId: 'i', criteria: [{
        criterionId: 'k', maximum: 2, kcLinks: [{ kcId: 'c2', weight: 1, role: 'target', source: 'authored' }],
      }] }] },
    }),
    fact('a', 'activity.workbookAttempt', '4', {
      paperId: 'p', submittedAt, helpLevel: 'independent', feedback: [{ questionId: 'i', result: 'correct' }],
    }),
  ];
  const read = (rows: RawFlowFact[]) => {
    const snap = indexRecordFlowSnapshot(rows, [{
      id: 'grade', slotType: 'activity.workbookFormalAssessment', slotKey: 'a',
      value: { result: { submissionRef: { id: 'a' }, outcomes: [
        { itemId: 'i', criterionId: 'k', state: 'scored', earned: 1, errorStage: 'execution' },
      ] } },
    }]);
    const { slice } = buildSelectionEvidenceSlice({
      snap, clockWatermark: '5', asOfAt: submittedAt, exposureLocks: [], candidates: [],
    });
    const plan = finalizeQuestionSelection({
      snap, request: { errorStageFocus: ['execution'] }, candidates: [], exposureLocks: [], infoGain: okGain,
    });
    return [slice.events.map(e => [e.concept_ids, e.outcome, e.score_norm]), plan.gaps.map(g => g.errorStage)];
  };
  expect(read([...base, fact('c2', 'content.asset', '1', { kind: 'concept' })]))
    .toEqual([[[['c2'], 'partial', 0.5]], ['execution']]);
  expect(read(base)).toEqual([[], []]);
});
