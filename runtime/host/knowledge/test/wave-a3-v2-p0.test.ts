import { expect, it, onTestFinished } from 'vitest';
import { learnerId } from '@mangekyo/kernel';
import type { CanonicalEvidenceSliceV1, EvidenceEventV1, EvidenceEventV2, FactId, Revision, Tick } from '@mangekyo/kernel';
import { createPythonDeriverHost } from '../../../../executors/python-deriver/host.ts';
import { isCanonicalEvidenceSlice, isCanonicalEvidenceSliceV2 } from '../../../../executors/python-deriver/schema.ts';
import { readConceptAttemptEvidence } from '../../../../modules/activity/views/concept-evidence.ts';
import { buildGraphMasteryBatch } from '../../../../modules/activity/views/graph-mastery-evidence.ts';
import { masteryEvaluator } from '../mastery-evaluator.ts';
import { conceptLinksFromSnap } from '@mangekyo/module-content/views/knowledge-edge';
import { selectionEvidenceRows } from '@mangekyo/module-learner/views/question-selection';
import { buildCanonicalEvidenceSliceV2, adaptV1SliceToV2, adaptV2SliceToV1,
  formalItemCriteriaV2 } from '../../../../modules/learner/views/evidence-slice-v2.ts';
import { extractConceptForecastSignals, projectBatchConceptMastery } from '../../../../modules/learner/views/knowledge-mastery.ts';
import { buildSelectionEvidenceSlice, finalizeQuestionSelection, recallSelectionCandidates,
  sanitizeSelectionPlan } from '../../../../modules/learner/views/question-selection.ts';
import { FLOW_FACT_TYPES, indexRecordFlowSnapshot, projectRecordFlow,
  type RawFlowFact } from '../../../../modules/learner/views/record-flow.ts';
import { readConceptMastery, type TextbookMasteryEvidenceAnchor,
  type TextbookMasteryScope } from '../../../../modules/learner/views/textbook-mastery.ts';
import { defaultRetentionMethod, freezeCognition, independentRetentionEvidence, retentionSlice, type CognitionOutput,
  type RetentionInput } from '../../../../modules/learner/views/retention.ts';
import { retentionBaseline, summarizeRetentionReplay } from '../../../../modules/learner/views/retention-replay.ts';
import { evaluateShadowCalibrationPk, evaluateShadowCalibrationPkFromCases,
  type RetentionReplayCases } from '../../../../modules/learner/views/shadow-calibration-pk.ts';

const at = '2026-11-21T00:00:00.000Z', base = { clock_watermark: '9' as Tick, as_of_at: at, constraints: { budget_min: null, locks: [],
  deadlines: [] }, candidate_pool: [] };
type EventFields = Pick<EvidenceEventV2,
  'ref' | 'rev' | 'occurred_at' | 'concept_ids' | 'criteria' | 'item_id' | 'fact_ref' | 'score_norm' | 'confidence' | 'error_stage'>;
const ev = <Outcome extends EvidenceEventV1['outcome'] | 'partial' = 'correct'>(over: Partial<EventFields> & { outcome?: Outcome }) => ({
  ref: 'a', rev: 1, occurred_at: at, concept_ids: ['c1'], item_novelty: 'same' as const,
  help_level: 'independent' as const, claim_ids: [], ...over, outcome: over.outcome ?? 'correct' as const,
});
const crit = (kcId: string) => ({ criterion_id: 'k', input_refs: [], earned: 1, maximum: 1, outcome: 'correct' as const,
  kc_links: [{ kc_id: kcId, weight: 1, role: 'target' as const, source: 'authored' as const }], evaluator: { id: 'e', version: '1' } });
const deriveValue = async (host: ReturnType<typeof createPythonDeriverHost>, slice: unknown) => {
  const result = await host.derive('learner/cognition@6.1', slice);
  if (result.kind !== 'ok' || result.outcome.kind !== 'value') throw new Error('derive failed');
  return result.outcome.value as CognitionOutput & { anomalies: unknown[]; ranked_candidates: { reason_code: string }[] };
};

it('python: criterion 归因零污染、多 KC 隔离、partial 与 score_norm、omission 规范屏蔽', async ({ onTestFinished }) => {
  const host = createPythonDeriverHost(); onTestFinished(host.close);
  const multiKc = ev({ concept_ids: ['c1', 'c2', 'c3', 'c4'], criteria: [crit('c1')] }), split = await deriveValue(host, { ...base,
    events: [ev({ concept_ids: ['x1', 'x2'] })] });
  expect([(await deriveValue(host, { ...base, events: [multiKc] })).state_vector.map(row => row.concept_id), split.state_vector.map(row =>
    [row.concept_id, row.state])]).toEqual([['c1'], [['x1', 'unknown'], ['x2', 'unknown']]]);
  const zeroLink = ev({ concept_ids: ['z1'], criteria: [{ ...crit('z1'), kc_links: [{ kc_id: 'z1', weight: 0, role: 'target',
    source: 'authored' }] }] }), cleanStage = ev({ concept_ids: ['s1'], outcome: 'incorrect', error_stage: 'reading',
    criteria: [{ ...crit('s1'), outcome: 'partial', score_norm: 0.5 }] }), hiErrClean = ev({ concept_ids: ['c1'], outcome: 'incorrect',
    confidence: 0.9, criteria: [crit('c1')] });
  const [zeroOut, stageOut, hiOut, conflict] = await Promise.all([deriveValue(host, { ...base, events: [zeroLink] }), deriveValue(host,
    { ...base, events: [cleanStage] }), deriveValue(host, { ...base, events: [hiErrClean], candidate_pool: [{ ref: 't', concept_ids: ['c1'],
    item_novelty: 'transfer', est_min: 3 }] }), host.derive('learner/cognition@6.1', { ...base, events: [ev({ concept_ids: ['z1'],
    criteria: [crit('z1')] }), ev({ concept_ids: ['z1'], criteria: [{ ...crit('z1'), outcome: 'incorrect', earned: 0 }] })] })]);
  expect([zeroOut.state_vector[0]?.state, stageOut.anomalies.length, (stageOut.state_vector[0]?.mastery_prob ?? 0) > 0 &&
    (stageOut.state_vector[0]?.mastery_prob ?? 1) < 1, hiOut.anomalies.length, conflict.kind === 'ok' && conflict.outcome.kind === 'value'])
    .toEqual(['unknown', 0, true, 0, false]);
  const [partial, scored, ratio, ordA, ordB] = await Promise.all([deriveValue(host, { ...base, events: [ev({ outcome: 'partial' })] }),
    deriveValue(host, { ...base, events: [ev({ outcome: 'partial', score_norm: 0.8 })] }), deriveValue(host, { ...base,
    events: [ev({ criteria: [{ ...crit('c1'), outcome: 'partial', earned: 9, maximum: 10 }] })] }), deriveValue(host, { ...base,
    events: [ev({ criteria: [crit('c1'), { ...crit('c1'), criterion_id: 'k2', outcome: 'incorrect', earned: 0 }] })] }), deriveValue(host,
    { ...base, events: [ev({ criteria: [{ ...crit('c1'), criterion_id: 'k2', outcome: 'incorrect', earned: 0 }, crit('c1')] })] })]);
  expect([(partial.state_vector[0]?.mastery_prob ?? 0) > 0, (scored.state_vector[0]?.mastery_prob ?? 0) > (partial.state_vector[
    0]?.mastery_prob ?? 0), (ratio.state_vector[0]?.mastery_prob ?? 0) > (scored.state_vector[0]?.mastery_prob ?? 0),
    ordA.state_vector[0]?.stability_days]).toEqual([true, true, true, ordB.state_vector[0]?.stability_days]);
  const items = [ev({ ref: 's', item_id: 'i1' }), ev({ ref: 's#i2' })], shield = async (omission: Record<string,
    unknown>) => (await deriveValue(host, { ...base, omissions: [omission], events: items })).state_vector[0]?.evidence_refs.length ?? 0;
  expect([await shield({ ref: { id: 's', rev: 1 }, item_id: 'i1', reason: 'retraction' }), await shield({ ref: { id: 's', rev: 1 },
    reason: 'retraction' })]).toEqual([1, 0]);
  const v2Items = [ev({ ref: 'v2s', fact_ref: { id: 'v2s', rev: 1 }, item_id: 'i1', outcome: 'correct' }), ev({ ref: 'v2s',
    fact_ref: { id: 'v2s', rev: 1 }, item_id: 'i2', outcome: 'incorrect' })], revEquiv = [ev({ ref: 'r#i1', rev: 1 }), ev({ ref: 'r',
    rev: 1, fact_ref: { id: 'r', rev: 1 }, item_id: 'i1' }), ev({ ref: 'r#i1', rev: 2, outcome: 'incorrect' })];
  const cPair = [crit('c1'), { ...crit('c2'), criterion_id: 'k2' }], dupBase = [ev({ ref: 'd', concept_ids: ['c1', 'c2'],
    criteria: cPair })], dupRev = [...dupBase, ev({ ref: 'd', concept_ids: ['c1', 'c2'], criteria: [...cPair].reverse() })];
  const [v2Cog, equivCog, dupA, dupB] = await Promise.all([deriveValue(host, { ...base, events: v2Items }), deriveValue(host, { ...base,
    events: revEquiv }), deriveValue(host, { ...base, events: dupBase }), deriveValue(host, { ...base, events: dupRev })]);
  expect([v2Cog.state_vector[0]?.evidence_refs.length, (v2Cog.state_vector[0]?.mastery_prob ?? 1) < (dupA.state_vector[0]?.mastery_prob ??
    0), equivCog.state_vector[0]?.evidence_refs.length, dupB]).toEqual([1, true, 2, dupA]);
});

const scope: TextbookMasteryScope = { learner: 'l1' as TextbookMasteryScope['learner'], purpose: 'teaching', recipientId: 'wave', asOf: at,
  clockWatermark: '9' as Tick };
const anchorFor = (event: { ref: string; rev: number }, itemId: string, qType = 'content.asset'): TextbookMasteryEvidenceAnchor => ({
  submission: { id: event.ref.split('#')[0] as FactId, rev: 1 as Revision, learner: scope.learner, type: 'activity.workbookAttempt',
    mode: 'following', accessEpoch: '9' as Tick },
  question: { id: 'q' as FactId, rev: 1 as Revision, learner: scope.learner, type: qType, mode: 'following', accessEpoch: '9' as Tick },
    itemId, href: `/${itemId}`, recordedAt: '9' as Tick, basis: [] });
const mastery = async (events: readonly EvidenceEventV1[], anchors: readonly TextbookMasteryEvidenceAnchor[],
  concepts: readonly string[]) => {
  const captured: unknown[] = [];
  const evidence = { completeConceptIds: concepts, anchors, slice: { ...base, events, constraints: base.constraints } };
  const evaluator: Parameters<typeof readConceptMastery>[4] = {
    methodVersion: defaultRetentionMethod,
    evaluate: async slice => {
      captured.push(JSON.stringify(slice.events));
      const first = slice.events[0];
      return { method_version: defaultRetentionMethod, state_vector: first ? [{ state: 'known', concept_id: first.concept_ids[0]!,
        item_novelty: first.item_novelty,
        representation: null, context: null, method: null, uncertainty: { kind: 'interval', low: .5, high: .9 },
          evidence_refs: slice.events.map(e => ({ ref: e.ref, rev: e.rev })), r_now: .8 }] : [] };
    },
    reopen: async witnesses => witnesses,
  };
  return { view: await readConceptMastery(scope, new Set(concepts), [], evidence, evaluator), captured };
};

it.each(['graph', 'textbook'] as const)('MAN-212 %s 掌握度在计算前后复验授权，缺证据不计算', async surface => {
  const host = createPythonDeriverHost();
  onTestFinished(host.close);
  const concepts = new Set(['c1', 'c2']);
  const events = [...concepts].map(ref => ev({ ref, concept_ids: [ref], outcome: 'incorrect' }));
  const evidence = { slice: { ...base, events }, anchors: events.map(event => anchorFor(event, 'i1')) };
  const trace: string[] = [];
  let revoked = false;
  const evaluator = masteryEvaluator(surface, {
    derive(method, slice) {
      trace.push(method);
      revoked = true;
      return host.derive(method, slice);
    },
  }, async refs => {
    trace.push('reopen');
    return refs.map(ref => revoked && ref.id === 'c1' ? { ...ref, accessEpoch: '10' as Tick } : ref);
  });
  const empty = await readConceptMastery(scope, concepts, [], null, evaluator);
  expect(empty.concept('c1').state).toBe('unknown');
  expect(trace).toEqual([]);
  const view = await readConceptMastery(scope, concepts, [], evidence, evaluator);
  expect(trace).toEqual(surface === 'graph'
    ? ['reopen', 'learner/cognition@6.1', 'reopen']
    : ['reopen', 'learner/cognition@6.1', 'reopen', 'reopen']);
  expect(view.concept('c1').state).toBe('unknown');
  expect(view.concept('c2').state).toBe(surface === 'graph' ? 'fragile' : 'unknown');
  trace.length = 0;
  const denied = await readConceptMastery(scope, concepts, [], evidence, evaluator);
  expect(denied.concept('c2').state).toBe('unknown');
  expect(trace).toEqual(['reopen', 'reopen']);
});

it('textbook-mastery: criterion 归因零污染且多 item 乱序逐字节一致', async () => {
  const critEvent = ev({ concept_ids: ['c1', 'c2', 'c3', 'c4'], outcome: 'incorrect', criteria: [crit('c1')] });
  const zeroW = ev({ ref: 'z', concept_ids: ['c1'], criteria: [{ ...crit('c1'), kc_links: [{ kc_id: 'c1', weight: 0, role: 'target',
    source: 'authored' }] }] });
  const zero = await mastery([critEvent, zeroW], [anchorFor(critEvent, 'i1'), anchorFor(zeroW, 'i2')], ['c1', 'c2', 'c3', 'c4']);
  expect(['c1', 'c2', 'c3', 'c4'].map(id => [zero.view.concept(id).state, 'anchor' in zero.view.concept(id)])).toEqual([['steady', false],
    ['unknown', false], ['unknown', false], ['unknown', false]]);
  const pair = () => [ev({ ref: 's#i1' }), ev({ ref: 's#i2', outcome: 'incorrect' })] as EvidenceEventV1[];
  const anchors = [anchorFor(pair()[0]!, 'i1'), anchorFor(pair()[1]!, 'i2')];
  const [forward, reversed, unkeyed, mismatched] = await Promise.all([mastery(pair(), anchors, ['c1']), mastery([...pair()].reverse(),
    anchors, ['c1']),
    mastery([ev({ ref: 's', outcome: 'incorrect' }), ev({ ref: 's', outcome: 'correct' })] as EvidenceEventV1[], anchors, ['c1']),
    mastery([ev({ ref: 's', outcome: 'incorrect' }), ev({ ref: 's', outcome: 'correct' })] as EvidenceEventV1[], [anchors[0]!], ['c1'])]);
  expect([reversed.captured,JSON.stringify(reversed.view.concept('c1')),(JSON.parse(unkeyed.captured[0]as string)as{ref:string;
    outcome:string}[]).find(e=>e.ref==='["s","i1"]')?.outcome,mismatched.view.concept('c1').state]).toEqual([forward.captured,
    JSON.stringify(forward.view.concept('c1')),'incorrect','unknown']);
  const multiEv = ev({ concept_ids: ['c1', 'c2'] }) as EvidenceEventV1;
  const narrowed = await mastery([multiEv], [anchorFor(multiEv, 'i1')], ['c1']);
  expect(JSON.parse(narrowed.captured[0] as string)[0].criteria?.[0]?.kc_links).toEqual([{ kc_id: 'c1', weight: 0.5, role: 'target',
    source: 'question_fallback' }]);
  const pEvs = [ev({ ref: 'p1#i1', occurred_at: '2026-11-20T01:00:00.000Z', outcome: 'incorrect' }), ev({ ref: 'p2#i2',
    occurred_at: '2026-11-20T02:00:00.000Z', outcome: 'correct' })] as EvidenceEventV1[];
  const pAnch = [anchorFor(pEvs[0]!, 'i1', 'activity.workbookPaper'), anchorFor(pEvs[1]!, 'i2', 'activity.workbookPaper')];
  const tenOk = Array.from({ length: 10 }, (_, i) => ev({ ref: `ok${i}#k${i}`, occurred_at: `2026-11-19T0${i}:00:00.000Z`,
    outcome: 'correct' }) as EvidenceEventV1);
  const tenAnch = tenOk.map((e, i) => anchorFor(e, `k${i}`));
  const [pKeep, pFixed, pLow, pHigh] = await Promise.all([mastery(pEvs, pAnch, ['c1']), mastery([...pEvs, ev({ ref: 'p3#i1',
    occurred_at: '2026-11-20T03:00:00.000Z', outcome: 'correct' }) as EvidenceEventV1], [...pAnch, anchorFor({ ref: 'p3#i1', rev: 1 }, 'i1',
    'activity.workbookPaper')], ['c1']), mastery([...tenOk, ev({ ref: 'low#i2', occurred_at: '2026-11-20T02:00:00.000Z', outcome: 'partial',
    score_norm: 0.01 }) as EvidenceEventV1], [...tenAnch, anchorFor({ ref: 'low#i2', rev: 1 }, 'i2', 'activity.workbookPaper')], ['c1']),
    mastery([ev({ ref: 'hi#i1', occurred_at: '2026-11-20T02:00:00.000Z', outcome: 'partial', criteria: [{ ...crit('c1'), outcome: 'partial',
    earned: 8, maximum: 10 }] }) as EvidenceEventV1], [anchorFor({ ref: 'hi#i1', rev: 1 }, 'i1')], ['c1'])]);
  const keepC1 = pKeep.view.concept('c1'), lowC1 = pLow.view.concept('c1');
  expect(['anchor' in keepC1 ? [keepC1.anchor?.kind, keepC1.anchor?.itemId] : null, 'anchor' in pFixed.view.concept('c1'), lowC1.state,
    'anchor' in lowC1 ? [lowC1.anchor?.kind, lowC1.anchor?.itemId] : null, pHigh.view.concept('c1').state]).toEqual([['recent-error', 'i1'],
    false, 'fragile', ['recent-error', 'i2'], 'steady']);
});

it('retention bucket: criteria 指向的 KC 之外零计入且未知整题可由 criterion 冻结', () => {
  const event = { ...ev({ concept_ids: ['k1', 'k2'], outcome: 'unknown' }), criteria: [crit('k1')] };
  const input = (kcId?: string, evs: readonly EvidenceEventV1[] = [event], obs: RetentionInput['observations'] = []): RetentionInput => ({
    window: { requestedAt: at, through: at }, observedThrough: '9' as Tick, observations: obs, canonicalEvidence: { ...base, events: evs },
    target: { activity: 'frozen-workbook-item', paper: { id: 'p' as FactId, rev: 1 as Revision }, itemId: 'q', condition: 'same-item',
      gradingVersion: '1', ...(kcId ? { dimensions: { kcId } } : {}) } });
  const frozen=freezeCognition(input('k1'),{method_version:defaultRetentionMethod,state_vector:[{state:'known',concept_id:'k1',
    item_novelty:'same',representation:null,context:null,method:null,uncertainty:{kind:'interval',low:.2,high:.9},evidence_refs:[{ref:'a',
    rev:1}],r_now:.7,effective_evidence:1}]});
  const obs1 = [{ submission: { id: 'a' as FactId, rev: 1 as Revision }, submittedAt: at, admittedAt: '9' as Tick,
    result: 'correct' as const, exposure: { kind: 'independent' as const } }];
  const local = input(undefined, [{ ...ev({ concept_ids: ['k1', 'k2'] }) }], obs1);
  const v2Base=retentionBaseline({...frozen,input:input('k1',[ev({ref:'v#1',concept_ids:['k1','k2'],criteria:[crit('k1'),{...crit('k2'),
    criterion_id:'k2'}]}),ev({ref:'v',item_id:'1',concept_ids:['k1','k2'],criteria:[{...crit('k2'),criterion_id:'k2'},crit('k1')]}),
    ev({ref:'v#1',rev:2,concept_ids:['k1'],outcome:'incorrect'})])});
  const localCritsV6 = (retentionSlice(local, 'cognition@6.1').events[0] as { criteria?: unknown[] }).criteria ?? [];
  const noLeak = extractConceptForecastSignals([{ effectiveTick: '9' as Tick, observedThrough: '9' as Tick, probability: .8, kcId: 'k1',
    paperQuestionIds: ['q:1'], basisRefs: [] }], new Set(['k2']), new Map([['q:1', ['k2' as FactId]]]));
  expect([independentRetentionEvidence(input('k1')).length,independentRetentionEvidence(input('k2')).length,
    independentRetentionEvidence(local).length,frozen.estimate.kind,retentionBaseline(frozen).probability,v2Base.probability,
    localCritsV6.length,noLeak.length]).toEqual([1,0,0,'probabilistic',1,0.5,0,0]);
});

const factRow = (id: string, type: string, tick: string, data: unknown): RawFlowFact => ({ id, type, rev: 1, author: 'test',
  createdTick: tick, data });
it('deriveEventsFromSnap: partial/score_norm 保留、novelty 真实区分、item 级 omission', () => {
  const edgeRow = (id: string, kind: string, from: string, fromKind: string, to: string, toKind: string) =>
    factRow(id, 'content.knowledgeEdge', '2', { kind, from: { kind: fromKind, sourceUse: { id: from } }, to: { kind: toKind,
      sourceUse: { id: to } } });
  const attempt = (id: string, submittedAt: string, feedback: readonly Record<string, unknown>[]) => factRow(id, 'activity.workbookAttempt',
    '6', { paperId: 'p', submittedAt, helpLevel: 'independent', feedback });
  const facts=[factRow('c1','content.asset','1',{kind:'concept'}),edgeRow('t1','targets_concept','q1','question','c1','concept'),
    edgeRow('t2','targets_concept','q2','question','c1','concept'),edgeRow('t3','targets_concept','q3','question','c1','concept'),
    edgeRow('v1','variant_of','q4','question','q2','question'),factRow('p','activity.workbookPaper','5',{questions:[{id:'i1',
    sourceQuestionRef:{id:'q1',rev:1}},{id:'i2',sourceQuestionRef:{id:'q2',rev:1}},{id:'i3',sourceQuestionRef:{id:'q3',rev:1}},{id:'i4',
    sourceQuestionRef:{id:'q4',rev:1}}]}),attempt('a1','2026-11-20T01:00:00Z',[{questionId:'i1',result:'partial',scoreNorm:0.4},
    {questionId:'i4',result:'correct'}]),attempt('a2','2026-11-20T01:00:00.500Z',[{questionId:'i1',result:'incorrect',scoreNorm:0}]),
    attempt('a3','2026-11-20T03:00:00.000Z',[{questionId:'i2',result:'correct'}]),factRow('a4','activity.workbookAttempt','7',{paperId:'p',
    submittedAt:'2026-11-20T04:00:00.000Z',feedback:[{questionId:'i1',result:'correct'},{questionId:'i3',result:'correct'}]}),attempt('a5',
    '2026-11-20T05:00:00.000Z',[{questionId:'i3',result:'correct'}])];
  const built = buildSelectionEvidenceSlice({ clockWatermark: '9', asOfAt: at, exposureLocks: [], candidates: [],
    snap: indexRecordFlowSnapshot(facts, [{ id: 'd1', slotType: 'activity.workbookFormalAssessment', slotKey: 'a2',
    value: { attemptId: 'a2', items: [{ itemId: 'i1', verdict: 'correct', score: { earned: 10, maximum: 10 } }] } }]) });
  expect(built.slice.events.map(e => [e.ref, e.item_novelty, e.outcome, e.score_norm ?? null])).toEqual([['a1#i1', 'transfer', 'partial',
    0.4], ['a2#i1', 'same', 'correct', 1], ['a3#i2', 'isomorphic', 'correct', null], ['a5#i3', 'same', 'correct', null]]);
  expect(built.slice.omissions).toEqual([{ ref: { id: 'a4', rev: 1 }, item_id: 'i1', reason: 'unwitnessed-independence' },
    { ref: { id: 'a4', rev: 1 }, item_id: 'i3', reason: 'unwitnessed-independence' }]);
});

it('V1/V2 适配器 F37 零漂移且生产默认 cognition@6.1', async ({ onTestFinished }) => {
  const host = createPythonDeriverHost();
  onTestFinished(host.close);
  expect(defaultRetentionMethod).toBe('cognition@6.1');
  const legacy: CanonicalEvidenceSliceV1 = { ...base, events: [ev({})] as EvidenceEventV1[], omissions: [{ ref: { id: 'none', rev: 1 },
    reason: 'x' }] };
  const v2=buildCanonicalEvidenceSliceV2({...adaptV1SliceToV2(legacy,{purpose:['teaching'],recipient_id:'wave',inputs:[{ref:{id:'a',rev:1},
    access_epoch:'9'as Tick,mode:'following',sticky:false}]}),concept_graph:{nodes:[{kc_id:'c1',kli_profile:'procedural_fluency'}],
    edges:[]}});
  const [direct, lifted, reduced] = await Promise.all([deriveValue(host, legacy), deriveValue(host, v2), deriveValue(host,
    adaptV2SliceToV1(v2))]);
  const { authorization: _a, ...v2NoAuth } = v2, { fact_ref: _f, ...evNoFact } = v2.events[0]!, { attribution_status: _s,
    ...evNoAttr } = v2.events[0]!;
  const badV2 = [v2NoAuth, { ...v2, events: [evNoFact] }, { ...v2, events: [evNoAttr] }];
  const badOut = await Promise.all(badV2.map(p => host.derive('learner/cognition@6.1', p)));
  expect([lifted,reduced,isCanonicalEvidenceSlice(legacy),isCanonicalEvidenceSlice(v2),isCanonicalEvidenceSliceV2(v2),
    badV2.map(p=>[isCanonicalEvidenceSlice(p),isCanonicalEvidenceSliceV2(p)]),badOut.map(r=>r.kind)]).toEqual([direct,direct,true,true,true,
    [[false,false],[false,false],[false,false]],['failed','failed','failed']]);
});

const pkEst = (p: number | null) => p === null ? { kind: 'unknown' as const, reason: 'missing' }
  : { kind: 'probabilistic' as const, probability: p, interval: [0, 1] as [number, number], uncertainty: .1, effectiveEvidence: 1,
    bucket: { kcId: 'k', representation: 'r', context: 'c', method: 'm' }, basis: null };
const pkRow = (i: number, recordedP: number, shadowP: number | null): RetentionReplayCases[number] => ({ forecastId: `f${i}`,
  exposure: 'independent', observed: i % 2 ? 'incorrect' : 'correct',
  recorded: { method: { id: 'r', version: '1' }, estimate: pkEst(recordedP), status: i % 2 ? 'missed' : 'matched' },
    shadow: { estimate: pkEst(shadowP), status: 'observed' }, baseline: { probability: .5 } });
it('shadow PK: 成对交集公平比较且 ECE 改善未达门槛拒绝放行', () => {
  const wins = Array.from({ length: 20 }, (_, i) => pkRow(i, .8, i % 2 ? .1 : .9));
  const gated = evaluateShadowCalibrationPkFromCases(wins, { minCalibrationImprovement: 0.25 }),
    skewed = evaluateShadowCalibrationPkFromCases([...wins, pkRow(20, .9, null)]);
  const baseCheck = evaluateShadowCalibrationPkFromCases(Array.from({ length: 20 }, (_, i) => ({ ...pkRow(i, .2, i === 0 ? .4 : 1),
    observed: 'correct' as const, baseline: { probability: i === 0 ? .5 : null } })));
  const { paired: _, ...legacySummary } = summarizeRetentionReplay(wins);
  expect([evaluateShadowCalibrationPkFromCases(wins).verdict,evaluateShadowCalibrationPk(legacySummary).verdict,gated.verdict,
    gated.verdictReason.includes('校准误差改善未达门槛'),skewed.recorded.scored,skewed.recorded.probabilityCoverage,skewed.shadow.probabilityCoverage,
    skewed.coverageDelta,baseCheck.baseline.probabilityCoverage,baseCheck.verdict]).toEqual(['shadow_wins_ready','insufficient_sample',
    'tied_keep_active',true,20,1,expect.closeTo(20/21,10),expect.closeTo(-1/21,10),expect.closeTo(1/20,10),'keep_active']);
});

it('生产链路: 4-KC formal assessment 零污染 + selectionEvidenceRows novelty、撤权隔离与错因聚焦', async ({ onTestFinished }) => {
  const host = createPythonDeriverHost();
  onTestFinished(host.close);
  const kcs = ['kc1', 'kc2', 'kc3', 'kc4'] as FactId[];
  const edge = (id: string, kind: string, from: string, to: string, toKind: string) => factRow(id, 'content.knowledgeEdge', '1', { kind,
    from: { kind: 'question', sourceUse: { id: from, rev: 1 } }, to: { kind: toKind, sourceUse: { id: to, rev: 1 } } });
  const snap = indexRecordFlowSnapshot([
    ...kcs.map(k => factRow(k, 'content.asset', '1', { kind: 'concept' })), ...kcs.map((k, i) => edge(`e${i}`, 'targets_concept', 'q1', k,
      'concept')), edge('v1', 'variant_of', 'q2', 'q1', 'question'),
    factRow('p1', 'activity.workbookPaper', '2', { questions: [{ id: 'i1', sourceQuestionRef: { id: 'q1', rev: 1 } }],
      assessmentRelease: { items: [{ itemId: 'i1', criteria: [{ criterionId: 'cr1', maximum: 10, inputs: [], evaluator: { id: 'e',
        version: '1' }, kcLinks: [{ kcId: 'kc1', weight: 1, role: 'target', source: 'authored' }] }] }] } }),
    factRow('a1', 'activity.workbookAttempt', '3', { paperId: 'p1', submittedAt: '2026-11-20T01:00:00.000Z', helpLevel: 'independent',
      feedback: [{ questionId: 'i1', result: 'incorrect', scoreNorm: 0.1 }] }),
    factRow('a2', 'activity.workbookAttempt', '4', { paperId: 'p1', submittedAt: '2026-11-20T02:00:00.000Z', helpLevel: 'independent',
      feedback: [{ questionId: 'i1', result: 'incorrect', scoreNorm: 0.1 }] }),
  ], [
    { id: 'f0', slotType: 'activity.workbookFormalAssessment', slotKey: 'err', value: { kind: 'error', reason: 'boom' } },
    { id: 'f1', slotType: 'activity.workbookFormalAssessment', slotKey: 'a1', value: { kind: 'value', value: { result: { submissionRef: {
      id: 'a1', rev: 1 }, outcomes: [{ itemId: 'i1', criterionId: 'cr1', state: 'scored', earned: 8 }] } } } },
    { id: 'r1', slotType: 'activity.workbookRubricAssessment', slotKey: 'a1', value: { kind: 'value', value: { attemptId: 'a1',
      questionId: 'i1', verdict: 'incorrect' } } },
    { id: 'f2', slotType: 'activity.workbookFormalAssessment', slotKey: 'a2', value: { kind: 'value', value: { result: { submissionRef: {
      id: 'a2', rev: 1 }, outcomes: [{ itemId: 'i1', criterionId: 'cr1', state: 'partial', reason: 'm' }] } } } },
  ]);
  const built = buildSelectionEvidenceSlice({ clockWatermark: '9', asOfAt: at, exposureLocks: [], candidates: [], snap }),
    snapCog = await deriveValue(host, built.slice);
  const unauthCritSnap = indexRecordFlowSnapshot([factRow('kc1', 'content.asset', '1', { kind: 'concept' }), edge('ue0', 'targets_concept',
    'q1', 'kc1', 'concept'), factRow('up1', 'activity.workbookPaper', '2', { questions: [{ id: 'i1', sourceQuestionRef: { id: 'q1',
    rev: 1 } }], assessmentRelease: { items: [{ itemId: 'i1', criteria: [{ criterionId: 'cr1', maximum: 10, inputs: [],
    evaluator: { id: 'e', version: '1' }, kcLinks: [{ kcId: 'kc2', weight: 1, role: 'target', source: 'authored' }] }] }] } }),
    factRow('ua1', 'activity.workbookAttempt', '3', { paperId: 'up1', submittedAt: '2026-11-20T01:00:00.000Z', helpLevel: 'independent',
    feedback: [{ questionId: 'i1', result: 'incorrect' }] })], [{ id: 'uf1', slotType: 'activity.workbookFormalAssessment', slotKey: 'ua1',
    value: { kind: 'value', value: { result: { submissionRef: { id: 'ua1', rev: 1 }, outcomes: [{ itemId: 'i1', criterionId: 'cr1',
    state: 'scored', earned: 10 }] } } } }]);
  expect(buildSelectionEvidenceSlice({ clockWatermark: '9', asOfAt: at, exposureLocks: [], candidates: [],
    snap: unauthCritSnap }).slice.events).toEqual([]);
  const u = (n: number) => `01ARZ3NDEKTSV4RRFFQ69G5FA${n}` as FactId, [subId, paperId, qId, eId, k1, k2, k3, k4] = [u(1), u(2), u(3), u(4),
    u(5), u(6), u(7), u(8)];
  const relCrit = (criterionId: string, kcId: FactId) => ({ criterionId, inputs: [{ slotId: 's', path: '' }], evaluator: { id: 'e',
    version: '1' }, parameters: {}, source: { kind: 'product-rubric', ref: { id: qId, rev: 1 } }, maximum: 10,
    missingEvidence: 'insufficient-evidence', kcLinks: [{ kcId, weight: 1, role: 'target', source: 'authored' }] });
  const relPaper={title:'p',materialId:null,savedAt:at,questions:[{id:'i1',kind:'exact',prompt:'q',answers:['1'],selfCheck:false,
    explanation:null,sourceQuestionRef:{id:qId,rev:1}}],assessmentRelease:{releaseRef:{id:paperId,rev:1},items:[{itemId:'i1',
    slots:[{slotId:'s',schemaVersion:'1',fields:[{path:'',kind:'text'}]}],criteria:[relCrit('cr1',k1),relCrit('cr2',k2)]}]}};
  const attVal = { paperId, requestId: 'req-12345678', submittedAt: '2026-11-20T01:00:00.000Z', gradingVersion: 'workbook-v1',
    paper: relPaper, answers: { i1: '0' }, feedback: [{ questionId: 'i1', result: 'incorrect', answer: '0', expected: { kind: 'exact',
    values: ['1'] }, explanation: null }] };
  const runFormalRead = async (outcomes: unknown[], linkIds: readonly FactId[] = [k1, k3, k4], opts?: { denyId?: FactId;
    noSourceRef?: boolean; customLinks?: ReturnType<typeof conceptLinksFromSnap>; subsetSplit?: boolean }) => {
    const lr = learnerId(u(9)), manifest = { version: 1, learner: lr, purpose: 'teaching', gatherTick: '3', inputs: [{ kind: 'fact',
      id: subId, rev: 1, accessEpoch: '9', mode: 'pinned' }] };
    const baseFormal = {
      id: 'fd-1', slotKey: subId, lifecycle: 'effective', isShadow: false,
      gatherTick: '3', effectiveTick: '3', selectionEndedTick: null, invalidatedTick: null,
      scopeKeys: { submissionRef: { id: subId } }, manifest,
    };
    const formalRows = opts?.subsetSplit ? [] : [
      { ...baseFormal, value: { kind: 'error', reason: 'x' } },
      { ...baseFormal, value: { kind: 'value', value: { result: { releaseRef: { id: paperId, rev: 1 }, submissionRef: { id: subId, rev: 1 },
        outcomes }, criteria: [] } } },
    ];
    const { assessmentRelease: _release, ...ungradedPaper } = relPaper;
    const paperObj = opts?.noSourceRef ? { ...relPaper, questions: [{ id: 'i1', kind: 'rubric', prompt: 'q', rubric: 'r',
      rubricVersion: 'rubric-v1', explanation: null }] } : opts?.subsetSplit ? ungradedPaper : relPaper;
    const attObj = opts?.noSourceRef ? { ...attVal, paper: paperObj, feedback: [{ questionId: 'i1', result: 'pending', answer: '0',
      expected: { kind: 'rubric', rubric: 'r', rubricVersion: 'rubric-v1' }, explanation: null }] } : opts?.subsetSplit ? { ...attVal,
      paper: paperObj, answers: { i1: '1' }, feedback: [{ questionId: 'i1', result: 'correct', answer: '1', expected: { kind: 'exact',
      values: ['1'] }, explanation: null }] } : attVal;
    let sawSql = false, splitWeight: number | undefined;
    function query<Row>(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Row[] }>;
    async function query(sql: string, params: readonly unknown[] = []) {
      const types = Array.isArray(params[1]) ? (params[1] as string[]) : [];
      const permitId = u(8);
      const presData = { kind: 'question', phase: 'displayed', paper: { id: paperId, rev: 1 }, items: ['i1'], permit: permitId };
      return { rows:
        sql.includes('JOIN derivations d') ? (sawSql = sql.includes('s.current_id') && sql.includes('NOT d.is_shadow'), formalRows)
        : sql.includes('AS revision_purpose') ? (params[1] === permitId ? [{ type: 'activity.workbookPermit', current_rev: 1,
          access_epoch: '9', purpose: ['storage'], retracted_rev: null, rev: 1, kind: 'value', revision_purpose: ['storage'], data: {},
          equivalent_rev: 1 }] : [])
        : sql.includes('JOIN commands c') ? (
          params[1] === subId
            ? [{ rev: 1, priorRev: null, author: 'learner', data: attObj, commandId: 'cmd-sub',
              commandType: 'activity.submitWorkbookAttempt', commandInput: { input: { data: { submittedAt: attVal.submittedAt } } } }]
            : params[1] === 'pres-1'
              ? [{ rev: 1, priorRev: null, author: 'learner', data: presData, commandId: 'cmd-pres',
                commandType: 'activity.recordWorkbookPresentation', commandInput: {} }]
              : []
        )
        : sql.includes('AS "currentRev"') && sql.includes('FROM facts WHERE') ? (
          types.flatMap(id => id === 'pres-1'
            ? [{ id: 'pres-1', type: 'activity.workbookPresentation', currentRev: 1, retractedRev: null, accessEpoch: '9' }]
            : id === subId ? [{ id: subId, type: 'activity.workbookAttempt', currentRev: 1, retractedRev: null, accessEpoch: '9' }] : [])
        )
        : sql.includes('FROM fact_revs source') ? types.map((id, index) => ({
          id, rev: Number((params[2] as string[])[index]), author: 'learner', tick: id === 'pres-1' ? '2' : id === paperId ? '1' : '3',
        }))
        : sql.includes('r.data AS value') ? types.flatMap((id): { id: string; value: unknown }[] => id === 'pres-1' ? [{ id: 'pres-1',
          value: presData }] : id === subId ? [{ id: subId, value: attObj }] : [])
        : sql.includes('FROM facts f JOIN fact_revs r') ? (
          types.includes('activity.workbookPresentation')
            ? [{ id: 'pres-1', type: 'activity.workbookPresentation', currentRev: 1, accessEpoch: '9', purpose: ['teaching'],
              createdTick: '2', changedTick: '2', data: presData }]
            : []
        )
        : sql.includes('FROM fact_revs WHERE') ? [{ tick: params[1] === paperId ? '1' : params[1] === 'pres-1' ? '2' : '3',
          author: 'learner' }]
        : sql.includes('FROM facts f') ? [
          ...(types.includes('activity.workbookAttempt') ? [{ id: subId, type: 'activity.workbookAttempt' }] : []),
          ...(types.includes('activity.workbookPresentation') ? [{ id: 'pres-1', type: 'activity.workbookPresentation' }] : []),
        ] : [] };
    }
    const tx = { learner: lr, query };
    const read = { fact: async (id: FactId) => { if (opts?.denyId && id === opts.denyId) throw Object.assign(new Error('denied'),
      { name: 'FactReadDeniedError' });
      return { ref: { id, rev: 1 as Revision, learner: lr }, type: id === subId ? 'activity.workbookAttempt' : id === paperId
        ? 'activity.workbookPaper' : 'content.asset', purpose: ['teaching'], value: id === subId ? attObj : paperObj,
        accessEpoch: '9' as Tick }; } };
    const links = opts?.customLinks ?? linkIds.map(conceptId => ({ questionId: qId, questionRev: 1 as Revision, conceptId,
      edgeRef: { id: eId, rev: 1 as Revision, type: 'content.knowledgeEdge' } }));
    const evRes = await readConceptAttemptEvidence(tx, read, links, err => (err as Error)?.name === 'FactReadDeniedError');
    const spyHost = opts?.subsetSplit ? { derive: async (d: Parameters<typeof host.derive>[0], p: unknown) => { splitWeight = (p as { events
      ?: { criteria?: { kc_links: { weight: number }[] }[] }[] }).events?.[0]?.criteria?.[0]?.kc_links?.[0]?.weight; return host.derive(d,
      p); } } : host;
    const targetIds = opts?.subsetSplit ? [k1] : [k1, k2, k3, k4];
    const batch = await buildGraphMasteryBatch(
      { tx, links, read, isUnavailable: err => (err as Error)?.name === 'FactReadDeniedError', ...(opts?.subsetSplit ? {} : { evidence
        : evRes }) },
      { ...scope, learner: lr },
      targetIds,
    );
    const gv = await readConceptMastery({ ...scope, learner: lr }, new Set(targetIds), [], batch, masteryEvaluator('graph', spyHost,
      async r => r));
    const sel = selectionEvidenceRows(evRes.attempts);
    const leaked = Boolean(opts?.denyId && (evRes.attempts.some(a => a.conceptId === opts.denyId || a.criteria?.some(c =>
      c.kc_links.some(l => l.kc_id === opts.denyId))) || JSON.stringify(sel.events).includes(opts.denyId)));
    return { sawSql, attempts: evRes.attempts.length, leaked, splitWeight, states: [k1, k2, k3, k4].map(k => gv.concept(k).state),
      rows: evRes.attempts };
  };
  const [qRev, qElim, qGone, qSrcRev] = ['01ARZ3NDEKTSV4RRFFQ69G5FB1', '01ARZ3NDEKTSV4RRFFQ69G5FB2', '01ARZ3NDEKTSV4RRFFQ69G5FB3',
    '01ARZ3NDEKTSV4RRFFQ69G5FB4'] as [FactId, FactId, FactId, FactId];
  const teachSnap = indexRecordFlowSnapshot([factRow(k1, 'content.asset', '1', { kind: 'concept' }), factRow(qId, 'content.asset', '1',
    { kind: 'question' }), edge(eId, 'targets_concept', qId, k1, 'concept'), edge(u(0), 'targets_concept', qId, k2, 'concept'), edge('er1',
    'targets_concept', qRev, k1, 'concept')], []), teachLinks = conceptLinksFromSnap(teachSnap);
  const [pgHalf, pgPartial, pgCritOnly, pgDenied, pgNoSrc, pgSubSplit] = await Promise.all([
    runFormalRead([{ itemId: 'i1', criterionId: 'cr1', state: 'scored', earned: 8 }, { itemId: 'i1', criterionId: 'cr2', state: 'pending',
      reason: 'w' }]),
    runFormalRead([{ itemId: 'i1', criterionId: 'cr1', state: 'partial', reason: 'm' }, { itemId: 'i1', criterionId: 'cr2',
      state: 'pending', reason: 'w' }]),
    runFormalRead([{ itemId: 'i1', criterionId: 'cr1', state: 'pending', reason: 'w' }, { itemId: 'i1', criterionId: 'cr2', state: 'scored',
      earned: 9 }], []),
    runFormalRead([{ itemId: 'i1', criterionId: 'cr1', state: 'scored', earned: 8 }, { itemId: 'i1', criterionId: 'cr2', state: 'scored',
      earned: 9 }], [k1], { denyId: k2, customLinks: teachLinks }),
    runFormalRead([{ itemId: 'i1', criterionId: 'cr1', state: 'scored', earned: 10 }, { itemId: 'i1', criterionId: 'cr2', state: 'pending',
      reason: 'w' }], [], { noSourceRef: true }),
    runFormalRead([], [k1, k2], { subsetSplit: true })]);
  const inl2 = { ...pgNoSrc.rows[0]!, conceptId: k2, submission: { id: u(0), rev: 1 as Revision, type: 'activity.workbookAttempt' },
    itemId: 'i2', occurredAt: '2026-11-20T02:00:00.000Z', recordedTick: '4' as Tick, criteria: [{ ...crit(k2), criterion_id: 'cr2',
    earned: 10, maximum: 10, score_norm: 1 }] };
  const inlFresh = selectionEvidenceRows([pgNoSrc.rows[0]!, inl2]), inlCog = await deriveValue(host, { ...base, events: inlFresh.events });
  const inlPriorSnap=indexRecordFlowSnapshot([factRow(paperId,'activity.workbookPaper','1',{questions:[{id:'i1'},{id:'i2'}]}),factRow('ih0',
    'activity.helpExposure','2',{kind:'displayed',mount:{activityId:paperId,issuance:{id:paperId,rev:1},item:{itemId:'i1'}},
    alsoAppliesTo:[],content:{id:paperId,rev:1},step:{kind:'hint',order:1}})],[]);
  const unansSnap=indexRecordFlowSnapshot([factRow(paperId,'activity.workbookPaper','1',{questions:[{id:'i1'},{id:'i2'}]}),factRow(subId,
    'activity.workbookAttempt','3',{paperId,submittedAt:'2026-11-20T01:00:00.000Z',answers:{i1:'1',i2:null},feedback:[{questionId:'i1',
    result:'correct'},{questionId:'i2',result:'unanswered'}]}),factRow(u(0),'activity.workbookAttempt','4',{paperId,
    submittedAt:'2026-11-20T02:00:00.000Z',answers:{i2:'2'},feedback:[{questionId:'i2',result:'correct'}]})],[]);
  const inlPrior = selectionEvidenceRows([pgNoSrc.rows[0]!, inl2], inlPriorSnap), inlUnans = selectionEvidenceRows([pgNoSrc.rows[0]!, inl2],
    unansSnap);
  const rows = kcs.map(conceptId => ({ conceptId, submission: { id: 's1' as FactId, rev: 1 as Revision, type: 'activity.workbookAttempt' },
    questionId: 'q1' as FactId, questionRev: 1 as Revision, itemId: 'i1', occurredAt: '2026-11-20T01:00:00.000Z', recordedTick: '3' as Tick,
      outcome: 'partial' as const, scoreNorm: 0.8,
    exposure: 'independent' as const, helpLevel: 'independent' as const, criteria: [{ ...crit('kc1'), outcome: 'partial' as const,
      earned: 8, maximum: 10, score_norm: 0.8 }], basisRefs: [] }));
  const batch = projectBatchConceptMastery({ asOf: at, conceptIds: kcs, attempts: rows });
  const bPair = [{ ...rows[0]!, questionId: paperId, itemId: 'i1', outcome: 'correct' as const, criteria: [crit('kc1')] }, { ...rows[0]!,
    questionId: paperId, itemId: 'i2', outcome: 'incorrect' as const, criteria: [{ ...crit('kc1'), outcome: 'incorrect' as const,
    earned: 0 }] }];
  const [bFwd, bRev, bLow] = [projectBatchConceptMastery({ asOf: at, conceptIds: [kcs[0]!], attempts: bPair }).get(kcs[0]!),
    projectBatchConceptMastery({ asOf: at, conceptIds: [kcs[0]!], attempts: [...bPair].reverse() }).get(kcs[0]!),
    projectBatchConceptMastery({ asOf: at, conceptIds: [kcs[0]!], attempts: [{ ...rows[0]!, outcome: 'incorrect',
    criteria: [{ ...crit('kc1'), outcome: 'partial', earned: 1, maximum: 100 }] }], forecasts: [{ conceptId: kcs[0]!,
    effectiveTick: '9' as Tick, observedThrough: '9' as Tick, probability: 0.8, basisRefs: [] }] }).get(kcs[0]!)];
  const s3Row = { ...rows[0]!, submission: { id: 's3' as FactId, rev: 1 as Revision, type: 'activity.workbookAttempt' },
    occurredAt: '2026-11-20T03:00:00.000Z' };
  const selRows = selectionEvidenceRows([rows[0]!, { ...rows[0]!, submission: { id: 's2' as FactId, rev: 1 as Revision,
    type: 'activity.workbookAttempt' }, questionId: 'q2' as FactId, itemId: 'i2', occurredAt: '2026-11-20T02:00:00.000Z' }, s3Row], snap);
  const priorOnlySnap=indexRecordFlowSnapshot([factRow('p1','activity.workbookPaper','2',{questions:[{id:'i1',sourceQuestionRef:{id:'q1',
    rev:1}}]}),factRow('h0','activity.helpExposure','2',{kind:'displayed',mount:{activityId:'p1',issuance:{id:'p1',rev:1},
    item:{itemId:'i1'}},alsoAppliesTo:[],content:{id:'q1',rev:1},step:{kind:'hint',order:1}})],[]);
  const postHelpSnap=indexRecordFlowSnapshot([factRow('rp1','activity.retentionPaper','1',{questions:[{id:'i1',sourceQuestionRef:{id:'q1',
    rev:1}}]}),factRow('pt1','activity.retentionPosttest','1',{paper:{id:'rp1',rev:1},itemId:'i1'}),factRow('ph0','activity.helpExposure',
    '2',{kind:'displayed',mount:{activityId:'pt1',issuance:{id:'pt1',rev:1},item:{itemId:'i1'}},alsoAppliesTo:[],content:{id:'pt1',rev:1},
    step:{kind:'hint',order:1}})],[]);
  const rel = (criterionId: string) => ({ criterionId, maximum: 10, inputs: [], evaluator: { id: 'e', version: '1' } });
  const halfDone = formalItemCriteriaV2([{ criterionId: 'c1', state: 'scored', earned: 10 }, { criterionId: 'c2', state: 'unsubmitted' }],
    [rel('c1'), rel('c2')]);
  const rfSnap = indexRecordFlowSnapshot([factRow('q1', 'content.asset', '1', { kind: 'question', title: 'Q1' }),
    ...kcs.map(k => factRow(k, k === 'kc2' ? 'activity.workspaceEntry' : 'content.asset', '1', { kind: 'concept', title: k })),
      ...kcs.map((k, i) => edge(`re${i}`, 'targets_concept', 'q1', k, 'concept')),
    factRow('p1', 'activity.workbookPaper', '2', { questions: [{ id: 'i1', sourceQuestionRef: { id: 'q1', rev: 1 } }], assessmentRelease: {
      items: [{ itemId: 'i1', criteria: [{ criterionId: 'cr1', maximum: 10, inputs: [], evaluator: { id: 'e', version: '1' },
      kcLinks: [{ kcId: 'kc1', weight: 1, role: 'target', source: 'authored' }] }] }] } }),
    factRow('a1', 'activity.workbookAttempt', '3', { paperId: 'p1', submittedAt: '2026-11-20T01:00:00.000Z', feedback: [{ questionId: 'i1',
      result: 'incorrect', errorStage: 'reading' }] })], [
    { id: 'r1', slotType: 'activity.workbookRubricAssessment', slotKey: 'a1', value: { kind: 'value', value: { attemptId: 'a1',
      questionId: 'i1', verdict: 'incorrect', errorStage: 'reading', score: '0/10' } } },
    { id: 'f1', slotType: 'activity.workbookFormalAssessment', slotKey: 'a1', value: { kind: 'value', value: { result: { submissionRef: {
      id: 'a1', rev: 1 }, outcomes: [{ itemId: 'i1', criterionId: 'cr1', state: 'scored', earned: 10 }] } } } }]);
  const focusSnap=indexRecordFlowSnapshot([factRow('kc1','content.asset','1',{kind:'concept'}),factRow('kc2','content.asset','1',
    {kind:'concept'}),edge('fe1','targets_concept','q1','kc1','concept'),edge('fe2','targets_concept','q1','kc2','concept'),factRow('fp1',
    'activity.workbookPaper','2',{questions:[{id:'i1',sourceQuestionRef:{id:'q1',rev:1}}],assessmentRelease:{items:[{itemId:'i1',
    criteria:[{criterionId:'cr1',maximum:10,inputs:[],evaluator:{id:'e',version:'1'},kcLinks:[{kcId:'kc1',weight:1,role:'target',
    source:'authored'}]},{criterionId:'cr2',maximum:10,inputs:[],evaluator:{id:'e',version:'1'},kcLinks:[{kcId:'kc2',weight:1,role:'target',
    source:'authored'}]}]}]}}),factRow('fa1','activity.workbookAttempt','3',{paperId:'fp1',submittedAt:'2026-11-20T01:00:00.000Z',
    feedback:[{questionId:'i1',result:'incorrect',errorStage:'reading'}]})],[{id:'ff1',slotType:'activity.workbookFormalAssessment',
    slotKey:'fa1',value:{kind:'value',value:{result:{submissionRef:{id:'fa1',rev:1},outcomes:[{itemId:'i1',criterionId:'cr1',state:'scored',
    earned:0,errorStage:'reading'},{itemId:'i1',criterionId:'cr2',state:'scored',earned:10}]}}}}]);
  const focusPlan = finalizeQuestionSelection({ request: { durationMinutes: 3, errorStageFocus: ['reading'] }, candidates: [{ id: 'qa',
    rev: 1, title: 'qa', prompt: 'qa', matchReasons: [], conceptIds: ['kc2'], novelty: 'transfer', estMin: 3, semanticScore: 1 },
    { id: 'qb', rev: 1, title: 'qb', prompt: 'qb', matchReasons: [], conceptIds: ['kc1'], novelty: 'transfer', estMin: 3,
    semanticScore: 1 }], exposureLocks: [], infoGain: { kind: 'unavailable', reason: 'off' }, snap: focusSnap, maxSelected: 1 });
  const readingFocusSnap = (c1: string, c2: string, q: string, p: string, a: string, weight: number, extra: RawFlowFact[] = []) =>
    indexRecordFlowSnapshot([
    factRow(c1, 'content.asset', '1', { kind: 'concept' }), factRow(c2, 'content.asset', '1', { kind: 'concept' }), ...extra,
    edge(`e-${a}`, 'targets_concept', q, c1, 'concept'),
    factRow(p, 'activity.workbookPaper', '2', { questions: [{ id: 'i1', sourceQuestionRef: { id: q, rev: 1 } }],
      assessmentRelease: { items: [{ itemId: 'i1', criteria: [{ criterionId: 'cr1', maximum: 10, inputs: [], evaluator: { id: 'e',
        version: '1' }, kcLinks: [{ kcId: c1, weight, role: 'target', source: 'authored' }] }] }] } }),
    factRow(a, 'activity.workbookAttempt', '3', { paperId: p, submittedAt: '2026-11-20T01:00:00.000Z', feedback: [{ questionId: 'i1',
      result: 'incorrect', errorStage: 'reading' }] }),
  ], [{ id: `ff-${a}`, slotType: 'activity.workbookFormalAssessment', slotKey: a,
    value: { kind: 'value', value: { result: { submissionRef: { id: a, rev: 1 }, outcomes: [{ itemId: 'i1', criterionId: 'cr1',
      state: 'scored', earned: 0, errorStage: 'reading' }] } } } }]);
  const zeroW = [
    readingFocusSnap('kc1', 'kc2', 'q1', 'fp1', 'fa1', 0, [edge('fe2', 'targets_concept', 'q1', 'kc2', 'concept')]),
    ...[true, false].map(withQ => readingFocusSnap(k1, k3, qSrcRev, paperId, subId, 1,
      withQ ? [factRow(qSrcRev, 'content.asset', '1', { kind: 'question', basis: [{ id: qGone, type: 'activity.textMaterial' }] })] : [])),
  ].map((s, i) => finalizeQuestionSelection({
    request: { durationMinutes: 3, errorStageFocus: ['reading'] },
    candidates: [
      { id: 'a-c1', rev: 1, title: 'a', prompt: 'a', matchReasons: [], conceptIds: [i ? k1 : 'kc1'], novelty: 'transfer', estMin: 3,
        semanticScore: 1 },
      { id: 'higher', rev: 1, title: 'h', prompt: 'h', matchReasons: [], conceptIds: [i ? k3 : 'kc3'], novelty: 'transfer', estMin: 3,
        semanticScore: 1.05 },
    ],
    exposureLocks: [], infoGain: { kind: 'unavailable', reason: 'off' }, snap: s, maxSelected: 1,
  }).selected.map(x => x.id));
  const basis16Ids = Array.from({ length: 16 }, (_, i) => `01ARZ3NDEKTSV4RRFFQ69G5E${String(i).padStart(2, '0')}`);
  const qBasis16 = '01ARZ3NDEKTSV4RRFFQ69G5FB5' as FactId;
  const basis16Snap = indexRecordFlowSnapshot([
    factRow(k1, 'content.asset', '1', { kind: 'concept' }),
    ...basis16Ids.map(id => factRow(id, 'activity.textMaterial', '1', { title: id })),
    factRow(qBasis16, 'content.asset', '1', { kind: 'question', basis: basis16Ids.map(id => ({ id, type: 'activity.textMaterial' })) }),
    edge('eb16', 'targets_concept', qBasis16, k1, 'concept'),
  ], []);
  const recalledBasis16 = recallSelectionCandidates({ conceptIds: [k1] }, { snap: basis16Snap, questions: [{ id: qBasis16, rev: 1,
    title: 'b16', prompt: 'b16' }] });
  expect(recalledBasis16.map(c => [c.id, c.conceptIds])).toEqual([[qBasis16, [k1]]]);
  const recalledNoRevoked = recallSelectionCandidates({ conceptIds: [k1, k2] }, { snap: teachSnap, questions: [{ id: qId, rev: 1,
    title: 'q', prompt: 'q' }, { id: qRev, rev: 1, title: 'r', prompt: 'r' }] });
  const sanSnap=indexRecordFlowSnapshot([factRow(k1,'content.asset','1',{kind:'concept'}),factRow(k3,'content.asset','1',{kind:'concept'}),
    factRow(k4,'content.asset','1',{kind:'concept'}),factRow(qId,'content.asset','1',{kind:'question'}),factRow(qElim,'content.asset','1',
    {kind:'question'}),factRow(qSrcRev,'content.asset','1',{kind:'question'}),{...factRow(qRev,'content.asset','1',{kind:'question'}),
    rev:3},edge(eId,'targets_concept',qId,k1,'concept'),edge(u(0),'targets_concept',qId,k2,'concept'),edge('se1','targets_concept',qElim,k1,
    'concept'),edge('se2','targets_concept',qSrcRev,k4,'concept'),edge('se3','targets_concept',qRev,k1,'concept')],[]);
  const sanPlan=sanitizeSelectionPlan({selected:[{id:qId,ref:qId,rev:1,title:'q',prompt:'q',estMin:4,infoGain:null,
    reasonCode:'semantic-fallback',reasonLabel:'r',uncertainty:null,coveredConcepts:[k1,k2],conceptIds:[k1,k2],novelty:'transfer',score:1,
    semanticScore:1,matchReasons:[]},{id:qRev,ref:qRev,rev:2,title:'r',prompt:'r',estMin:3,infoGain:0.8,reasonCode:'probe-unknown',
    reasonLabel:'r',uncertainty:null,coveredConcepts:[k1,k3],conceptIds:[k1,k3],novelty:'transfer',score:1,semanticScore:1,
    matchReasons:[]}],eliminated:[{id:qElim,rev:1,title:'e',reasonCode:'variant_spoiled',reasonLabel:'x',detail:`同族题 ${qSrcRev} 已曝光`,
    exposedBy:qSrcRev,conceptIds:[k1,k2]},{id:qSrcRev,rev:1,title:'s',reasonCode:'exposed_attempted',reasonLabel:'x',detail:'x',
    conceptIds:[k4]},{id:qRev,rev:2,title:'r',reasonCode:'over_budget',reasonLabel:'x',detail:'x',conceptIds:[k1]},{id:qGone,rev:1,
    title:'g',reasonCode:'over_budget',reasonLabel:'x',detail:'x',conceptIds:[k1]}],estimatedMinutes:7,deriverStatus:{kind:'ok',
    methodVersion:'plan/information-gain@1'},exposureLockCount:1,revalidation:{candidateRevs:{[qId]:1,[qRev]:2,[qElim]:1,[qSrcRev]:1,
    [qGone]:1},exposedByTarget:{[`concept:${k4}`]:[{id:qSrcRev,rev:1}]}},coverageReport:[{target:k1,conceptId:k1,kind:'concept',label:'k1',
    status:'covered_high_gain',statusLabel:'ok',matchedQuestionIds:[qId,qRev],selectedQuestionIds:[qId,qRev],detail:'d'},{target:k2,
    conceptId:k2,kind:'concept',label:'k2',status:'covered_low_evidence',statusLabel:'ok',matchedQuestionIds:[qId],
    selectedQuestionIds:[qId],detail:'d'},{target:k3,conceptId:k3,kind:'concept',label:'k3',status:'covered_high_gain',statusLabel:'ok',
    matchedQuestionIds:[qRev],selectedQuestionIds:[qRev],detail:'d'},{target:k4,conceptId:k4,kind:'concept',label:'k4',
    status:'uncovered_all_exposed',statusLabel:'题库均已曝光，建议出变式',matchedQuestionIds:[],selectedQuestionIds:[],detail:'d'},{target:'src-cov',
    kind:'coverage',label:'src-cov',status:'uncovered_no_question',statusLabel:'有候选但受预算或增益约束未纳入',matchedQuestionIds:[qSrcRev],
    selectedQuestionIds:[],detail:'d'}],gaps:[{kind:'zero_question_concept',detail:'x',target:k2,conceptId:k2},{kind:'budget_shortfall',
    detail:'x',target:qSrcRev},{kind:'budget_shortfall',detail:'x',target:qRev},{kind:'all_exposed_need_variant',detail:'x',target:k4,
    conceptId:k4},{kind:'zero_question_concept',detail:'x',target:k1,conceptId:k1}],},sanSnap,new Map([[qId,1]]),new Map([[qId,1],[qElim,1],
    [qRev,3]]));
  const c17 = Array.from({ length: 17 }, (_, i) => ({ id: `01ARZ3NDEKTSV4RRFFQ69G5F${String(i).padStart(2, '0')}`, rev: 1, title: `t${i}`,
    prompt: i === 16 ? '微积分核心证明' : `p${i}`, matchReasons: [], conceptIds: [k1], novelty: 'same' as const, estMin: 3, semanticScore: 1 }));
  const snap17 = indexRecordFlowSnapshot([factRow(k1, 'content.asset', '1', { kind: 'concept' }), ...c17.map(c => factRow(c.id,
    'content.asset', '1', { kind: 'question', prompt: c.prompt })), ...c17.map((c, i) => edge(`x${i}`, 'targets_concept', c.id, k1,
    'concept'))], []);
  const p17 = finalizeQuestionSelection({ request: { coverage: ['微积分'], durationMinutes: 10 }, candidates: c17, exposureLocks: c17.map(c =>
    ({ questionId: c.id, reason: 'attempted' as const, reasonLabel: '已作答' })), infoGain: { kind: 'unavailable', reason: 'off' },
    snap: snap17 });
  const san17Keep = sanitizeSelectionPlan(p17, snap17, new Map(), new Map(c17.map(c => [c.id, 1]))), san17Rev = sanitizeSelectionPlan(p17,
    snap17, new Map(), new Map(c17.slice(0, 16).map(c => [c.id, 1])));
  const mixSel = selectionEvidenceRows([{ ...rows[0]!, conceptId: k1, itemId: 'i1', outcome: 'correct', criteria: [crit(k1)] },
    { ...rows[0]!, conceptId: k1, itemId: 'i2', outcome: 'unknown', helpLevel: 'unknown', exposure: 'unknown' }]);
  const mixCog = await deriveValue(host, { ...base, events: mixSel.events, omissions: mixSel.omissions });
  const unkBase = { conceptId: k1, submission: { id: 'u1' as FactId, rev: 1 as Revision, type: 'x' }, questionRev: 1 as Revision,
    occurredAt: at, recordedTick: '3' as Tick, outcome: 'unknown' as const, exposure: 'unknown' as const, helpLevel: 'unknown' as const,
    basisRefs: [] };
  const unkCollapsed = selectionEvidenceRows([{ ...unkBase, questionId: 'qa' as FactId }, { ...unkBase,
    questionId: 'qb' as FactId }]).omissions;
  const rfQ = projectRecordFlow('q1', rfSnap), rfK2 = projectRecordFlow('kc2', rfSnap), rfK3 = projectRecordFlow('kc3', rfSnap),
    knownSnap = snapCog.state_vector.filter(r => r.state === 'known');
  expect([knownSnap.map(r=>r.concept_id),(knownSnap[0]?.mastery_prob??0)>0.5,built.slice.events.map(e=>[e.outcome,e.score_norm??null]),
    {sawSql:pgHalf.sawSql,attempts:pgHalf.attempts,states:pgHalf.states},pgPartial.attempts,pgCritOnly.states,[teachLinks.map(l=>
    l.conceptId),pgDenied.leaked,pgDenied.states],pgNoSrc.states,pgSubSplit.splitWeight,inlFresh.events.map(e=>e.item_novelty),
    inlCog.state_vector.map(r=>[r.item_novelty,(r.effective_evidence??0)>0.7]),inlPrior.events.map(e=>e.item_novelty),
    inlUnans.events.map(e=>e.item_novelty),kcs.map(k=>batch.get(k)?.status),[bFwd?.status,bFwd?.independentCount,bRev?.status,
    bRev?.independentCount,bLow?.status],rfQ?.attempts[0]?.verdict,rfQ?.attempts[0]?.scoreText,rfQ?.mastery.score,rfQ?.nextActions.some(a=>
    a.kind==='review_mistake'),rfK2?.mastery,rfK3?.mastery,selRows.events.map(e=>[e.ref,e.item_novelty]),selectionEvidenceRows([s3Row],
    priorOnlySnap).events[0]?.item_novelty,selectionEvidenceRows([s3Row],postHelpSnap).events[0]?.item_novelty,[focusPlan.selected.map(s=>
    s.id),zeroW],recalledNoRevoked.map(c=>[c.id,c.conceptIds]),['revalidation'in sanPlan,sanPlan.selected.map(s=>[s.id,s.conceptIds,
    s.coveredConcepts]),sanPlan.estimatedMinutes,sanPlan.eliminated.map(e=>[e.id,e.conceptIds,'exposedBy'in e,e.detail.includes(qSrcRev)]),
    sanPlan.coverageReport.map(c=>[c.target,c.status,c.statusLabel,c.matchedQuestionIds,c.selectedQuestionIds]),sanPlan.gaps.map(g=>[g.kind,
    g.target])],[p17.eliminated.length,'revalidation'in san17Keep,san17Keep.coverageReport[0]?.status,san17Keep.gaps.some(g=>
    g.kind==='all_exposed_need_variant'),san17Rev.coverageReport[0]?.status,san17Rev.gaps.some(g=>g.kind==='all_exposed_need_variant'),
    san17Rev.gaps.some(g=>g.kind==='zero_question_concept')],[mixSel.omissions,mixCog.state_vector[0]?.evidence_refs.length,unkCollapsed],
    (['activity.retentionPosttest','activity.retentionPosttestSubmission','activity.recallIssuance','activity.recallSubmission',
    'activity.helpExposure']as const).every(t=>FLOW_FACT_TYPES.includes(t)),formalItemCriteriaV2([{criterionId:'c1',
    state:'partial'}]).outcome,halfDone.outcome,halfDone.scoreNorm,halfDone.criteria[0]?.outcome]).toEqual([['kc1'],true,[['partial',0.8],
    ['unknown',null]],{sawSql:true,attempts:1,states:['decaying','unknown','unknown','unknown']},0,['unknown','decaying','unknown',
    'unknown'],[[k1],false,['decaying','unknown','unknown','unknown']],['decaying','unknown','unknown','unknown'],0.5,['transfer',
    'transfer'],[['transfer',true],['transfer',true]],['same','transfer'],['transfer','transfer'],['steady','unknown','unknown','unknown'],
    ['fragile',2,'fragile',2,'fragile'],'correct','10/10',null,false,{level:'unknown',score:null,retrievability:null,evidenceCount:0},
    {level:'unknown',score:null,retrievability:null,evidenceCount:0},[['s1#i1','transfer'],['s2#i2','isomorphic'],['s3#i1','same']],'same',
    'same',[['qb'],[['higher'],['higher'],['higher']]],[[qId,[k1]]],[false,[[qId,[k1],[k1]]],4,[[qElim,[k1],false,false]],[[k1,
    'covered_low_evidence','已覆盖（待补强证据）',[qId],[qId]],[k3,'uncovered_no_question','题库暂无对应题，建议补缺',[],[]],[k4,'uncovered_no_question',
    '题库暂无对应题，建议补缺',[],[]],['src-cov','uncovered_no_question','题库暂无对应题，建议补缺',[],[]]],[['zero_question_concept',k1],['zero_question_concept',
    k3],['zero_question_concept',k4],['zero_question_concept','src-cov']]],[16,false,'uncovered_all_exposed',true,'uncovered_no_question',
    false,true],[[{ref:{id:'s1',rev:1},item_id:'i2',reason:'unwitnessed-independence'}],1,[{ref:{id:'u1',rev:1},
    reason:'unwitnessed-independence'}]],true,'unknown','unknown',null,'correct']);
});
